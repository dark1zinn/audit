/**
 * Message retention: when the workspace sets `messageRetentionDays`, the daily job removes older
 * messages except pinned ones. A message that still has replies becomes a tombstone so its thread
 * keeps an anchor; any other message is removed with its reactions, saves, pins and references.
 * A tombstone is handled once: it is only picked up again when its replies are gone.
 *
 * The work runs in batches of at most `RETENTION_BATCH` messages, one transaction each, so a large
 * backlog never becomes one huge transaction. Each batch records one `message.purged` trail entry
 * per channel it touched, carrying the count, and emits `MessageChanged { kind: "purged" }` per
 * message so realtime clients and the AI index drop the text.
 */
import { CurrentActor } from "@audit/domain/actor"
import { Forbidden } from "@audit/domain/errors"
import type { EntityId } from "@audit/domain/ids"
import { defineJob } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { softDeleteEntity, touchEntity } from "../entities.ts"
import { emit, record } from "../trail.ts"
import { NotificationStore } from "../notifications/ports.ts"
import { MessageStore } from "./ports.ts"

const DAY_MS = 24 * 60 * 60 * 1000

/** Messages handled per transaction. */
export const RETENTION_BATCH = 500

/** One batch. `more` is true when the batch was full, so another one may have work. */
export const purgeMessages = Command.make("chat.retention", {
  input: Schema.Struct({
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))),
  }),
  output: Schema.Struct({ purged: Schema.Int, more: Schema.Boolean }),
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
  run: (input) =>
    Effect.gen(function* () {
      const messageStore = yield* MessageStore
      const notificationStore = yield* NotificationStore
      const days = yield* messageStore.findMessageRetentionDays()
      if (days === null) return { purged: 0, more: false }

      const limit = input.limit ?? RETENTION_BATCH
      const cutoff = new Date(Date.now() - days * DAY_MS)
      // Pinned messages and tombstones that keep their replies are left out; replies come first,
      // so a root is only removed once its own replies are gone.
      const candidates = yield* messageStore.listRetentionCandidates(cutoff, limit)
      if (candidates.length === 0) return { purged: 0, more: false }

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
        // A reply is indexed inside its thread root, so the root is what must be re-read.
        yield* emit({
          _tag: "MessageChanged",
          entityId: (message.threadRootId ?? message.id) as EntityId,
          projectId: message.projectId,
          actorId: null,
          version: null,
          channelId: message.channelId,
          messageId: message.id,
          kind: "purged",
        })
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
      return { purged: candidates.length, more: candidates.length === limit }
    }),
})

/** Runs batches until retention has nothing left to do; returns how many messages it handled. */
export const purgeExpiredMessages = (limit: number = RETENTION_BATCH) =>
  Effect.gen(function* () {
    let total = 0
    for (;;) {
      const batch = yield* purgeMessages.execute({ limit })
      total += batch.purged
      if (!batch.more) return total
    }
  })

export const purgeMessagesJob = defineJob("chat.retention", Schema.Struct({}))
