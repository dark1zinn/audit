/** Reads of the caller's own inbox and settings. */
import type { NotificationSettings } from "@audit/domain/notifications/schema"
import { Effect } from "effect"
import { currentUser } from "../current-user.ts"
import { Mailer } from "./mail.ts"
import { NotificationReads } from "./ports.ts"
import { PushTransport } from "./push.ts"

/** Newest first; `archived` selects the archive instead of the open inbox. */
export const myNotifications = (archived: boolean) =>
  Effect.gen(function* () {
    const reads = yield* NotificationReads
    const userId = yield* currentUser("notification.read")
    return yield* reads.listNotifications(userId, archived)
  })

/** Preferences, quiet hours and push/email availability for the caller. */
export const notificationSettings = () =>
  Effect.gen(function* () {
    const reads = yield* NotificationReads
    const userId = yield* currentUser("notification.settings")
    const push = yield* PushTransport
    const mailer = yield* Mailer
    const prefs = yield* reads.listPrefs(userId)
    const profile = yield* reads.findQuietHours(userId)
    const pushSubscribed = yield* reads.hasPushSubscription(userId)
    const settings: NotificationSettings = {
      prefs,
      quietStart: profile?.quietStart ?? null,
      quietEnd: profile?.quietEnd ?? null,
      timezone: profile?.timezone ?? "UTC",
      pushPublicKey: yield* push.publicKey,
      pushSubscribed,
      emailEnabled: mailer.enabled,
    }
    return settings
  })
