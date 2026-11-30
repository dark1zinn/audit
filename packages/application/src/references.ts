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

/**
 * What a reference points at: an entity, or (for an unresolved `[[Title]]` link, `targetId` null)
 * the title it names. `anchor` is a heading id or `^` and a block id in the target.
 */
export interface ReferenceTarget {
  readonly targetId: EntityId | null
  readonly anchor?: string | null
  readonly title?: string | null
  readonly snippet?: string
}

export interface StoredReference {
  readonly id: string
  readonly targetId: EntityId | null
  readonly anchor: string | null
  readonly title: string | null
  readonly snippet: string | null
}

export interface NewReference {
  readonly sourceId: EntityId
  readonly targetId: EntityId | null
  readonly targetAnchor: string | null
  /** Set only while unresolved (`targetId` null). */
  readonly targetTitle: string | null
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
  /** Deletes the reference rows with these ids. */
  readonly deleteRows: (ids: ReadonlyArray<string>) => Effect.Effect<void>
  readonly insert: (rows: ReadonlyArray<NewReference>) => Effect.Effect<void>
  readonly updateSnippet: (id: string, snippet: string | null) => Effect.Effect<void>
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
  /**
   * Live docs `viewer` can see holding an unresolved wikilink or embed whose title is `title`,
   * ignoring case.
   */
  readonly listUnresolvedSources: (
    viewer: Actor,
    title: string,
  ) => Effect.Effect<ReadonlyArray<EntityId>>
}

export class ReferenceStore extends Context.Service<ReferenceStore, ReferenceStoreShape>()(
  "@audit/application/ReferenceStore",
) {}

/** One reference's identity: its target (id, or title while unresolved) and anchor. */
const targetKey = (target: {
  readonly targetId: EntityId | null
  readonly anchor?: string | null
  readonly title?: string | null
}) => `${target.targetId ?? `\u0000${target.title ?? ""}`}\u0000${target.anchor ?? ""}`

/**
 * Makes the `kind` references from `sourceId` exactly `targets`. Unknown target IDs are ignored;
 * unresolved targets (no id, a title) are kept as they name nothing the actor could not see.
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
    const wanted = new Map(targets.map((target) => [targetKey(target), target]))
    const current = new Map(existing.map((row) => [targetKey(row), row]))

    const removed = [...current].filter(([key]) => !wanted.has(key)).map(([, row]) => row)
    if (removed.length > 0) yield* store.deleteRows(removed.map((row) => row.id))

    const candidates = [...wanted].filter(([key]) => !current.has(key)).map(([, target]) => target)
    const candidateIds = [
      ...new Set(
        candidates.flatMap((target) => (target.targetId === null ? [] : [target.targetId])),
      ),
    ]
    const visible = new Set<string>(
      candidateIds.length === 0 ? [] : yield* store.filterVisible(actor, candidateIds),
    )
    const added = candidates.filter((target) =>
      target.targetId === null
        ? (target.title ?? "").length > 0
        : visible.has(target.targetId) && target.targetId !== sourceId,
    )
    if (added.length > 0) {
      yield* store.insert(
        added.map((target) => ({
          sourceId,
          targetId: target.targetId,
          targetAnchor: target.anchor ?? null,
          targetTitle: target.targetId === null ? (target.title ?? null) : null,
          kind,
          snippet: target.snippet ?? null,
          createdBy: actorUserId(actor),
        })),
      )
    }

    const resnippeted: Array<EntityId | null> = []
    for (const [key, target] of wanted) {
      const row = current.get(key)
      if (row !== undefined && row.snippet !== (target.snippet ?? null)) {
        yield* store.updateSnippet(row.id, target.snippet ?? null)
        resnippeted.push(row.targetId)
      }
    }
    const changed = new Set<EntityId>()
    for (const targetId of [
      ...removed.map((row) => row.targetId),
      ...added.map((target) => target.targetId),
      ...resnippeted,
    ]) {
      if (targetId !== null) changed.add(targetId)
    }
    for (const targetId of changed) {
      yield* emit({
        _tag: "BacklinksChanged",
        entityId: targetId,
        projectId: null,
        actorId: null,
        version: null,
      })
    }
    return [
      ...new Set(added.flatMap((target) => (target.targetId === null ? [] : [target.targetId]))),
    ]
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

/**
 * Live sources the caller can see that reference `entityId`, grouped by source type. Each source is
 * listed once, with every kind of reference it makes (a doc that links and embeds the target is one
 * item with both kinds) and the snippet of its most recent one.
 */
export const backlinks = (entityId: EntityId) =>
  Effect.gen(function* () {
    const store = yield* ReferenceStore
    const actor = yield* CurrentActor
    const [target] = yield* store.filterVisible(actor, [entityId])
    if (target === undefined) return []
    const rows = yield* store.listBacklinkSources(actor, entityId)
    const sources = new Map<
      string,
      { readonly row: BacklinkSource; readonly kinds: ReferenceKind[] }
    >()
    for (const row of rows) {
      const listed = sources.get(row.sourceId)
      if (listed === undefined) sources.set(row.sourceId, { row, kinds: [row.kind] })
      else if (!listed.kinds.includes(row.kind)) listed.kinds.push(row.kind)
    }
    const groups = new Map<string, Backlink[]>()
    for (const { row, kinds } of sources.values()) {
      const item: Backlink = {
        sourceId: row.sourceId,
        sourceType: row.sourceType,
        sourceTitle: row.sourceTitle,
        kinds,
        snippet: row.snippet ?? "",
        updatedAt: row.updatedAt,
      }
      groups.set(row.sourceType, [...(groups.get(row.sourceType) ?? []), item])
    }
    return [...groups].map(([type, items]): BacklinkGroup => ({ type, items }))
  })
