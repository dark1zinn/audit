/**
 * The audit trail tables: entry inserts, reads, chain checks, chaining and the sealed HMAC key.
 */
import { TrailStore } from "@audit/application/trail"
import { trailEvents, trailKey, userProfiles } from "@audit/db/schema"
import { type Actor, actorUserId } from "@audit/domain/actor"
import type { EntityId, ProjectId, TrailEventId, UserId } from "@audit/domain/ids"
import type { TrailDiff, TrailEvent, TrailMeta } from "@audit/domain/trail/schema"
import { and, desc, eq, gte, isNull, lt, lte, type SQL, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"
import { adminManagedKind, visibleTo } from "./access.ts"

const actorColumns = (actor: Actor) => {
  switch (actor._tag) {
    case "user":
      return { actorType: "user" as const, actorId: actor.userId, onBehalfOf: null }
    case "ai":
      return { actorType: "ai" as const, actorId: null, onBehalfOf: actor.onBehalfOf }
    case "system":
      return { actorType: "system" as const, actorId: null, onBehalfOf: null }
  }
}

const toEvent = (
  row: typeof trailEvents.$inferSelect & { readonly actorName: string | null },
): TrailEvent => ({
  id: row.id as TrailEventId,
  seq: row.seq,
  at: row.at,
  actorType: row.actorType,
  actorId: row.actorId as UserId | null,
  actorName: row.actorName,
  onBehalfOf: row.onBehalfOf as UserId | null,
  action: row.action,
  entityId: row.entityId as EntityId | null,
  entityType: row.entityType,
  projectId: row.projectId as ProjectId | null,
  diff: row.diff as TrailDiff | null,
  meta: row.meta as TrailMeta,
})

/**
 * Rows `viewer` may read (see `TrailStoreShape.listEvents`): the subject entity is visible, deleted
 * or not; a purged subject falls back to its channel or to owner/admin management of its kind,
 * which never covers a person's private docs (`meta.personal`, kept on the row because the doc that
 * said so is gone); a channel named in `details.channelId` must be visible too.
 * A row naming nothing at all (the command pipeline's row for a command that recorded no entry:
 * read state, saved messages, preferences) is its actor's own activity, readable only by them.
 */
const readableBy = (viewer: Actor): SQL | undefined => {
  const userId = actorUserId(viewer)
  if (userId === null) return undefined
  const viewerId = sql`${userId}`
  const entityId = sql`${trailEvents.entityId}`
  const channelId = sql`(${trailEvents.meta} -> 'details' ->> 'channelId')`
  return sql`((${entityId} is null
      or ${visibleTo(userId, entityId, { includeDeleted: true })}
      or (not exists (select 1 from entities tr_e where tr_e.id = ${entityId})
        and (${channelId} is not null
          or ${adminManagedKind(viewerId, sql`${trailEvents.entityType}`, sql`${trailEvents.projectId}`, sql`${trailEvents.meta}`)})))
    and (${channelId} is null
      or ${visibleTo(userId, sql`${channelId}::uuid`, { includeDeleted: true })})
    and not (${entityId} is null and ${trailEvents.projectId} is null and ${trailEvents.diff} is null
      and (${trailEvents.meta} -> 'details') is null and ${trailEvents.actorType} <> 'system'
      and coalesce(${trailEvents.actorId}, ${trailEvents.onBehalfOf}) is distinct from ${viewerId}::uuid))`
}

export const TrailStoreLive = Layer.effect(
  TrailStore,
  Effect.gen(function* () {
    const db = yield* Db
    /** Whether `table.column` exists yet; cached once seen, since a migrated column stays. */
    const columnProbe = (table: string, column: string) => {
      let present = false
      return Effect.suspend(() =>
        present
          ? Effect.succeed(true)
          : db
              .execute<{ present: boolean }>(
                sql`select exists (select 1 from information_schema.columns
                  where table_schema = current_schema() and table_name = ${table}
                    and column_name = ${column}) as present`,
              )
              .pipe(
                Effect.map((result) => {
                  present = result.rows[0]?.present === true
                  return present
                }),
                Effect.orDie,
              ),
      )
    }
    /**
     * Whether the database has row MACs (the `trail_row_mac` migration). An operator command such
     * as `audit backup` can run with this build before the server migrates the database; its trail
     * rows are then written as before, and once the migration runs they fall below
     * `trail_key.row_mac_from` and verify through the chain alone.
     */
    const hasRowMacs = columnProbe("trail_events", "row_mac")
    /** Whether docs can be a person's private docs yet (the `daily_notes` migration), likewise. */
    const hasPersonalDocs = columnProbe("docs", "personal_owner_id")
    return TrailStore.of({
      // One statement computes the row MAC over the values it inserts (id and time included).
      append: (row, key) =>
        Effect.gen(function* () {
          const actor = actorColumns(row.actor)
          // A row whose subject sits in a person's private docs (a daily note, its comments and
          // files) says so in `meta.personal`, so it stays out of admin reach after a purge.
          const personal =
            row.entityId !== null && (yield* hasPersonalDocs)
              ? sql`case when exists (
                  select 1 from entities tr_s join docs tr_d on tr_d.id = any(tr_s.access_path)
                  where tr_s.id = ${row.entityId}::uuid and tr_d.personal_owner_id is not null
                ) then '{"personal": true}'::jsonb else '{}'::jsonb end`
              : sql`'{}'::jsonb`
          const values = sql`select uuidv7() as id, now() as at, ${actor.actorType}::text as actor_type,
            ${actor.actorId}::uuid as actor_id, ${actor.onBehalfOf}::uuid as on_behalf_of,
            ${row.action}::text as action, ${row.entityId}::uuid as entity_id,
            ${row.entityType}::text as entity_type, ${row.projectId}::uuid as project_id,
            ${row.diff === null ? null : JSON.stringify(row.diff)}::jsonb as diff,
            ${JSON.stringify(row.meta)}::jsonb || ${personal} as meta`
          const statement = (yield* hasRowMacs)
            ? sql`insert into trail_events (id, at, actor_type, actor_id, on_behalf_of, action,
                  entity_id, entity_type, project_id, diff, meta, row_mac)
                select v.id, v.at, v.actor_type, v.actor_id, v.on_behalf_of, v.action, v.entity_id,
                  v.entity_type, v.project_id, v.diff, v.meta,
                  trail_row_mac(v.id, v.at, v.actor_type, v.actor_id, v.on_behalf_of, v.action,
                    v.entity_id, v.entity_type, v.project_id, v.diff, v.meta, ${key})
                from (${values}) v`
            : sql`insert into trail_events (id, at, actor_type, actor_id, on_behalf_of, action,
                  entity_id, entity_type, project_id, diff, meta)
                ${values}`
          yield* db.execute(statement).pipe(Effect.orDie)
        }),

      listEvents: (viewer, query) => {
        const conditions: Array<SQL> = []
        const readable = readableBy(viewer)
        if (readable !== undefined) conditions.push(readable)
        if (query.actorId !== undefined) {
          conditions.push(
            sql`(${trailEvents.actorId} = ${query.actorId} or ${trailEvents.onBehalfOf} = ${query.actorId})`,
          )
        }
        if (query.action !== undefined) {
          conditions.push(
            sql`${trailEvents.action} like ${`${query.action.replace(/[%_]/g, "\\$&")}%`}`,
          )
        }
        if (query.entityId !== undefined) conditions.push(eq(trailEvents.entityId, query.entityId))
        if (query.projectId !== undefined) {
          conditions.push(eq(trailEvents.projectId, query.projectId))
        }
        if (query.from !== undefined) conditions.push(gte(trailEvents.at, query.from))
        if (query.to !== undefined) conditions.push(lte(trailEvents.at, query.to))
        if (query.before !== undefined) conditions.push(lt(trailEvents.seq, query.before))
        return db
          .select({ event: trailEvents, actorName: userProfiles.displayName })
          .from(trailEvents)
          .leftJoin(
            userProfiles,
            sql`${userProfiles.userId} = coalesce(${trailEvents.actorId}, ${trailEvents.onBehalfOf})`,
          )
          .where(and(...conditions))
          .orderBy(desc(trailEvents.seq))
          .limit(query.limit)
          .pipe(
            Effect.map((rows) => rows.map((r) => toEvent({ ...r.event, actorName: r.actorName }))),
            Effect.orDie,
          )
      },

      checkChain: (key) =>
        db
          .execute<{ checked: number; first_broken: number | null }>(
            sql`
              select count(*)::int as checked,
                min(chain_pos) filter (where valid is not true)::int as first_broken
              from (
                select chain_pos,
                  (
                    case when chain_pos <= (select legacy_through from trail_key where id = 1)
                      then hash = trail_event_hash(t)
                      else hash = trail_event_mac(t, ${key})
                    end
                  )
                    and (seq < (select row_mac_from from trail_key where id = 1)
                      or row_mac = trail_row_mac(t, ${key}))
                    -- Only the first row has no predecessor; its prev_hash is checked against the
                    -- purge anchor. Every later row must link to the hash before it, and a NULL
                    -- anywhere makes the row invalid (valid is not true).
                    and (lag(chain_pos) over (order by chain_pos) is null
                      or (prev_hash = lag(hash) over (order by chain_pos)
                        and chain_pos = lag(chain_pos) over (order by chain_pos) + 1))
                    as valid
                from trail_events t
                where chain_pos is not null
              ) chain`,
          )
          .pipe(
            Effect.map((result) => ({
              checked: result.rows[0]?.checked ?? 0,
              firstBrokenPos: result.rows[0]?.first_broken ?? null,
            })),
            Effect.orDie,
          ),

      chainHead: () =>
        db
          .execute<{ chain_pos: number; hash: string }>(
            sql`select chain_pos::int as chain_pos, hash from trail_events
              where chain_pos is not null order by chain_pos desc limit 1`,
          )
          .pipe(
            Effect.map(({ rows: [row] }) =>
              row === undefined ? undefined : { chainPos: row.chain_pos, hash: row.hash },
            ),
            Effect.orDie,
          ),

      containsEntry: (head) =>
        db
          .execute<{ found: boolean }>(
            sql`select exists(
              select 1 from trail_events
              where chain_pos = ${head.chainPos} and hash = ${head.hash}
            ) as found`,
          )
          .pipe(
            Effect.map((result) => result.rows[0]?.found === true),
            Effect.orDie,
          ),

      countUnchained: (key) =>
        db
          .execute<{ pending: number; overdue: number }>(
            sql`select count(*) filter (where chain_pos is null)::int as pending,
                count(*) filter (where chain_pos is null and (at < now() - interval '60 seconds'
                  or (seq >= (select row_mac_from from trail_key where id = 1)
                    and row_mac is distinct from trail_row_mac(t, ${key}))))::int as overdue
              from trail_events t`,
          )
          .pipe(
            Effect.map((result) => ({
              pending: result.rows[0]?.pending ?? 0,
              overdue: result.rows[0]?.overdue ?? 0,
            })),
            Effect.orDie,
          ),

      chainStart: () =>
        db
          .execute<{ chain_pos: number; prev_hash: string | null }>(
            sql`select chain_pos::int as chain_pos, prev_hash from trail_events
              where chain_pos is not null order by chain_pos limit 1`,
          )
          .pipe(
            Effect.map(({ rows: [row] }) =>
              row === undefined ? undefined : { chainPos: row.chain_pos, prevHash: row.prev_hash },
            ),
            Effect.orDie,
          ),

      anchor: () =>
        db
          .execute<{ kept_pos: number; kept_prev_hash: string | null }>(
            sql`select kept_pos::int as kept_pos, kept_prev_hash from trail_anchor`,
          )
          .pipe(
            Effect.map(({ rows: [row] }) =>
              row === undefined
                ? undefined
                : { keptPos: row.kept_pos, keptPrevHash: row.kept_prev_hash },
            ),
            Effect.orDie,
          ),

      hasUnchained: () =>
        db
          .execute<{ pending: boolean }>(
            sql`select exists (select 1 from trail_events where chain_pos is null) as pending`,
          )
          .pipe(
            Effect.map((result) => result.rows[0]?.pending === true),
            Effect.orDie,
          ),

      chainBatch: (key, batch) =>
        db.execute<{ chained: number }>(sql`select trail_chain(${key}, ${batch}) as chained`).pipe(
          Effect.map((result) => Number(result.rows[0]?.chained ?? 0)),
          Effect.orDie,
        ),

      readKey: () =>
        db
          .select({ ciphertext: trailKey.keyCiphertext, nonce: trailKey.keyNonce })
          .from(trailKey)
          .where(eq(trailKey.id, 1))
          .pipe(
            Effect.map(([row]) =>
              row?.ciphertext == null || row.nonce == null
                ? undefined
                : { ciphertext: row.ciphertext, nonce: row.nonce },
            ),
            Effect.orDie,
          ),

      storeKeyIfAbsent: (sealed) =>
        db
          .update(trailKey)
          .set({ keyCiphertext: sealed.ciphertext, keyNonce: sealed.nonce })
          .where(and(eq(trailKey.id, 1), isNull(trailKey.keyCiphertext)))
          .pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)
