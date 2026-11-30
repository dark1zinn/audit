/**
 * Tags (`tags`, `entity_tags`) shared by docs and tasks, and the visibility-filtered tag reads.
 */
import { TagStore } from "@audit/application/tags/ports"
import { entityTags, tags } from "@audit/db/schema"
import type { EntityId } from "@audit/domain/ids"
import { and, asc, eq, inArray, type SQL, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"
import { visibilityCondition } from "./authz.ts"

const likeEscape = (text: string) => text.replace(/[\\%_]/g, (char) => `\\${char}`)

/** SQL: a tag path is `path` itself or nested under it. */
export const pathCovered = (pathColumn: SQL, path: string): SQL =>
  sql`(${pathColumn} = ${path} or ${pathColumn} like ${`${likeEscape(path)}/%`})`

/**
 * SQL: the entity `entityId` carries every one of `paths` (each one itself or a tag nested under
 * it). Visibility is not included.
 */
export const carriesTags = (entityId: SQL, paths: ReadonlyArray<string>): SQL =>
  sql.join(
    paths.map(
      (path) => sql`exists (
        select 1 from ${entityTags} et join ${tags} tg on tg.id = et.tag_id
        where et.entity_id = ${entityId} and ${pathCovered(sql`tg.path`, path)})`,
    ),
    sql` and `,
  )

interface CountRow extends Record<string, unknown> {
  path: string
  docs: number
  tasks: number
}

interface TaggedSqlRow extends Record<string, unknown> {
  id: string
  type: "doc" | "task"
  title: string
  project_id: string | null
  project_key: string | null
  number: number | null
  path: string
  updated_at: string | Date
}

export const TagStoreLive = Layer.effect(
  TagStore,
  Effect.gen(function* () {
    const db = yield* Db

    /** Live docs and tasks `viewer` can see, with the tags they carry. */
    const visibleTagged = (viewer: Parameters<typeof visibilityCondition>[0]) => sql`
      select e.id, e.type, tg.path
      from ${entityTags} et
      join ${tags} tg on tg.id = et.tag_id
      join entities e on e.id = et.entity_id
      where e.deleted_at is null and e.type in ('doc', 'task')
        and ${visibilityCondition(viewer, sql`e.id`)}`

    return TagStore.of({
      listEntityTags: (entityId) =>
        db
          .select({ path: tags.path })
          .from(entityTags)
          .innerJoin(tags, eq(tags.id, entityTags.tagId))
          .where(eq(entityTags.entityId, entityId))
          .orderBy(asc(tags.path))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.path)),
            Effect.orDie,
          ),

      listTagsOf: (entityIds) =>
        entityIds.length === 0
          ? Effect.succeed([])
          : db
              .select({ entityId: entityTags.entityId, path: tags.path })
              .from(entityTags)
              .innerJoin(tags, eq(tags.id, entityTags.tagId))
              .where(inArray(entityTags.entityId, [...entityIds]))
              .orderBy(asc(tags.path))
              .pipe(
                Effect.map((rows) =>
                  rows.map((row) => ({ entityId: row.entityId as EntityId, path: row.path })),
                ),
                Effect.orDie,
              ),

      changeEntityTags: (entityId, add, remove) =>
        Effect.gen(function* () {
          if (add.length > 0) {
            yield* db
              .insert(tags)
              .values(add.map((path) => ({ path })))
              .onConflictDoNothing({ target: tags.path })
            const rows = yield* db
              .select({ id: tags.id })
              .from(tags)
              .where(inArray(tags.path, [...add]))
            yield* db
              .insert(entityTags)
              .values(rows.map((row) => ({ entityId, tagId: row.id })))
              .onConflictDoNothing()
          }
          if (remove.length > 0) {
            yield* db.delete(entityTags).where(
              and(
                eq(entityTags.entityId, entityId),
                inArray(
                  entityTags.tagId,
                  db
                    .select({ id: tags.id })
                    .from(tags)
                    .where(inArray(tags.path, [...remove])),
                ),
              ),
            )
          }
        }).pipe(Effect.orDie),

      countTags: (viewer) =>
        db
          .execute<CountRow>(sql`
            with tagged as (${visibleTagged(viewer)}),
            levels as (
              select distinct t.id, t.type,
                array_to_string((string_to_array(t.path, '/'))[1:n], '/') as path
              from tagged t
              cross join lateral generate_series(1, cardinality(string_to_array(t.path, '/'))) n
            )
            select path,
              (count(*) filter (where type = 'doc'))::int as docs,
              (count(*) filter (where type = 'task'))::int as tasks
            from levels
            group by path
            order by path`)
          .pipe(
            Effect.map((result) =>
              result.rows.map((row) => ({
                path: row.path,
                docs: Number(row.docs),
                tasks: Number(row.tasks),
              })),
            ),
            Effect.orDie,
          ),

      listTagged: (viewer, path) =>
        db
          .execute<TaggedSqlRow>(sql`
            select e.id, e.type, e.title, e.project_id, p.key as project_key, tk.number,
              tg.path, e.updated_at
            from ${entityTags} et
            join ${tags} tg on tg.id = et.tag_id
            join entities e on e.id = et.entity_id
            left join projects p on p.id = e.project_id
            left join tasks tk on tk.id = e.id
            where ${pathCovered(sql`tg.path`, path)}
              and e.deleted_at is null and e.type in ('doc', 'task')
              and ${visibilityCondition(viewer, sql`e.id`)}
            order by e.updated_at desc, e.id, tg.path
            limit 2000`)
          .pipe(
            Effect.map((result) =>
              result.rows.map((row) => ({
                id: row.id as EntityId,
                type: row.type,
                title: row.title,
                projectId: row.project_id,
                projectKey: row.project_key,
                number: row.number,
                path: row.path,
                updatedAt: new Date(row.updated_at),
              })),
            ),
            Effect.orDie,
          ),

      suggestTags: (viewer, q, limit) => {
        const prefix = `${likeEscape(q)}%`
        const contains = `%${likeEscape(q)}%`
        return db
          .execute<{ path: string }>(sql`
            select distinct t.path, (t.path like ${prefix}) as prefixed
            from (${visibleTagged(viewer)}) t
            where t.path like ${contains}
            order by prefixed desc, t.path
            limit ${limit}`)
          .pipe(
            Effect.map((result) => result.rows.map((row) => row.path)),
            Effect.orDie,
          )
      },
    })
  }),
)
