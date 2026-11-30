/**
 * Search over Postgres. Visibility is a WHERE condition so restricted items, deleted items and
 * private channel messages never reach ranking, snippets or counts. Snippets are built by
 * `ts_headline` on the limited hit set only.
 */
import {
  type IndexSource,
  SearchReads,
  type SearchFilter,
  type SearchHitRow,
  type SearchKeyset,
  type SearchMatch,
  SearchStore,
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
} from "@audit/application/search/ports"
import {
  channels,
  comments,
  docs,
  entities,
  events,
  messages,
  projects,
  recentItems,
  tasks,
  trailEvents,
} from "@audit/db/schema"
import type { EntityType } from "@audit/domain/entity"
import type { EntityId } from "@audit/domain/ids"
import { and, asc, desc, eq, gt, isNull, type SQL, sql } from "drizzle-orm"
import type { PgColumn } from "drizzle-orm/pg-core"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"
import { visibilityCondition } from "./authz.ts"
import { carriesTags } from "./tags.ts"

const HEADLINE = `StartSel=${SNIPPET_MARK_START}, StopSel=${SNIPPET_MARK_END}, MaxFragments=1, MaxWords=24, MinWords=5`

interface HitRow {
  readonly id: string
  readonly type: EntityType
  readonly title: string
  readonly project_id: string | null
  readonly updated_at: Date
  readonly snippet: string | null
  readonly url: string
}

const toHitRow = (row: HitRow): SearchHitRow => ({
  id: row.id,
  type: row.type,
  title: row.title,
  projectId: row.project_id,
  updatedAt: row.updated_at,
  snippet: row.snippet,
  url: row.url,
})

/** Escapes LIKE wildcards so the user's text matches literally. */
const likeEscape = (text: string) => text.replace(/[\\%_]/g, "\\$&")

/** Navigation target per entity type; the join aliases come from `hitJoins`. */
const hitUrl = sql`(case m.type
  when 'task' then '/p/' || p.key || '/t/' || t.number
  when 'doc' then case when p.key is null then '/docs/' || m.id else '/p/' || p.key || '/docs/' || m.id end
  when 'project' then '/p/' || own.key
  when 'channel' then '/c/' || m.id
  when 'message' then '/c/' || ms.channel_id
  when 'event' then '/calendar'
  else '/'
end)`

/** Joins for the navigation target; every hit query selects from an alias `m` and uses these. */
const hitJoins = sql`
  left join tasks t on t.id = m.id
  left join projects p on p.id = m.project_id
  left join projects own on own.id = m.id
  left join messages ms on ms.id = m.id`

/** Hit columns; `snippet` is raw (unescaped) text. */
const hitColumns = (snippet: SQL) =>
  sql`m.id, m.type, m.title, m.project_id, m.updated_at, ${snippet} as snippet, ${hitUrl} as url`

interface SwitchRow {
  readonly doc_id: string
  readonly title: string
  readonly icon: string | null
  readonly project_id: string | null
  readonly project_key: string | null
  readonly match: "title" | "alias" | "heading"
  readonly text: string
  readonly updated_at: Date | string
}

interface WindowRow {
  readonly id: string
  readonly type: EntityType
  readonly title: string
  readonly project_id: string | null
  readonly updated_at: Date
  readonly rank_text: string
  readonly updated_text: string
  readonly visible_flag: number
}

interface MatchSpec {
  readonly match: SQL
  readonly rank: SQL
}

const matchSpec = (match: SearchMatch, q: string): MatchSpec => {
  switch (match) {
    case "all":
      return { match: sql`true`, rank: sql`0` }
    case "fts":
      return { match: sql`qq.tsq @@ e.search`, rank: sql`ts_rank_cd(e.search, qq.tsq)` }
    case "trgm":
      return { match: sql`e.title % ${q}`, rank: sql`similarity(e.title, ${q})` }
  }
}

/** Strictly after `keyset` in the order rank desc, updated_at desc, id asc. */
const afterKeyset = (rank: SQL, keyset: SearchKeyset | null): SQL =>
  keyset === null
    ? sql`true`
    : sql`((${rank}) < ${keyset.rank}::real
        or ((${rank}) = ${keyset.rank}::real and (
          e.updated_at < ${keyset.updated}::timestamptz
          or (e.updated_at = ${keyset.updated}::timestamptz and e.id > ${keyset.id}))))`

/** The filter as conditions on `entities e`; visibility is not included. */
const filterConditions = (filter: SearchFilter): SQL[] => {
  const conditions: SQL[] = [sql`e.deleted_at is null`]
  if (filter.types !== undefined && filter.types.length > 0)
    conditions.push(
      sql`e.type in (${sql.join(
        filter.types.map((t) => sql`${t}`),
        sql`, `,
      )})`,
    )
  if (filter.projectId !== undefined) conditions.push(sql`e.project_id = ${filter.projectId}`)
  if (filter.authorId !== undefined) conditions.push(sql`e.created_by = ${filter.authorId}`)
  if (filter.updatedFrom !== undefined) conditions.push(sql`e.updated_at >= ${filter.updatedFrom}`)
  if (filter.updatedTo !== undefined) conditions.push(sql`e.updated_at <= ${filter.updatedTo}`)
  if (filter.mentionsUserId !== undefined) {
    conditions.push(sql`exists (
        select 1 from "references" r
        where r.source_id = e.id and r.target_id = ${filter.mentionsUserId} and r.kind = 'mention')`)
  }
  if (filter.tags !== undefined && filter.tags.length > 0) {
    conditions.push(carriesTags(sql`e.id`, filter.tags))
  }
  return conditions
}

export const SearchStoreLive = Layer.effect(
  SearchStore,
  Effect.gen(function* () {
    const db = yield* Db
    return SearchStore.of({
      findVisibleEntity: (viewer, entityId) =>
        db
          .select({ id: entities.id })
          .from(entities)
          .where(
            and(
              eq(entities.id, entityId),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${entities.id}`),
            ),
          )
          .pipe(
            Effect.map((rows) => rows[0]?.id as EntityId | undefined),
            Effect.orDie,
          ),
      upsertRecentItem: (userId, entityId) =>
        db
          .insert(recentItems)
          .values({ userId, entityId, viewedAt: new Date() })
          .onConflictDoUpdate({
            target: [recentItems.userId, recentItems.entityId],
            set: { viewedAt: sql`now()` },
          })
          .pipe(Effect.asVoid, Effect.orDie),
      listIndexSources: (kind, afterId, limit) => {
        const after = (id: PgColumn) => (afterId === null ? undefined : gt(id, afterId))
        const page = (): Effect.Effect<ReadonlyArray<IndexSource>, unknown> => {
          switch (kind) {
            case "task":
              return db
                .select({
                  id: tasks.id,
                  key: projects.key,
                  number: tasks.number,
                  description: tasks.description,
                })
                .from(tasks)
                .innerJoin(projects, eq(projects.id, tasks.projectId))
                .where(after(tasks.id))
                .orderBy(asc(tasks.id))
                .limit(limit)
                .pipe(Effect.map((rows) => rows.map((row) => ({ kind, ...row }))))
            case "project":
              return db
                .select({ id: projects.id, key: projects.key, name: projects.name })
                .from(projects)
                .where(after(projects.id))
                .orderBy(asc(projects.id))
                .limit(limit)
                .pipe(Effect.map((rows) => rows.map((row) => ({ kind, ...row }))))
            case "channel":
              return db
                .select({ id: channels.id, name: channels.name, topic: channels.topic })
                .from(channels)
                .where(after(channels.id))
                .orderBy(asc(channels.id))
                .limit(limit)
                .pipe(Effect.map((rows) => rows.map((row) => ({ kind, ...row }))))
            case "event":
              return db
                .select({
                  id: events.id,
                  description: events.description,
                  location: events.location,
                })
                .from(events)
                .where(after(events.id))
                .orderBy(asc(events.id))
                .limit(limit)
                .pipe(Effect.map((rows) => rows.map((row) => ({ kind, ...row }))))
            case "message":
              return db
                .select({ id: messages.id, bodyText: messages.bodyText })
                .from(messages)
                .where(after(messages.id))
                .orderBy(asc(messages.id))
                .limit(limit)
                .pipe(Effect.map((rows) => rows.map((row) => ({ kind, ...row }))))
            case "comment":
              return db
                .select({ id: comments.id, bodyText: comments.bodyText })
                .from(comments)
                .where(after(comments.id))
                .orderBy(asc(comments.id))
                .limit(limit)
                .pipe(Effect.map((rows) => rows.map((row) => ({ kind, ...row }))))
            case "doc":
              return db
                .select({ id: docs.id, contentText: docs.contentText })
                .from(docs)
                .where(after(docs.id))
                .orderBy(asc(docs.id))
                .limit(limit)
                .pipe(Effect.map((rows) => rows.map((row) => ({ kind, ...row }))))
          }
        }
        return page().pipe(Effect.orDie)
      },
      updateSearchText: (entityId, searchText) =>
        db
          .update(entities)
          .set({ searchText })
          .where(eq(entities.id, entityId))
          .pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)

export const SearchReadsLive = Layer.effect(
  SearchReads,
  Effect.gen(function* () {
    const db = yield* Db

    const hits = (query: SQL) =>
      db.execute<HitRow>(query).pipe(
        Effect.map((result) => result.rows.map(toHitRow)),
        Effect.orDie,
      )

    return SearchReads.of({
      listWindow: (viewer, request) => {
        const spec = matchSpec(request.match, request.q)
        const conditions = filterConditions(request.filter)
        return db
          .execute<WindowRow>(sql`
          with qq as materialized (
            select plainto_tsquery(audit_search_config(), ${request.q}) as tsq
          ),
          cand as (
            select e.id, e.type, e.title, e.project_id, e.updated_at, ${spec.rank} as rank
            from entities e
            cross join qq
            where ${sql.join([...conditions, spec.match, afterKeyset(spec.rank, request.after)], sql` and `)}
            order by rank desc, e.updated_at desc, e.id
            limit ${request.size}
          )
          select c.id, c.type, c.title, c.project_id, c.updated_at,
            c.rank::text as rank_text, c.updated_at::text as updated_text,
            case when ${visibilityCondition(viewer, sql`c.id`)} then 1 else 0 end as visible_flag
          from cand c
          order by c.rank desc, c.updated_at desc, c.id`)
          .pipe(
            Effect.map((result) =>
              result.rows.map((row) => ({
                id: row.id,
                rankText: row.rank_text,
                updatedText: row.updated_text,
                visible: row.visible_flag === 1,
              })),
            ),
            Effect.orDie,
          )
      },
      listHits: (ids, q) => {
        if (ids.length === 0) return Effect.succeed([])
        const snippet =
          q === ""
            ? sql`''`
            : sql`ts_headline(audit_search_config(), m.title || ' ' || m.search_text, plainto_tsquery(audit_search_config(), ${q}), ${HEADLINE})`
        return hits(sql`
            select ${hitColumns(snippet)}
            from entities m
            ${hitJoins}
            where m.id in (${sql.join(
              ids.map((id) => sql`${id}`),
              sql`, `,
            )})`)
      },
      listVisibleIds: (viewer, filter, ids) => {
        if (ids.length === 0) return Effect.succeed([])
        return db
          .execute<{ id: string }>(sql`
            select e.id from entities e
            where e.id in (${sql.join(
              ids.map((id) => sql`${id}`),
              sql`, `,
            )}) and ${sql.join([...filterConditions(filter), visibilityCondition(viewer, sql`e.id`)], sql` and `)}`)
          .pipe(
            Effect.map((result) => result.rows.map((row) => row.id)),
            Effect.orDie,
          )
      },
      listRecentHits: (viewer, userId, limit) =>
        hits(sql`
          select ${hitColumns(sql`''`)}
          from recent_items ri
          join entities m on m.id = ri.entity_id
          ${hitJoins}
          where ri.user_id = ${userId} and m.deleted_at is null and ${visibilityCondition(viewer, sql`m.id`)}
          order by ri.viewed_at desc
          limit ${limit}`),
      listTaskKeyHits: (viewer, q, limit) =>
        hits(sql`
        select ${hitColumns(sql`''`)}
        from entities m
        ${hitJoins}
        where t.id is not null and m.deleted_at is null and ${visibilityCondition(viewer, sql`m.id`)}
          and (p.key || '-' || t.number) ilike ${`${likeEscape(q)}%`}
        order by t.number
        limit ${limit}`),
      listTitleHits: (viewer, q, limit) => {
        const prefix = `${likeEscape(q)}%`
        const contains = `%${likeEscape(q)}%`
        return hits(sql`
        select ${hitColumns(sql`''`)}
        from entities m
        ${hitJoins}
        where m.deleted_at is null and ${visibilityCondition(viewer, sql`m.id`)}
          and (m.title ilike ${contains} or m.title % ${q})
        order by (m.title ilike ${prefix}) desc, similarity(m.title, ${q}) desc, m.title
        limit ${limit}`)
      },
      listDocSwitchHits: (viewer, q, limit, tags) => {
        const prefix = `${likeEscape(q)}%`
        const contains = `%${likeEscape(q)}%`
        // The letters of the query in order, anything between them: "dlnt" finds "Daily notes".
        const fuzzy = `%${[...q.replace(/\s+/g, "")].map(likeEscape).join("%")}%`
        const tagged = tags.length === 0 ? sql`true` : carriesTags(sql`d.id`, tags)
        // Without a query (a `tag:` search alone) every tagged doc matches by its title.
        const searching = q === "" ? sql`false` : sql`true`
        return db
          .execute<SwitchRow>(sql`
          with candidates as (
            select d.id, 'title' as match, e.title as text
            from docs d join entities e on e.id = d.id
            where e.deleted_at is null and (e.title ilike ${fuzzy} or e.title % ${q}) and ${tagged}
            union all
            select d.id, 'alias', a.alias
            from docs d join entities e on e.id = d.id
            cross join lateral unnest(d.aliases) as a(alias)
            where e.deleted_at is null and ${searching} and ${tagged}
              and (a.alias ilike ${fuzzy} or a.alias % ${q})
            union all
            select d.id, 'heading', h.text
            from docs d join entities e on e.id = d.id
            cross join lateral (
              select left((
                select string_agg(part #>> '{}', '')
                from jsonb_path_query(node, 'strict $.**.text') as part
              ), 300) as text
              from jsonb_path_query(d.content, 'strict $.** ? (@.type == "heading")') as node
            ) h
            where e.deleted_at is null and ${searching} and ${tagged}
              and d.content_text ilike ${contains} and h.text ilike ${contains}
          )
          select c.id as doc_id, e.title, d.icon, d.project_id, p.key as project_key,
            c.match, c.text, e.updated_at
          from candidates c
          join docs d on d.id = c.id
          join entities e on e.id = c.id
          left join projects p on p.id = d.project_id
          where ${visibilityCondition(viewer, sql`c.id`)}
          order by
            (case when lower(c.text) = lower(${q}) then 4
              when c.text ilike ${prefix} then 3
              when c.text ilike ${contains} then 2
              else 1 end)
            + (case c.match when 'title' then 0.3 when 'alias' then 0.2 else 0 end)
            + similarity(c.text, ${q}) desc,
            e.updated_at desc, c.text, c.id
          limit ${limit}`)
          .pipe(
            Effect.map((result) =>
              result.rows.map((row) => ({
                docId: row.doc_id,
                title: row.title,
                icon: row.icon,
                projectId: row.project_id,
                projectKey: row.project_key,
                match: row.match,
                text: row.text,
                updatedAt: new Date(row.updated_at),
              })),
            ),
            Effect.orDie,
          )
      },
      findLatestTrailMark: (action) =>
        db
          .select({
            seq: trailEvents.seq,
            at: trailEvents.at,
            updated: sql<number | null>`(${trailEvents.meta}->'details'->>'updated')::int`,
          })
          .from(trailEvents)
          .where(eq(trailEvents.action, action))
          .orderBy(desc(trailEvents.seq))
          .limit(1)
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
    })
  }),
)
