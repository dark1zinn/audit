import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { RecordRecentInput } from "@audit/domain/search/schema"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { SearchStore } from "./ports.ts"

/**
 * Marks an item as opened by the caller for the quick find's recent list. Items the caller cannot
 * see are ignored, so the call never reveals that a hidden item exists.
 */
export const recordRecent = Command.make("search.recordRecent", {
  input: RecordRecentInput,
  output: Schema.Void,
  authorize: () => Effect.void,
  run: ({ entityId }) =>
    Effect.gen(function* () {
      const actor = yield* CurrentActor
      const userId = actorUserId(actor)
      if (userId === null) return
      const store = yield* SearchStore
      const visibleRow = yield* store.findVisibleEntity(actor, entityId)
      if (visibleRow === undefined) return
      yield* store.upsertRecentItem(userId, entityId)
    }),
})
