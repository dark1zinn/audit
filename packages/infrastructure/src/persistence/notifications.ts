/**
 * Postgres adapters for notifications: inbox rows, watchers, channel preferences, quiet hours,
 * push subscriptions, and the locale and account facts delivery needs.
 */
import {
  NotificationReads,
  NotificationStore,
  type NotificationRecord,
} from "@audit/application/notifications/ports"
import {
  entities,
  notificationPrefs,
  notifications,
  pushSubscriptions,
  user as userTable,
  userProfiles,
  watchers,
  workspace,
} from "@audit/db/schema"
import type { EntityId, NotificationId, ProjectId, UserId } from "@audit/domain/ids"
import type { Notification } from "@audit/domain/notifications/schema"
import { and, desc, eq, gte, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"
import { visibleTo } from "./access.ts"

/** Ids per `clearPreviews` statement, well under Postgres's bind-parameter limit. */
const PREVIEW_CHUNK = 1000

export const NotificationStoreLive = Layer.effect(
  NotificationStore,
  Effect.gen(function* () {
    const db = yield* Db
    return NotificationStore.of({
      findPref: (userId, kind, channel) =>
        db
          .select({ enabled: notificationPrefs.enabled })
          .from(notificationPrefs)
          .where(
            and(
              eq(notificationPrefs.userId, userId),
              eq(notificationPrefs.kind, kind),
              eq(notificationPrefs.channel, channel),
            ),
          )
          .limit(1)
          .pipe(
            Effect.map((rows) => rows[0]?.enabled),
            Effect.orDie,
          ),
      findQuietHours: (userId) =>
        db
          .select({
            timezone: userProfiles.timezone,
            quietStart: userProfiles.quietStart,
            quietEnd: userProfiles.quietEnd,
          })
          .from(userProfiles)
          .where(eq(userProfiles.userId, userId))
          .limit(1)
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      findOpenNotification: (userId, groupKey, since) =>
        db
          .select({ id: notifications.id, payload: notifications.payload })
          .from(notifications)
          .where(
            and(
              eq(notifications.userId, userId),
              eq(notifications.groupKey, groupKey),
              isNull(notifications.archivedAt),
              gte(notifications.createdAt, since),
            ),
          )
          .orderBy(desc(notifications.createdAt))
          .limit(1)
          .pipe(
            Effect.map((rows) => {
              const row = rows[0]
              return row === undefined
                ? undefined
                : { id: row.id as NotificationId, payload: row.payload }
            }),
            Effect.orDie,
          ),
      refoldNotification: (id, fold) =>
        db
          .update(notifications)
          .set({
            payload: fold.payload,
            actorId: fold.actorId,
            readAt: null,
            createdAt: fold.createdAt,
          })
          .where(eq(notifications.id, id))
          .pipe(Effect.asVoid, Effect.orDie),
      insertNotification: (notification) =>
        db
          .insert(notifications)
          .values({
            userId: notification.userId,
            kind: notification.kind,
            entityId: notification.entityId,
            actorId: notification.actorId,
            payload: notification.payload,
            groupKey: notification.groupKey,
          })
          .returning({ id: notifications.id })
          .pipe(
            Effect.map((rows) => rows[0]?.id as NotificationId | undefined),
            Effect.orDie,
          ),
      findNotification: (id) =>
        db
          .select()
          .from(notifications)
          .where(eq(notifications.id, id))
          .pipe(
            Effect.map((rows) => {
              const row = rows[0]
              if (row === undefined) return undefined
              const record: NotificationRecord = {
                id: row.id as NotificationId,
                userId: row.userId as UserId,
                kind: row.kind,
                entityId: row.entityId as EntityId,
                actorId: row.actorId as UserId | null,
                payload: row.payload,
                archivedAt: row.archivedAt,
              }
              return record
            }),
            Effect.orDie,
          ),
      updateNotification: (id, patch) =>
        db
          .update(notifications)
          .set(patch)
          .where(eq(notifications.id, id))
          .pipe(Effect.asVoid, Effect.orDie),
      clearPreviews: (messageIds) =>
        Effect.forEach(
          Array.from({ length: Math.ceil(messageIds.length / PREVIEW_CHUNK) }, (_, index) =>
            messageIds.slice(index * PREVIEW_CHUNK, (index + 1) * PREVIEW_CHUNK),
          ),
          (ids) =>
            db
              .update(notifications)
              .set({ payload: sql`${notifications.payload} - 'preview'` })
              .where(
                and(
                  isNotNull(sql`${notifications.payload}->>'preview'`),
                  or(
                    inArray(notifications.entityId, ids),
                    inArray(sql`${notifications.payload}->>'messageId'`, ids),
                  ),
                ),
              ),
          { discard: true },
        ).pipe(Effect.orDie),
      listUnread: (userId) =>
        db
          .select({ id: notifications.id, entityId: notifications.entityId })
          .from(notifications)
          .where(
            and(
              eq(notifications.userId, userId),
              isNull(notifications.readAt),
              isNull(notifications.archivedAt),
            ),
          )
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                id: row.id as NotificationId,
                entityId: row.entityId as EntityId,
              })),
            ),
            Effect.orDie,
          ),
      findEntityProject: (entityId) =>
        db
          .select({ projectId: entities.projectId })
          .from(entities)
          .where(eq(entities.id, entityId))
          .pipe(
            Effect.map((rows) => (rows[0]?.projectId ?? null) as ProjectId | null),
            Effect.orDie,
          ),
      insertWatcher: (entityId, userId) =>
        db
          .insert(watchers)
          .values({ entityId, userId })
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),
      listWatchers: (entityId) =>
        db
          .select({ userId: watchers.userId })
          .from(watchers)
          .where(eq(watchers.entityId, entityId))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.userId as UserId)),
            Effect.orDie,
          ),
      upsertPref: (userId, kind, channel, enabled) =>
        db
          .insert(notificationPrefs)
          .values({ userId, kind, channel, enabled })
          .onConflictDoUpdate({
            target: [notificationPrefs.userId, notificationPrefs.kind, notificationPrefs.channel],
            set: { enabled },
          })
          .pipe(Effect.asVoid, Effect.orDie),
      updateQuietHours: (userId, quiet) =>
        db
          .update(userProfiles)
          .set({ quietStart: quiet.quietStart, quietEnd: quiet.quietEnd })
          .where(eq(userProfiles.userId, userId))
          .pipe(Effect.asVoid, Effect.orDie),
      listPushSubscriptions: (userId) =>
        db
          .select({
            id: pushSubscriptions.id,
            endpoint: pushSubscriptions.endpoint,
            p256dh: pushSubscriptions.p256dh,
            auth: pushSubscriptions.auth,
          })
          .from(pushSubscriptions)
          .where(eq(pushSubscriptions.userId, userId))
          .pipe(Effect.orDie),
      // Only the owner's row is updated: an endpoint another account holds yields no row back.
      claimPushSubscription: (subscription) =>
        db
          .insert(pushSubscriptions)
          .values({
            userId: subscription.userId,
            endpoint: subscription.endpoint,
            p256dh: subscription.p256dh,
            auth: subscription.auth,
            createdAt: subscription.createdAt,
          })
          .onConflictDoUpdate({
            target: pushSubscriptions.endpoint,
            set: { p256dh: subscription.p256dh, auth: subscription.auth },
            setWhere: eq(pushSubscriptions.userId, subscription.userId),
          })
          .returning({ id: pushSubscriptions.id })
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),
      deletePushSubscription: (id) =>
        db
          .delete(pushSubscriptions)
          .where(eq(pushSubscriptions.id, id))
          .pipe(Effect.asVoid, Effect.orDie),
      deletePushEndpoint: (userId, endpoint) =>
        db
          .delete(pushSubscriptions)
          .where(
            and(eq(pushSubscriptions.endpoint, endpoint), eq(pushSubscriptions.userId, userId)),
          )
          .pipe(Effect.asVoid, Effect.orDie),
      prunePushSubscriptions: (userId, keep) =>
        db
          .delete(pushSubscriptions)
          .where(
            and(
              eq(pushSubscriptions.userId, userId),
              notInArray(
                pushSubscriptions.id,
                db
                  .select({ id: pushSubscriptions.id })
                  .from(pushSubscriptions)
                  .where(eq(pushSubscriptions.userId, userId))
                  .orderBy(desc(pushSubscriptions.createdAt), desc(pushSubscriptions.id))
                  .limit(keep),
              ),
            ),
          )
          .pipe(Effect.asVoid, Effect.orDie),
      findAccount: (userId) =>
        db
          .select({ name: userTable.name, email: userTable.email })
          .from(userTable)
          .where(eq(userTable.id, userId))
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      findProfileLocale: (userId) =>
        db
          .select({ locale: userProfiles.locale })
          .from(userProfiles)
          .where(eq(userProfiles.userId, userId))
          .pipe(
            Effect.map((rows) => rows[0]?.locale),
            Effect.orDie,
          ),
      findWorkspaceSettings: () =>
        db
          .select({ settings: workspace.settings })
          .from(workspace)
          .where(eq(workspace.id, 1))
          .pipe(
            Effect.map((rows): unknown => rows[0]?.settings),
            Effect.orDie,
          ),
      findWorkspaceName: () =>
        db
          .select({ name: workspace.name })
          .from(workspace)
          .where(eq(workspace.id, 1))
          .pipe(
            Effect.map((rows) => rows[0]?.name),
            Effect.orDie,
          ),
    })
  }),
)

export const NotificationReadsLive = Layer.effect(
  NotificationReads,
  Effect.gen(function* () {
    const db = yield* Db
    return NotificationReads.of({
      listNotifications: (viewer, archived) =>
        db
          .select()
          .from(notifications)
          .where(
            and(
              eq(notifications.userId, viewer),
              archived ? isNotNull(notifications.archivedAt) : isNull(notifications.archivedAt),
              visibleTo(viewer, sql`${notifications.entityId}`),
            ),
          )
          .orderBy(desc(notifications.createdAt))
          .limit(100)
          .pipe(
            Effect.map((rows) =>
              rows.map((row): Notification => ({
                id: row.id as NotificationId,
                kind: row.kind,
                entityId: row.entityId as EntityId,
                actorId: row.actorId as UserId | null,
                payload: row.payload,
                groupKey: row.groupKey,
                readAt: row.readAt,
                archivedAt: row.archivedAt,
                createdAt: row.createdAt,
              })),
            ),
            Effect.orDie,
          ),
      listPrefs: (userId) =>
        db
          .select({
            kind: notificationPrefs.kind,
            channel: notificationPrefs.channel,
            enabled: notificationPrefs.enabled,
          })
          .from(notificationPrefs)
          .where(eq(notificationPrefs.userId, userId))
          .pipe(Effect.orDie),
      findQuietHours: (userId) =>
        db
          .select({
            quietStart: userProfiles.quietStart,
            quietEnd: userProfiles.quietEnd,
            timezone: userProfiles.timezone,
          })
          .from(userProfiles)
          .where(eq(userProfiles.userId, userId))
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      hasPushSubscription: (userId) =>
        db
          .select({ id: pushSubscriptions.id })
          .from(pushSubscriptions)
          .where(eq(pushSubscriptions.userId, userId))
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),
    })
  }),
)
