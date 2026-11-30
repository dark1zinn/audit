/**
 * AI read models: visibility-filtered retrieval candidates and the lookups write tools preview
 * with.
 */
import {
  AiReads,
  type ChunkCandidate,
  type ChunkFilter,
  type NamedTargetType,
} from "@audit/application/ai/ports"
import { boardColumns, docs, entities, user, workspaceMembers } from "@audit/db/schema"
import type { Actor } from "@audit/domain/actor"
import type { EntityType } from "@audit/domain/entity"
import type { BoardId, EntityId, ProjectId, UserId } from "@audit/domain/ids"
import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../../database.ts"
import { visibilityCondition } from "../authz.ts"

const inList = (values: ReadonlyArray<string>): SQL =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )

const scopeWhere = (filter: ChunkFilter): SQL => {
  const parts: SQL[] = [sql`e.type in (${inList(filter.indexableTypes)})`]
  if (filter.projectId !== undefined) parts.push(sql`e.project_id = ${filter.projectId}`)
  if (filter.types !== undefined && filter.types.length > 0) {
    parts.push(sql`e.type in (${inList(filter.types)})`)
  }
  return sql.join(parts, sql` and `)
}

/** Live, in scope and visible to `viewer`. */
const candidateWhere = (viewer: Actor, filter: ChunkFilter): SQL =>
  sql.join(
    [sql`e.deleted_at is null`, scopeWhere(filter), visibilityCondition(viewer, sql`e.id`)],
    sql` and `,
  )

const chunkColumns = sql`
  e.id as entity_id, e.type, e.title, c.chunk, c.text, e.project_id,
  p.key as project_key, t.number as task_number, m.channel_id, c.anchor, c.heading`

const chunkJoins = sql`
  from embeddings c
  join entities e on e.id = c.entity_id
  left join projects p on p.id = e.project_id
  left join tasks t on t.id = e.id
  left join messages m on m.id = e.id`

export const AiReadsLive = Layer.effect(
  AiReads,
  Effect.gen(function* () {
    const db = yield* Db
    return AiReads.of({
      // Full-text picks visible entities through the indexed `entities.search` (GIN); their chunks
      // are then mapped in by entity id.
      fullTextChunks: (viewer, query, filter, limit) => {
        const tsquery = sql`plainto_tsquery(audit_search_config(), ${query})`
        return db
          .execute<ChunkCandidate>(sql`with hits as (
            select e.id, ts_rank_cd(e.search, ${tsquery}) as hit_rank
            from entities e
            where ${candidateWhere(viewer, filter)} and e.search @@ ${tsquery}
            order by hit_rank desc, e.id
            limit ${limit})
            select ${chunkColumns} ${chunkJoins}
            join hits h on h.id = c.entity_id
            order by h.hit_rank desc, e.id, c.chunk
            limit ${limit}`)
          .pipe(
            Effect.map((result) => result.rows),
            Effect.orDie,
          )
      },
      nearestChunks: (viewer, vector, model, filter, limit) =>
        db
          .execute<ChunkCandidate>(sql`select ${chunkColumns} ${chunkJoins}
            where ${candidateWhere(viewer, filter)} and c.vector is not null and c.model = ${model}
            order by c.vector <=> ${`[${vector.join(",")}]`}::halfvec, e.id, c.chunk
            limit ${limit}`)
          .pipe(
            Effect.map((result) => result.rows),
            Effect.orDie,
          ),
      findColumn: (viewer, columnId) =>
        db
          .select({
            boardId: boardColumns.boardId,
            name: boardColumns.name,
            boardTitle: entities.title,
            projectId: entities.projectId,
          })
          .from(boardColumns)
          .innerJoin(entities, eq(entities.id, boardColumns.boardId))
          .where(
            and(
              eq(boardColumns.id, columnId),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${entities.id}`),
            ),
          )
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : {
                    ...row,
                    boardId: row.boardId as BoardId,
                    projectId: row.projectId as ProjectId | null,
                  },
            ),
            Effect.orDie,
          ),
      findEntityLabel: (viewer, entityId) =>
        db
          .execute<{
            type: EntityType
            title: string
            task_key: string | null
            dm_members: string[] | null
            project_id: string | null
          }>(sql`select e.type, e.title, e.project_id,
              case when t.id is not null then p.key || '-' || t.number end as task_key,
              case when ch.kind in ('dm', 'group_dm') then (
                select array_agg(u.name order by u.name)
                from channel_members cm join "user" u on u.id = cm.user_id
                where cm.channel_id = ch.id) end as dm_members
            from entities e
            left join tasks t on t.id = e.id
            left join projects p on p.id = t.project_id
            left join channels ch on ch.id = e.id
            where e.id = ${entityId} and e.deleted_at is null
              and ${visibilityCondition(viewer, sql`e.id`)}`)
          .pipe(
            Effect.map(({ rows: [row] }) =>
              row === undefined
                ? undefined
                : {
                    type: row.type,
                    title: row.title,
                    taskKey: row.task_key,
                    dmMembers: row.dm_members ?? [],
                    projectId: row.project_id as ProjectId | null,
                  },
            ),
            Effect.orDie,
          ),
      listMemberNames: (userIds) =>
        userIds.length === 0
          ? Effect.succeed([])
          : db
              .select({ id: user.id, name: user.name })
              .from(user)
              .innerJoin(workspaceMembers, eq(workspaceMembers.userId, user.id))
              .where(inArray(user.id, [...userIds]))
              .pipe(
                Effect.map((rows) => rows.map((row) => ({ id: row.id as UserId, name: row.name }))),
                Effect.orDie,
              ),
      findDocForEdit: (viewer, docId) =>
        db
          .select({ title: entities.title, text: docs.contentText, content: docs.content })
          .from(docs)
          .innerJoin(entities, eq(entities.id, docs.id))
          .where(
            and(
              eq(docs.id, docId),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${entities.id}`),
            ),
          )
          .pipe(
            Effect.map(([row]) => row),
            Effect.orDie,
          ),
      listNamedTargets: (viewer, names) => {
        const of = (type: NamedTargetType) => [
          ...new Set(
            names.filter((item) => item.type === type).map((item) => item.name.toLowerCase()),
          ),
        ]
        const visible = visibilityCondition(viewer, sql`e.id`)
        const parts: SQL[] = []
        const taskKeys = of("task")
        if (taskKeys.length > 0) {
          parts.push(sql`select e.id, 'task' as type, p.key || '-' || t.number as name, e.title
            from tasks t
            join entities e on e.id = t.id
            join projects p on p.id = t.project_id
            where lower(p.key || '-' || t.number) in (${inList(taskKeys)})
              and e.deleted_at is null and ${visible}`)
        }
        const people = of("user")
        if (people.length > 0) {
          parts.push(sql`select e.id, 'user' as type, e.title as name, e.title
            from entities e
            join workspace_members wm on wm.user_id = e.id
            join user_profiles up on up.user_id = e.id
            where e.type = 'user' and lower(e.title) in (${inList(people)})
              and up.deactivated_at is null and e.deleted_at is null and ${visible}`)
        }
        const channelNames = of("channel")
        if (channelNames.length > 0) {
          parts.push(sql`select e.id, 'channel' as type, e.title as name, e.title
            from entities e
            join channels ch on ch.id = e.id
            where ch.kind not in ('dm', 'group_dm') and lower(e.title) in (${inList(channelNames)})
              and e.deleted_at is null and ${visible}`)
        }
        if (parts.length === 0) return Effect.succeed([])
        return db
          .execute<{ id: string; type: NamedTargetType; name: string; title: string }>(
            sql.join(parts, sql` union all `),
          )
          .pipe(
            Effect.map((result) => result.rows.map((row) => ({ ...row, id: row.id as EntityId }))),
            Effect.orDie,
          )
      },
    })
  }),
)
