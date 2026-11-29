/**
 * AI conversation retention: conversations untouched for longer than the window are deleted, with
 * their messages (the foreign key cascades). The purge runs as a nightly job and records a trail
 * entry with how many conversations it removed.
 */
import { defineJob } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { AiConversationStore } from "./ports.ts"
import { readAiSettings } from "./settings.ts"
import { record } from "../trail.ts"

export const aiRetentionJob = defineJob("ai.retention", Schema.Struct({}))

export const purgeAiConversations = Command.make("ai.retention.purge", {
  input: Schema.Struct({}),
  output: Schema.Struct({ deleted: Schema.Number }),
  authorize: () => Effect.void,
  run: () =>
    Effect.gen(function* () {
      const settings = yield* readAiSettings
      const store = yield* AiConversationStore
      const removed = yield* store.deleteConversationsIdleFor(settings.conversationRetentionDays)
      if (removed > 0)
        yield* record({ action: "ai.conversations_purged", details: { count: removed } })
      return { deleted: removed }
    }),
})
