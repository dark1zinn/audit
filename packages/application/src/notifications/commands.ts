/**
 * Inbox state and notification settings. Every command acts on the caller's own notifications or
 * settings; another user's notification id resolves to NotFound.
 */
import { Conflict, NotFound, ValidationError } from "@audit/domain/errors"
import type { EntityId, UserId } from "@audit/domain/ids"
import { NotificationId } from "@audit/domain/ids"
import {
  isPushEndpoint,
  NotificationKind,
  PushSubscriptionInput,
  RemovePushSubscriptionInput,
  UpdateNotificationPrefInput,
  UpdateQuietHoursInput,
} from "@audit/domain/notifications/schema"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { currentUser } from "../current-user.ts"
import { emit } from "../trail.ts"
import { NotificationStore, type NotificationStatePatch } from "./ports.ts"
import { MAX_PUSH_SUBSCRIPTIONS, PushTransport } from "./push.ts"

/** The caller's notification, or NotFound (never reveals another user's row). */
const ownNotification = (notificationId: NotificationId) =>
  Effect.gen(function* () {
    const store = yield* NotificationStore
    const userId = yield* currentUser("notification.update")
    const row = yield* store.findNotification(notificationId)
    if (!row || row.userId !== userId)
      return yield* new NotFound({ entity: "notification", id: notificationId })
    return { userId: userId as UserId, entityId: row.entityId }
  })

/** Project of the entity a notification points at. */
const projectOf = (entityId: EntityId) =>
  Effect.gen(function* () {
    const store = yield* NotificationStore
    return yield* store.findEntityProject(entityId)
  })

/** Changes one notification's state and emits the matching event to the recipient. */
const changeState = (
  notificationId: NotificationId,
  kind: "read" | "updated" | "archived",
  patch: NotificationStatePatch,
) =>
  Effect.gen(function* () {
    const store = yield* NotificationStore
    const owner = yield* ownNotification(notificationId)
    yield* store.updateNotification(notificationId, patch)
    yield* emit({
      _tag: "NotificationChanged",
      kind,
      entityId: owner.entityId,
      projectId: yield* projectOf(owner.entityId),
      actorId: owner.userId,
      version: 0,
      userId: owner.userId,
      notificationId,
    })
  })

const NotificationIdInput = Schema.Struct({ notificationId: NotificationId })

export const markNotificationRead = Command.make("notification.read", {
  input: NotificationIdInput,
  output: Schema.Void,
  authorize: (input) => ownNotification(input.notificationId).pipe(Effect.asVoid),
  run: (input) => changeState(input.notificationId, "read", { readAt: new Date() }),
})

export const markNotificationUnread = Command.make("notification.unread", {
  input: NotificationIdInput,
  output: Schema.Void,
  authorize: (input) => ownNotification(input.notificationId).pipe(Effect.asVoid),
  run: (input) => changeState(input.notificationId, "updated", { readAt: null }),
})

export const archiveNotification = Command.make("notification.archive", {
  input: NotificationIdInput,
  output: Schema.Void,
  authorize: (input) => ownNotification(input.notificationId).pipe(Effect.asVoid),
  run: (input) => changeState(input.notificationId, "archived", { archivedAt: new Date() }),
})

export const unarchiveNotification = Command.make("notification.unarchive", {
  input: NotificationIdInput,
  output: Schema.Void,
  authorize: (input) => ownNotification(input.notificationId).pipe(Effect.asVoid),
  run: (input) => changeState(input.notificationId, "updated", { archivedAt: null }),
})

/** Marks every unread, unarchived notification of the caller as read. */
export const markAllNotificationsRead = Command.make("notification.read_all", {
  input: Schema.Struct({}),
  output: Schema.Void,
  authorize: () => currentUser("notification.read").pipe(Effect.asVoid),
  run: () =>
    Effect.gen(function* () {
      const store = yield* NotificationStore
      const userId = yield* currentUser("notification.read")
      const rows = yield* store.listUnread(userId)
      const readAt = new Date()
      for (const row of rows) {
        yield* store.updateNotification(row.id, { readAt })
        yield* emit({
          _tag: "NotificationChanged",
          kind: "read",
          entityId: row.entityId,
          projectId: yield* projectOf(row.entityId),
          actorId: userId,
          version: 0,
          userId,
          notificationId: row.id,
        })
      }
    }),
})

export const updateNotificationPref = Command.make("notification.pref", {
  input: UpdateNotificationPrefInput,
  output: Schema.Void,
  authorize: () => currentUser("notification.pref").pipe(Effect.asVoid),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* NotificationStore
      const userId = yield* currentUser("notification.pref")
      if (!Schema.is(NotificationKind)(input.kind))
        return yield* new ValidationError({ field: "kind", message: "unknown notification kind" })
      yield* store.upsertPref(userId, input.kind, input.channel, input.enabled)
    }),
})

export const updateQuietHours = Command.make("notification.quiet_hours", {
  input: UpdateQuietHoursInput,
  output: Schema.Void,
  authorize: () => currentUser("notification.quiet_hours").pipe(Effect.asVoid),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* NotificationStore
      const userId = yield* currentUser("notification.quiet_hours")
      if ((input.quietStart === null) !== (input.quietEnd === null))
        return yield* new ValidationError({
          field: "quietStart",
          message: "quiet hours need both start and end, or neither",
        })
      yield* store.updateQuietHours(userId, {
        quietStart: input.quietStart,
        quietEnd: input.quietEnd,
      })
    }),
})

export const subscribePush = Command.make("notification.push_subscribe", {
  input: PushSubscriptionInput,
  output: Schema.Void,
  authorize: () => currentUser("notification.push_subscribe").pipe(Effect.asVoid),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* NotificationStore
      const push = yield* PushTransport
      const userId = yield* currentUser("notification.push_subscribe")
      if (!isPushEndpoint(input.endpoint))
        return yield* new ValidationError({
          field: "endpoint",
          message: "Push endpoints must be https URLs without credentials",
        })
      if (!(yield* push.allowsEndpoint(input.endpoint)))
        return yield* new ValidationError({
          field: "endpoint",
          message: "Push endpoints must resolve only to public addresses",
        })
      const claimed = yield* store.claimPushSubscription({
        userId,
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        createdAt: new Date(),
      })
      if (!claimed)
        return yield* new Conflict({
          message: "This push endpoint is already registered to another account",
        })
      yield* store.prunePushSubscriptions(userId, MAX_PUSH_SUBSCRIPTIONS)
    }),
})

export const unsubscribePush = Command.make("notification.push_unsubscribe", {
  input: RemovePushSubscriptionInput,
  output: Schema.Void,
  authorize: () => currentUser("notification.push_unsubscribe").pipe(Effect.asVoid),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* NotificationStore
      const userId = yield* currentUser("notification.push_unsubscribe")
      yield* store.deletePushEndpoint(userId, input.endpoint)
    }),
})
