/**
 * Notifications and watchers. A notification is only written when the recipient can still see the
 * entity, so a later permission change never leaks through an old reminder. Repeated changes to the
 * same item within a burst window fold into the open notification instead of adding new ones.
 */
import type { EntityId, ProjectId, UserId } from "@audit/domain/ids"
import type { NotificationChannel, NotificationKind } from "@audit/domain/notifications/schema"
import { defineJob, Jobs } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import { emit } from "../trail.ts"
import { NotificationStore } from "./ports.ts"

export type { NotificationChannel, NotificationKind }

/** Changes to the same item (same user and group key) within this window fold into one notification. */
export const BURST_WINDOW_MS = 5 * 60 * 1000

const deliverPayload = Schema.Struct({
  notificationId: Schema.String,
  channel: Schema.Literals(["push", "email"]),
})

/**
 * Out-of-app delivery. Enqueued per notification; deferred to the end of quiet hours. Each channel
 * has its own queue and worker, so a slow push service never holds email back, nor the reverse.
 * Email keeps the original queue name, so jobs enqueued before the split (either channel) drain.
 */
export const deliverJobs = {
  email: defineJob("notification.deliver", deliverPayload),
  push: defineJob("notification.deliver.push", deliverPayload),
} as const

export interface NotifyInput {
  readonly userId: UserId
  readonly kind: NotificationKind
  readonly entityId: EntityId
  readonly projectId: ProjectId | null
  readonly actorId: UserId | null
  readonly payload: Record<string, unknown>
  /** Notifications with the same group key are folded together in the inbox. */
  readonly groupKey: string
}

/** Whether a user receives `kind` on `channel`. No row means the default: on. */
export const channelEnabled = (
  userId: UserId,
  kind: NotificationKind,
  channel: NotificationChannel,
) =>
  Effect.gen(function* () {
    const store = yield* NotificationStore
    return (yield* store.findPref(userId, kind, channel)) ?? true
  })

const minutesOfDay = (hhmm: string): number => {
  const [hours, minutes] = hhmm.split(":").map(Number)
  return hours! * 60 + minutes!
}

const clockFormat = (timeZone: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })

/** Minutes past midnight at `instant` in `timezone`; an unknown zone counts as UTC. */
const localMinutes = (instant: Date, timezone: string): number => {
  let format: Intl.DateTimeFormat
  try {
    format = clockFormat(timezone)
  } catch {
    format = clockFormat("UTC")
  }
  const parts = format.formatToParts(instant)
  const hours = Number(parts.find((part) => part.type === "hour")?.value)
  const minutes = Number(parts.find((part) => part.type === "minute")?.value)
  return hours * 60 + minutes
}

/**
 * The instant quiet hours end when `instant` falls inside them (in the user's timezone), else null.
 * Quiet hours may wrap midnight.
 */
export const quietHoursEnd = (
  instant: Date,
  quiet: {
    readonly timezone: string
    readonly quietStart: string | null
    readonly quietEnd: string | null
  },
): Date | null => {
  if (quiet.quietStart === null || quiet.quietEnd === null) return null
  const start = minutesOfDay(quiet.quietStart)
  const end = minutesOfDay(quiet.quietEnd)
  if (start === end) return null
  const now = localMinutes(instant, quiet.timezone)
  const inQuiet = start < end ? now >= start && now < end : now >= start || now < end
  if (!inQuiet) return null
  const waitMinutes = (end - now + 1440) % 1440
  return new Date(instant.getTime() + waitMinutes * 60 * 1000)
}

const quietHoursOf = (userId: UserId) =>
  Effect.gen(function* () {
    const store = yield* NotificationStore
    const profile = yield* store.findQuietHours(userId)
    return profile ?? { timezone: "UTC", quietStart: null, quietEnd: null }
  })

/** Writes a notification if the recipient can see `entityId`. Returns whether it was written or folded. */
export const notify = (input: NotifyInput) =>
  Effect.gen(function* () {
    const store = yield* NotificationStore
    const authz = yield* Authz
    const jobs = yield* Jobs
    const role = yield* authz.roleOn(input.userId, input.entityId)
    if (role === null) return false
    if (!(yield* channelEnabled(input.userId, input.kind, "in_app"))) return false

    const now = new Date()
    const open = yield* store.findOpenNotification(
      input.userId,
      input.groupKey,
      new Date(now.getTime() - BURST_WINDOW_MS),
    )

    if (open !== undefined) {
      const count = typeof open.payload.count === "number" ? open.payload.count : 1
      yield* store.refoldNotification(open.id, {
        payload: { ...input.payload, count: count + 1 },
        actorId: input.actorId,
        createdAt: now,
      })
      yield* emit({
        _tag: "NotificationChanged",
        kind: "updated",
        entityId: input.entityId,
        projectId: input.projectId,
        actorId: input.actorId,
        version: 0,
        userId: input.userId,
        notificationId: open.id,
      })
      return true
    }

    const id = yield* store.insertNotification({
      userId: input.userId,
      kind: input.kind,
      entityId: input.entityId,
      actorId: input.actorId,
      payload: { ...input.payload, count: 1 },
      groupKey: input.groupKey,
    })
    if (id === undefined) return false
    yield* emit({
      _tag: "NotificationChanged",
      kind: "created",
      entityId: input.entityId,
      projectId: input.projectId,
      actorId: input.actorId,
      version: 0,
      userId: input.userId,
      notificationId: id,
    })

    const quiet = yield* quietHoursOf(input.userId)
    const deferUntil = quietHoursEnd(now, quiet)
    for (const channel of ["push", "email"] as const) {
      if (!(yield* channelEnabled(input.userId, input.kind, channel))) continue
      yield* jobs.enqueue(
        deliverJobs[channel],
        { notificationId: id, channel },
        deferUntil === null ? undefined : { startAfter: deferUntil },
      )
    }
    return true
  })

/** Follows an entity's changes. Idempotent. */
export const watch = (entityId: EntityId, userId: UserId) =>
  Effect.gen(function* () {
    const store = yield* NotificationStore
    yield* store.insertWatcher(entityId, userId)
  })

/** Notifies everyone watching an entity except the actor, with the same payload. */
export const notifyWatchers = (input: Omit<NotifyInput, "userId">) =>
  Effect.gen(function* () {
    const store = yield* NotificationStore
    const userIds = yield* store.listWatchers(input.entityId)
    for (const userId of userIds) {
      if (userId === input.actorId) continue
      yield* notify({ ...input, userId })
    }
  })

const collectText = (node: unknown, parts: string[]): void => {
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, parts)
    return
  }
  if (typeof node !== "object" || node === null) return
  const record = node as Record<string, unknown>
  if (typeof record.text === "string") parts.push(record.text)
  for (const value of Object.values(record)) collectText(value, parts)
}

/** Plain text of a Tiptap document, used for search and previews. */
export const plainText = (body: unknown): string => {
  const parts: string[] = []
  collectText(body, parts)
  return parts.join(" ").replace(/\s+/g, " ").trim()
}
