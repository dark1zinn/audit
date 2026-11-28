/**
 * What AI output shown to a group may draw on: only items every member of the group can see, so
 * a summary or suggestion never reveals an item to someone who could not read it.
 */
import type { EntityId, UserId } from "@audit/domain/ids"
import { Effect } from "effect"
import { AiUpkeepStore } from "./ports.ts"

/** The ids among `ids` that every person in `readers` can see. */
export const visibleToEveryone = (readers: ReadonlyArray<UserId>, ids: ReadonlyArray<EntityId>) =>
  Effect.gen(function* () {
    const store = yield* AiUpkeepStore
    let allowed = new Set(ids)
    for (const reader of readers) {
      if (allowed.size === 0) break
      const readable = new Set(yield* store.listVisibleIds(reader, [...allowed]))
      allowed = new Set([...allowed].filter((id) => readable.has(id)))
    }
    return allowed
  })
