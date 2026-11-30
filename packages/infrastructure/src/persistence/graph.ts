/**
 * Graph and unlinked-mention reads over `entities`, `references`, `entity_tags` and `docs`.
 * Every entity read is filtered with `visibilityCondition` in the query itself.
 */
import { GraphReads, type GraphEntityRow } from "@audit/application/graph/ports"
import type { EntityType, ReferenceKind } from "@audit/domain/entity"
import type { DocId, EntityId } from "@audit/domain/ids"
import { type SQL, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"
import { visibilityCondition } from "./authz.ts"

/** Ids per statement; keeps every statement well under Postgres' bind-parameter limit. */
const CHUNK = 10_000

const chunks = <A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> => {
  const out: A[][] = []
  for (let start = 0; start < items.length; start += CHUNK) {
    out.push(items.slice(start, start + CHUNK))
  }
  return out
}

/** `(values ($1::uuid), …)`: a set of ids to join or test membership against. */
const idValues = (ids: ReadonlyArray<string>) =>
  sql`(values ${sql.join(
    ids.map((id) => sql`(${id}::uuid)`),
    sql`, `,
  )})`

const likeEscape = (text: string) => text.replace(/[\\%_]/g, "\\$&")

/** A Postgres regex matching `phrase` as whole words (no letter, digit or `_` either side). */
const wordPattern = (phrase: string) =>
  `(^|[^[:alnum:]_])${phrase.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&")}($|[^[:alnum:]_])`

interface EntityRow {
  readonly id: string
  readonly type: EntityType
  readonly title: string
  readonly project_key: string | null
  readonly number: number | null
  readonly starts_at: Date | string | null
}

/** The columns of `GraphEntityRow` for the entity under alias `e`. */
const entityColumns = sql`e.id, e.type, e.title, p.key as project_key, t.number, ev.starts_at`
const entityJoins = sql`
  left join projects p on p.id = coalesce(e.project_id, case when e.type = 'project' then e.id end)
  left join tasks t on t.id = e.id
  left join events ev on ev.id = e.id`

const toEntity = (row: EntityRow): GraphEntityRow => ({
  id: row.id as EntityId,
  type: row.type,
  title: row.title,
  projectKey: row.project_key,
  number: row.number,
  startsAt: row.starts_at === null ? null : new Date(row.starts_at),
})

/** Runs `read` over `ids` a chunk at a time and concatenates the rows. */
const perChunk = <A>(
  ids: ReadonlyArray<EntityId>,
  read: (chunk: ReadonlyArray<EntityId>) => Effect.Effect<ReadonlyArray<A>>,
) => Effect.forEach(chunks(ids), read).pipe(Effect.map((parts) => parts.flat()))

export const GraphReadsLive = Layer.effect(
  GraphReads,
  Effect.gen(function* () {
    const db = yield* Db

    const entities = (where: SQL, tail: SQL = sql``) =>
      db
        .execute<EntityRow>(
          sql`select ${entityColumns} from entities e ${entityJoins} where ${where} ${tail}`,
        )
        .pipe(
          Effect.map((result) => result.rows.map(toEntity)),
          Effect.orDie,
        )

    return GraphReads.of({
      listEntities: (viewer, ids) =>
        perChunk(ids, (chunk) =>
          entities(
            sql`e.id in (select column1 from ${idValues(chunk)} v) and e.deleted_at is null
              and ${visibilityCondition(viewer, sql`e.id`)}`,
          ),
        ),

      listScope: (viewer, scope, limit) => {
        const conditions: SQL[] = [
          sql`e.deleted_at is null`,
          sql`e.type in (${sql.join(
            scope.types.map((type) => sql`${type}`),
            sql`, `,
          )})`,
        ]
        if (scope.projectId !== null) conditions.push(sql`e.project_id = ${scope.projectId}`)
        if (scope.folder !== null) {
          conditions.push(sql`e.id in (
            with recursive subtree(id) as (
              select d.id from docs d where d.id = ${scope.folder}
              union all
              select d.id from docs d join subtree s on d.parent_doc_id = s.id
            ) select id from subtree)`)
        }
        if (scope.tag !== null) {
          conditions.push(sql`exists (
            select 1 from entity_tags et join tags tg on tg.id = et.tag_id
            where et.entity_id = e.id
              and (tg.path = ${scope.tag} or tg.path like ${`${likeEscape(scope.tag)}/%`}))`)
        }
        if (scope.from !== null) conditions.push(sql`e.updated_at >= ${scope.from}`)
        if (scope.until !== null) conditions.push(sql`e.updated_at < ${scope.until}`)
        conditions.push(visibilityCondition(viewer, sql`e.id`))
        return entities(
          sql.join(conditions, sql` and `),
          sql`order by e.updated_at desc, e.id limit ${limit}`,
        )
      },

      listEdges: (ids) =>
        perChunk(ids, (chunk) =>
          db
            .execute<{ source_id: string; target_id: string; kind: ReferenceKind }>(sql`
              with ids(id) as ${idValues(chunk)}
              select r.source_id, r.target_id, r.kind from "references" r
              join entities s on s.id = r.source_id and s.deleted_at is null
              join entities t on t.id = r.target_id and t.deleted_at is null
              where r.source_id in (select id from ids)
              union
              select r.source_id, r.target_id, r.kind from "references" r
              join entities s on s.id = r.source_id and s.deleted_at is null
              join entities t on t.id = r.target_id and t.deleted_at is null
              where r.target_id in (select id from ids)`)
            .pipe(
              Effect.map((result) =>
                result.rows.map((row) => ({
                  sourceId: row.source_id as EntityId,
                  targetId: row.target_id as EntityId,
                  kind: row.kind,
                })),
              ),
              Effect.orDie,
            ),
        ),

      listTagsOf: (ids) =>
        perChunk(ids, (chunk) =>
          db
            .execute<{ entity_id: string; path: string }>(sql`
              select et.entity_id, tg.path from entity_tags et
              join tags tg on tg.id = et.tag_id
              where et.entity_id in (select column1 from ${idValues(chunk)} v)`)
            .pipe(
              Effect.map((result) =>
                result.rows.map((row) => ({ entityId: row.entity_id as EntityId, path: row.path })),
              ),
              Effect.orDie,
            ),
        ),

      listTagged: (viewer, paths, limit) =>
        paths.length === 0
          ? Effect.succeed([])
          : db
              .execute<{ entity_id: string; path: string }>(sql`
              select et.entity_id, tg.path from entity_tags et
              join tags tg on tg.id = et.tag_id
              join entities e on e.id = et.entity_id
              where tg.path in (${sql.join(
                paths.map((path) => sql`${path}`),
                sql`, `,
              )})
                and e.deleted_at is null and ${visibilityCondition(viewer, sql`e.id`)}
              order by e.updated_at desc, e.id
              limit ${limit}`)
              .pipe(
                Effect.map((result) =>
                  result.rows.map((row) => ({
                    entityId: row.entity_id as EntityId,
                    path: row.path,
                  })),
                ),
                Effect.orDie,
              ),

      findDocNames: (docId) =>
        db
          .execute<{ title: string; aliases: ReadonlyArray<string> }>(sql`
            select e.title, d.aliases from docs d join entities e on e.id = d.id
            where d.id = ${docId} and e.deleted_at is null`)
          .pipe(
            Effect.map((result) => result.rows[0]),
            Effect.orDie,
          ),

      listMentionCandidates: (viewer, docId, phrases, limit) => {
        if (phrases.length === 0) return Effect.succeed([])
        const query = sql.join(
          phrases.map((phrase) => sql`phraseto_tsquery(audit_search_config(), ${phrase})`),
          sql` || `,
        )
        const words = sql.join(
          phrases.map((phrase) => sql`e.search_text ~* ${wordPattern(phrase)}`),
          sql` or `,
        )
        return db
          .execute<{ id: string; title: string; project_key: string | null; content: unknown }>(sql`
            with q as (select ${query} as tsq)
            select e.id, e.title, p.key as project_key, d.content
            from entities e
            join docs d on d.id = e.id
            left join projects p on p.id = d.project_id
            cross join q
            where e.type = 'doc' and e.deleted_at is null and e.id <> ${docId}
              and (numnode(q.tsq) = 0 or e.search @@ q.tsq)
              and (${words})
              and not exists (
                select 1 from "references" r where r.source_id = e.id and r.target_id = ${docId})
              and ${visibilityCondition(viewer, sql`e.id`)}
            order by ts_rank(e.search, q.tsq) desc, e.updated_at desc, e.id
            limit ${limit}`)
          .pipe(
            Effect.map((result) =>
              result.rows.map((row) => ({
                id: row.id as DocId,
                title: row.title,
                projectKey: row.project_key,
                content: row.content,
              })),
            ),
            Effect.orDie,
          )
      },
    })
  }),
)
