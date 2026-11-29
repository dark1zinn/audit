import { actorUserId, CurrentActor } from "@audit/domain/actor"
import type { RecordRecentInput } from "@audit/domain/search/schema"
import { Effect } from "effect"
import { SearchStore } from "./ports.ts"

/**
 * Marks an item as opened by the caller for the quick find's recent list. Items the caller cannot
 * see are ignored, so the call never reveals that a hidden item exists. A personal navigation
 * hint, not a change to workspace data, so it is a single upsert without an audit entry.
 */
export const recordRecent = ({ entityId }: RecordRecentInput) =>
  Effect.gen(function* () {
    const actor = yield* CurrentActor
    const userId = actorUserId(actor)
    if (userId === null) return
    const store = yield* SearchStore
    const visibleRow = yield* store.findVisibleEntity(actor, entityId)
    if (visibleRow === undefined) return
    yield* store.upsertRecentItem(userId, entityId)
  }).pipe(Effect.withSpan("search.recordRecent"))
