/**
 * Message retention: when the workspace sets `messageRetentionDays`, the daily job removes older
 * messages except pinned ones. A message that still has replies becomes a tombstone so its thread
 * keeps an anchor; any other message is removed with its reactions, saves, pins and references.
 * Each channel touched gets one `message.purged` trail entry carrying the count.
 */
import { CurrentActor } from "@audit/domain/actor"
import { Forbidden } from "@audit/domain/errors"
import type { EntityId } from "@audit/domain/ids"
import { defineJob } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { softDeleteEntity, touchEntity } from "../entities.ts"
import { record } from "../trail.ts"
import { NotificationStore } from "../notifications/ports.ts"
import { ChatReads, MessageStore } from "./ports.ts"

const DAY_MS = 24 * 60 * 60 * 1000

export const purgeMessages = Command.make("chat.retention", {
  input: Schema.Struct({}),
  output: Schema.Struct({ purged: Schema.Int }),
  authorize: () =>
    Effect.gen(function* () {
      const actor = yield* CurrentActor
      if (actor._tag !== "system") {
        return yield* new Forbidden({
          action: "chat.retention",
          message: "Only background jobs can do this",
        })
      }
    }),
  run: () =>
    Effect.gen(function* () {
      const messageStore = yield* MessageStore
      const notificationStore = yield* NotificationStore
      const reads = yield* ChatReads
      const days = yield* messageStore.findMessageRetentionDays()
      if (days === null) return { purged: 0 }

      const cutoff = new Date(Date.now() - days * DAY_MS)
      const old = yield* messageStore.listMessagesCreatedBefore(cutoff)
      if (old.length === 0) return { purged: 0 }

      const pinned = new Set(yield* reads.listPinnedAmong(old.map((m) => m.id)))
      // Replies first, so a root is only removed once its own replies are gone.
      const candidates = old
        .filter((m) => !pinned.has(m.id))
        .toSorted((a, b) => Number(b.threadRootId !== null) - Number(a.threadRootId !== null))

      const now = new Date()
      const perChannel = new Map<string, number>()
      for (const message of candidates) {
        const id = message.id as EntityId
        if (yield* messageStore.hasReplies(message.id)) {
          yield* messageStore.tombstoneMessage(message.id, now)
          yield* messageStore.deleteReactions(message.id)
          yield* messageStore.deleteSaves(message.id)
          yield* messageStore.deleteReferencesFrom(message.id)
          yield* touchEntity(id, { searchText: "" })
        } else {
          yield* messageStore.deleteReferencesOf(message.id)
          if (message.threadRootId !== null) {
            yield* messageStore.removeReply(message.threadRootId)
          }
          yield* messageStore.deleteMessage(message.id)
          yield* softDeleteEntity(id)
        }
        perChannel.set(message.channelId, (perChannel.get(message.channelId) ?? 0) + 1)
      }
      // Purged text must not stay quoted in notifications.
      yield* notificationStore.clearPreviews(candidates.map((message) => message.id as EntityId))

      for (const [channelId, count] of perChannel) {
        yield* record({
          action: "message.purged",
          entityId: channelId as EntityId,
          entityType: "channel",
          details: { count, retentionDays: days },
        })
      }
      return { purged: candidates.length }
    }),
})

export const purgeMessagesJob = defineJob("chat.retention", Schema.Struct({}))
