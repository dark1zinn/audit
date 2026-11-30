/**
 * The audit log (trail). Entries are written inside the command's transaction, so an entry exists
 * exactly when the change it describes committed; each carries an HMAC of its content under the
 * trail key, so only the app can write entries the chain accepts. The hash chain is extended after
 * commit.
 */
import { type Actor, CurrentActor } from "@audit/domain/actor"
import type { DomainEvent } from "@audit/domain/events"
import type { EntityId, ProjectId } from "@audit/domain/ids"
import type { TrailDiff, TrailEvent, TrailFilter, TrailHead } from "@audit/domain/trail/schema"
import { Context, Effect, Redacted } from "effect"
import { RequestMeta } from "./request.ts"
import { type Sealed, Secrets, type SecretsShape } from "./shared/secrets.ts"
import { generateToken } from "./shared/tokens.ts"

export interface TrailEntry {
  readonly action: string
  readonly entityId?: EntityId | null
  readonly entityType?: string | null
  readonly projectId?: ProjectId | null
  readonly diff?: TrailDiff | null
  readonly details?: Record<string, unknown>
}

/** One audit row as stored: the actor is split into columns by the adapter. */
export interface TrailRow {
  readonly actor: Actor
  readonly action: string
  readonly entityId: EntityId | null
  readonly entityType: string | null
  readonly projectId: ProjectId | null
  readonly diff: TrailDiff | null
  readonly meta: Record<string, unknown>
}

/** `listEvents` filter: `TrailFilter` with the number of rows to return. */
export type TrailEventQuery = Omit<TrailFilter, "limit"> & { readonly limit: number }

export interface TrailChainCheck {
  /** Chained rows checked. */
  readonly checked: number
  /** Lowest chain position whose hash, link or position is wrong. */
  readonly firstBrokenPos: number | null
}

export interface TrailChainStart {
  readonly chainPos: number
  readonly prevHash: string | null
}

export interface TrailAnchor {
  readonly keptPos: number
  readonly keptPrevHash: string | null
}

export interface TrailUnchainedCounts {
  readonly pending: number
  /** Unchained for more than the chainer's 60-second grace period. */
  readonly overdue: number
}

export interface TrailStoreShape {
  /**
   * Inserts one unchained audit row with its row MAC under `key`; joins the running transaction.
   */
  readonly append: (row: TrailRow, key: string) => Effect.Effect<void>
  /**
   * Newest first (by `seq`), with the actor's display name; at most `query.limit` rows, all of them
   * readable by `viewer`. A row is readable when it names no entity, or names one `viewer` can see
   * or could see before it was deleted; a row whose `details.channelId` names a channel also needs
   * that channel. Once an entity is purged, its row stays only when it is content `viewer` manages
   * as an owner or admin (project content and docs) or when its channel is readable. A system viewer
   * reads every row.
   */
  readonly listEvents: (
    viewer: Actor,
    query: TrailEventQuery,
  ) => Effect.Effect<ReadonlyArray<TrailEvent>>
  /**
   * Checks every chained row: its hash (legacy SHA-256 up to `trail_key.legacy_through`, HMAC under
   * `key` after), its row MAC under `key` (rows from `trail_key.row_mac_from` on), its link to the
   * previous row and its position.
   */
  readonly checkChain: (key: string) => Effect.Effect<TrailChainCheck>
  /** The newest chained row. */
  readonly chainHead: () => Effect.Effect<TrailHead | undefined>
  /** True when a chained row sits at `head.chainPos` with `head.hash`. */
  readonly containsEntry: (head: TrailHead) => Effect.Effect<boolean>
  /**
   * Counts unchained rows. `overdue` also counts rows that will never be chained: those whose row
   * MAC does not verify under `key` (inserted without the app).
   */
  readonly countUnchained: (key: string) => Effect.Effect<TrailUnchainedCounts>
  /** The oldest chained row. */
  readonly chainStart: () => Effect.Effect<TrailChainStart | undefined>
  /** Where the latest retention purge left the chain. */
  readonly anchor: () => Effect.Effect<TrailAnchor | undefined>
  readonly hasUnchained: () => Effect.Effect<boolean>
  /** Chains up to `batch` committed rows with `key`; returns how many it chained. */
  readonly chainBatch: (key: string, batch: number) => Effect.Effect<number>
  /** The sealed trail key, or `undefined` before one is stored. */
  readonly readKey: () => Effect.Effect<Sealed | undefined>
  /** Stores `sealed` unless a key is already stored (concurrent first writers keep one key). */
  readonly storeKeyIfAbsent: (sealed: Sealed) => Effect.Effect<void>
}

export class TrailStore extends Context.Service<TrailStore, TrailStoreShape>()(
  "@audit/application/TrailStore",
) {}

/** State of the command being run: its audit entries and the events to publish after commit. */
export class CommandScope extends Context.Service<
  CommandScope,
  {
    readonly name: string
    readonly events: Array<DomainEvent>
    trailEntries: number
    /** Set by `nothingChanged`: the command wrote nothing, so it leaves no trail entry. */
    unchanged?: boolean
  }
>()("@audit/application/CommandScope") {}

export const TRAIL_KEY_PURPOSE = "trail-key"

/**
 * Plaintext keys already opened, per store and secrets: the key itself never changes (rotation only
 * re-seals it), so it is opened once instead of on every trail write.
 */
const openedKeys = new WeakMap<TrailStoreShape, WeakMap<SecretsShape, string>>()

/**
 * The HMAC key of the audit trail. It is generated once, stored sealed under AUDIT_SECRET_KEY, and
 * needed by every trail write, chaining and verification; rotate-secret re-seals it. The first call
 * stores a freshly generated key; later calls read it.
 */
export const loadTrailKey = Effect.gen(function* () {
  const store = yield* TrailStore
  const secrets = yield* Secrets
  const cached = openedKeys.get(store)?.get(secrets)
  if (cached !== undefined) return cached
  let row = yield* store.readKey()
  if (row === undefined) {
    const sealed = yield* secrets.seal(TRAIL_KEY_PURPOSE, generateToken(32))
    // Conditional, so concurrent first writers settle on the one stored key.
    yield* store.storeKeyIfAbsent(sealed)
    row = yield* store.readKey()
  }
  if (row === undefined) {
    return yield* Effect.die(new Error("trail key row is missing"))
  }
  const key = yield* secrets
    .open(TRAIL_KEY_PURPOSE, row)
    .pipe(
      Effect.catchDefect(() =>
        Effect.die(
          new Error(
            "AUDIT_SECRET_KEY does not open the trail key; restore with the original secret",
          ),
        ),
      ),
    )
  const plain = Redacted.value(key)
  const bySecrets = openedKeys.get(store) ?? new WeakMap<SecretsShape, string>()
  bySecrets.set(secrets, plain)
  openedKeys.set(store, bySecrets)
  return plain
})

/** Writes one audit entry for the current actor and request. */
export const writeTrail = (entry: TrailEntry) =>
  Effect.gen(function* () {
    const store = yield* TrailStore
    const actor = yield* CurrentActor
    const request = yield* RequestMeta
    const key = yield* loadTrailKey
    const meta = {
      ...request,
      ...(entry.details === undefined ? {} : { details: entry.details }),
      ...(actor._tag === "system" ? { system: actor.reason } : {}),
    }
    yield* store.append(
      {
        actor,
        action: entry.action,
        entityId: entry.entityId ?? null,
        entityType: entry.entityType ?? null,
        projectId: entry.projectId ?? null,
        diff: entry.diff ?? null,
        meta,
      },
      key,
    )
  })

/** Records an audit entry for the running command, inside the command's transaction. */
export const record = (entry: TrailEntry) =>
  Effect.gen(function* () {
    const scope = yield* CommandScope
    yield* writeTrail(entry)
    scope.trailEntries++
  })

/**
 * Marks the running command as a no-op (the request matched what is stored): it writes nothing,
 * so it records no audit entry. Only for commands that then write nothing at all.
 */
export const nothingChanged = Effect.gen(function* () {
  const scope = yield* CommandScope
  scope.unchanged = true
})

/** Queues a domain event, published only if the command commits. */
export const emit = (event: DomainEvent) =>
  Effect.gen(function* () {
    const scope = yield* CommandScope
    scope.events.push(event)
  })

/** Field-level diff between two snapshots, limited to `fields`. */
export const diff = <T extends Record<string, unknown>>(
  before: T,
  after: Partial<T>,
  fields: ReadonlyArray<keyof T & string>,
): TrailDiff => {
  const changes: Record<string, readonly [unknown, unknown]> = {}
  for (const field of fields) {
    if (!(field in after)) continue
    const a = before[field]
    const b = after[field]
    if (JSON.stringify(a) !== JSON.stringify(b)) changes[field] = [a ?? null, b ?? null]
  }
  return changes
}
