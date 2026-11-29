/**
 * Persistence ports for notifications: the inbox rows, watchers, per-person channel preferences,
 * quiet hours, push subscriptions, and the locale and account facts delivery needs.
 */
import type { EntityId, NotificationId, ProjectId, UserId } from "@audit/domain/ids"
import type {
  Notification,
  NotificationChannel,
  NotificationKind,
  NotificationPref,
} from "@audit/domain/notifications/schema"
import { Context, type Effect } from "effect"

export interface QuietHours {
  readonly timezone: string
  readonly quietStart: string | null
  readonly quietEnd: string | null
}

/** An open notification a new change can fold into. */
export interface OpenNotification {
  readonly id: NotificationId
  readonly payload: Record<string, unknown>
}

export interface NewNotification {
  readonly userId: UserId
  readonly kind: NotificationKind
  readonly entityId: EntityId
  readonly actorId: UserId | null
  readonly payload: Record<string, unknown>
  readonly groupKey: string
}

export interface NotificationRecord {
  readonly id: NotificationId
  readonly userId: UserId
  readonly kind: NotificationKind
  readonly entityId: EntityId
  readonly actorId: UserId | null
  readonly payload: Record<string, unknown>
  readonly archivedAt: Date | null
}

/** Inbox state a command changes; absent fields stay as they are. */
export interface NotificationStatePatch {
  readonly readAt?: Date | null
  readonly archivedAt?: Date | null
}

export interface StoredPushSubscription {
  readonly id: string
  readonly endpoint: string
  readonly p256dh: string
  readonly auth: string
}

export interface NewPushSubscription {
  readonly userId: UserId
  readonly endpoint: string
  readonly p256dh: string
  readonly auth: string
  readonly createdAt: Date
}

export interface NotificationStoreShape {
  /** The stored switch for `kind` on `channel`, or `undefined` when the person never set one. */
  readonly findPref: (
    userId: UserId,
    kind: NotificationKind,
    channel: NotificationChannel,
  ) => Effect.Effect<boolean | undefined>
  /** Quiet hours from the person's profile, or `undefined` without a profile. */
  readonly findQuietHours: (userId: UserId) => Effect.Effect<QuietHours | undefined>
  /** The newest unarchived notification of `groupKey` created at or after `since`. */
  readonly findOpenNotification: (
    userId: UserId,
    groupKey: string,
    since: Date,
  ) => Effect.Effect<OpenNotification | undefined>
  /** Folds a change into an open notification: new payload and actor, unread, bumped to `createdAt`. */
  readonly refoldNotification: (
    id: NotificationId,
    fold: {
      readonly payload: Record<string, unknown>
      readonly actorId: UserId | null
      readonly createdAt: Date
    },
  ) => Effect.Effect<void>
  /** Inserts a notification and returns its id (`undefined` when no row came back). */
  readonly insertNotification: (
    notification: NewNotification,
  ) => Effect.Effect<NotificationId | undefined>
  readonly findNotification: (id: NotificationId) => Effect.Effect<NotificationRecord | undefined>
  readonly updateNotification: (
    id: NotificationId,
    patch: NotificationStatePatch,
  ) => Effect.Effect<void>
  /**
   * Drops the `preview` text from every notification about one of `messageIds`: notifications on
   * that entity, and grouped notifications whose `payload.messageId` names it.
   */
  readonly clearPreviews: (messageIds: ReadonlyArray<EntityId>) => Effect.Effect<void>
  /** The person's unread, unarchived notifications. */
  readonly listUnread: (
    userId: UserId,
  ) => Effect.Effect<ReadonlyArray<{ readonly id: NotificationId; readonly entityId: EntityId }>>
  /** Project of an entity, or `null` when it has none or does not exist. */
  readonly findEntityProject: (entityId: EntityId) => Effect.Effect<ProjectId | null>
  /** Adds a watcher. Idempotent. */
  readonly insertWatcher: (entityId: EntityId, userId: UserId) => Effect.Effect<void>
  readonly listWatchers: (entityId: EntityId) => Effect.Effect<ReadonlyArray<UserId>>
  /** Creates or overwrites the switch for `kind` on `channel`. */
  readonly upsertPref: (
    userId: UserId,
    kind: NotificationKind,
    channel: NotificationChannel,
    enabled: boolean,
  ) => Effect.Effect<void>
  readonly updateQuietHours: (
    userId: UserId,
    quiet: { readonly quietStart: string | null; readonly quietEnd: string | null },
  ) => Effect.Effect<void>
  readonly listPushSubscriptions: (
    userId: UserId,
  ) => Effect.Effect<ReadonlyArray<StoredPushSubscription>>
  /**
   * Registers an endpoint for its owner, or refreshes its keys when the owner already holds it.
   * Returns `false` when another account holds the endpoint (nothing changes then).
   */
  readonly claimPushSubscription: (subscription: NewPushSubscription) => Effect.Effect<boolean>
  readonly deletePushSubscription: (id: string) => Effect.Effect<void>
  /** Removes the person's subscription for `endpoint`, if any. */
  readonly deletePushEndpoint: (userId: UserId, endpoint: string) => Effect.Effect<void>
  /** Removes the person's subscriptions beyond the `keep` most recently created. */
  readonly prunePushSubscriptions: (userId: UserId, keep: number) => Effect.Effect<void>
  /** The account's name and email, or `undefined`. */
  readonly findAccount: (
    userId: UserId,
  ) => Effect.Effect<{ readonly name: string; readonly email: string } | undefined>
  /** The profile's stored locale (unvalidated), or `undefined` without a profile. */
  readonly findProfileLocale: (userId: UserId) => Effect.Effect<string | null | undefined>
  /** The workspace settings document, or `undefined` without a workspace row. */
  readonly findWorkspaceSettings: () => Effect.Effect<unknown>
  /** The workspace name, or `undefined` without a workspace row. */
  readonly findWorkspaceName: () => Effect.Effect<string | undefined>
}

export class NotificationStore extends Context.Service<NotificationStore, NotificationStoreShape>()(
  "@audit/application/NotificationStore",
) {}

export interface NotificationReadsShape {
  /**
   * The person's newest 100 notifications on entities they can still see; `archived` selects the
   * archive instead of the open inbox.
   */
  readonly listNotifications: (
    viewer: UserId,
    archived: boolean,
  ) => Effect.Effect<ReadonlyArray<Notification>>
  readonly listPrefs: (userId: UserId) => Effect.Effect<ReadonlyArray<NotificationPref>>
  readonly findQuietHours: (userId: UserId) => Effect.Effect<QuietHours | undefined>
  readonly hasPushSubscription: (userId: UserId) => Effect.Effect<boolean>
}

export class NotificationReads extends Context.Service<NotificationReads, NotificationReadsShape>()(
  "@audit/application/NotificationReads",
) {}
