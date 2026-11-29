/**
 * Cross-references: mentions and links become rows in `references`, diffed in the same transaction
 * as the change that made them. Also cross-entity reads: resolving mention and link targets, and
 * backlinks into an entity. Invisible entities are masked (`restricted`, untitled); soft-deleted
 * ones are `deleted` to callers who could see them before deletion, `restricted` to the rest.
 */
import { type Actor, actorUserId, CurrentActor } from "@audit/domain/actor"
import type { BacklinkGroup, Backlink, EntityRef } from "@audit/domain/docs/schema"
import type { EntityType, ReferenceKind } from "@audit/domain/entity"
import type { EntityId, UserId } from "@audit/domain/ids"
import { Context, Effect } from "effect"
import { emit } from "./trail.ts"

export interface ReferenceTarget {
  readonly targetId: EntityId
  readonly snippet?: string
}

export interface StoredReference {
  readonly targetId: EntityId
  readonly snippet: string | null
}

export interface NewReference {
  readonly sourceId: EntityId
  readonly targetId: EntityId
  readonly kind: ReferenceKind
  readonly snippet: string | null
  readonly createdBy: UserId | null
}

export interface ReferencedEntity {
  readonly id: EntityId
  readonly type: EntityType
  readonly title: string
  readonly deletedAt: Date | null
}

/** Where an entity opens in the client: its project key, task number, channel or start. */
export interface EntityRoute {
  readonly id: EntityId
  readonly projectKey: string | null
  readonly number: number | null
  readonly channelId: EntityId | null
  readonly startsAt: Date | null
}

export interface BacklinkSource {
  readonly sourceId: EntityId
  readonly sourceType: EntityType
  readonly sourceTitle: string
  readonly kind: ReferenceKind
  readonly snippet: string | null
  readonly updatedAt: Date
}

export interface ReferenceStoreShape {
  /** The `kind` references from `sourceId`. */
  readonly listTargets: (
    sourceId: EntityId,
    kind: ReferenceKind,
  ) => Effect.Effect<ReadonlyArray<StoredReference>>
  /**
   * The existing ids among `ids` that `viewer` can see. People see live entities only; the system
   * sees every row, soft-deleted included.
   */
  readonly filterVisible: (
    viewer: Actor,
    ids: ReadonlyArray<EntityId>,
  ) => Effect.Effect<ReadonlyArray<EntityId>>
  /**
   * The ids among `ids` that `viewer` could see before they were deleted; the system, every row.
   */
  readonly filterFormerlyVisible: (
    viewer: Actor,
    ids: ReadonlyArray<EntityId>,
  ) => Effect.Effect<ReadonlyArray<EntityId>>
  readonly deleteTargets: (
    sourceId: EntityId,
    kind: ReferenceKind,
    targetIds: ReadonlyArray<EntityId>,
  ) => Effect.Effect<void>
  readonly insert: (rows: ReadonlyArray<NewReference>) => Effect.Effect<void>
  readonly updateSnippet: (
    sourceId: EntityId,
    targetId: EntityId,
    kind: ReferenceKind,
    snippet: string | null,
  ) => Effect.Effect<void>
  /** Entities with these ids, live or soft-deleted. */
  readonly findEntities: (
    ids: ReadonlyArray<EntityId>,
  ) => Effect.Effect<ReadonlyArray<ReferencedEntity>>
  readonly findRoutes: (ids: ReadonlyArray<EntityId>) => Effect.Effect<ReadonlyArray<EntityRoute>>
  /** Live sources `viewer` can see that reference `targetId`, most recently updated first. */
  readonly listBacklinkSources: (
    viewer: Actor,
    targetId: EntityId,
  ) => Effect.Effect<ReadonlyArray<BacklinkSource>>
}

export class ReferenceStore extends Context.Service<ReferenceStore, ReferenceStoreShape>()(
  "@audit/application/ReferenceStore",
) {}

/**
 * Makes the `kind` references from `sourceId` exactly `targets`. Unknown target IDs are ignored.
 * Targets the content no longer names are removed even when the actor cannot see them: the
 * content is the source of truth, and dropping a row reveals nothing. Every target whose backlinks
 * changed (added, removed or re-snippeted) gets a `BacklinksChanged` event, so open backlink panels
 * refresh. Returns the newly added target IDs (for mention notifications).
 */
export const syncReferences = (
  sourceId: EntityId,
  kind: ReferenceKind,
  targets: ReadonlyArray<ReferenceTarget>,
) =>
  Effect.gen(function* () {
    const store = yield* ReferenceStore
    const actor = yield* CurrentActor
    const existing = yield* store.listTargets(sourceId, kind)
    const wanted = new Map(targets.map((t) => [t.targetId as string, t.snippet ?? null]))
    const current = new Map(existing.map((r) => [r.targetId as string, r.snippet]))

    const removed = [...current.keys()].filter((id) => !wanted.has(id)) as EntityId[]
    if (removed.length > 0) {
      yield* store.deleteTargets(sourceId, kind, removed)
    }

    const candidates = [...wanted.keys()].filter((id) => !current.has(id)) as EntityId[]
    const known = candidates.length === 0 ? [] : yield* store.filterVisible(actor, candidates)
    const added = known.filter((id) => id !== sourceId)
    if (added.length > 0) {
      yield* store.insert(
        added.map((targetId) => ({
          sourceId,
          targetId,
          kind,
          snippet: wanted.get(targetId) ?? null,
          createdBy: actorUserId(actor),
        })),
      )
    }

    const resnippeted: Array<EntityId> = []
    for (const [targetId, snippet] of wanted) {
      if (current.has(targetId) && current.get(targetId) !== snippet) {
        yield* store.updateSnippet(sourceId, targetId as EntityId, kind, snippet)
        resnippeted.push(targetId as EntityId)
      }
    }
    for (const targetId of [...removed, ...added, ...resnippeted]) {
      yield* emit({
        _tag: "BacklinksChanged",
        entityId: targetId,
        projectId: null,
        actorId: null,
        version: null,
      })
    }
    return added
  })

/**
 * Entity refs for the given ids, keyed by id. Ids the caller cannot see and ids that do not exist
 * get the same `restricted` ref, so the answer never tells whether an invisible id exists.
 */
export const resolveEntities = (ids: ReadonlyArray<EntityId>) =>
  Effect.gen(function* () {
    const store = yield* ReferenceStore
    const actor = yield* CurrentActor
    const out: Record<string, EntityRef> = {}
    if (ids.length === 0) return out
    const rows = yield* store.findEntities(ids)
    const visibleIds = new Set<string>(yield* store.filterVisible(actor, ids))
    // A soft-deleted entity shows as deleted (with its type, never its title) only to callers who
    // could see it before it was deleted; to everyone else it is indistinguishable from restricted.
    const deletedIds = rows.filter((row) => row.deletedAt !== null).map((row) => row.id)
    const formerlySeen =
      deletedIds.length === 0 ? [] : yield* store.filterFormerlyVisible(actor, deletedIds)
    const formerlyVisibleIds = new Set<string>(formerlySeen)
    const routeRows =
      visibleIds.size === 0 ? [] : yield* store.findRoutes([...visibleIds] as EntityId[])
    const routeById = new Map<string, EntityRoute>(routeRows.map((row) => [row.id, row]))
    const rowById = new Map(rows.map((row) => [row.id, row]))
    for (const id of new Set(ids)) {
      const row = rowById.get(id)
      if (row === undefined) {
        out[id] = { id, restricted: true, deleted: false }
        continue
      }
      if (visibleIds.has(row.id)) {
        const route = routeById.get(row.id)
        const key =
          route?.projectKey != null && route.number != null
            ? `${route.projectKey}-${route.number}`
            : undefined
        out[id] = {
          id,
          type: row.type,
          title: row.title,
          ...(key === undefined ? {} : { key }),
          ...(route?.projectKey == null ? {} : { projectKey: route.projectKey }),
          ...(route?.number == null ? {} : { number: route.number }),
          ...(route?.startsAt == null ? {} : { startsAt: route.startsAt.toISOString() }),
          ...(route?.channelId == null ? {} : { channelId: route.channelId as EntityId }),
          restricted: false,
          deleted: false,
        }
      } else if (formerlyVisibleIds.has(row.id)) {
        out[id] = { id, type: row.type, restricted: false, deleted: true }
      } else {
        out[id] = { id, restricted: true, deleted: false }
      }
    }
    return out
  })

/** Live sources the caller can see that reference `entityId`, grouped by source type. */
export const backlinks = (entityId: EntityId) =>
  Effect.gen(function* () {
    const store = yield* ReferenceStore
    const actor = yield* CurrentActor
    const [target] = yield* store.filterVisible(actor, [entityId])
    if (target === undefined) return []
    const rows = yield* store.listBacklinkSources(actor, entityId)
    const groups = new Map<string, Backlink[]>()
    for (const row of rows) {
      const item: Backlink = {
        sourceId: row.sourceId,
        sourceType: row.sourceType,
        sourceTitle: row.sourceTitle,
        kind: row.kind,
        snippet: row.snippet ?? "",
        updatedAt: row.updatedAt,
      }
      groups.set(row.sourceType, [...(groups.get(row.sourceType) ?? []), item])
    }
    return [...groups].map(([type, items]): BacklinkGroup => ({ type, items }))
  })
