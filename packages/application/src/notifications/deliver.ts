/**
 * Out-of-app delivery for one notification and one channel. Runs as the system actor and re-checks
 * permission and preferences at send time, so a revoked role or a turned-off channel never leaks
 * or sends late content.
 */
import { CurrentActor } from "@audit/domain/actor"
import type { NotificationId } from "@audit/domain/ids"
import { translate } from "@audit/i18n/server"
import { Effect } from "effect"
import { Authz } from "../authz.ts"
import { channelEnabled, type NotificationChannel } from "./notify.ts"
import { Mailer } from "./mail.ts"
import { NotificationStore } from "./ports.ts"
import { PUSH_CONCURRENCY, PushTransport } from "./push.ts"
import { recipientLocale } from "./locale.ts"

/** Notification kinds with their own catalog message; anything else uses the generic text. */
const KNOWN_KINDS: Record<string, true> = {
  mention: true,
  task_assigned: true,
  task_unassigned: true,
  task_changed: true,
  comment_added: true,
  task_due_soon: true,
  task_overdue: true,
  doc_review_due: true,
  direct_message: true,
  thread_reply: true,
  invite_accepted: true,
}

interface Rendered {
  readonly title: string
  readonly body: string
}

/** Title and body of a notification in the recipient's locale. */
const render = (
  kind: string,
  payload: Record<string, unknown>,
  actor: string,
  locale: string | null,
): Rendered => {
  const item = [payload.taskKey, payload.title]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ")
  const id = KNOWN_KINDS[kind] === true ? `notify.${kind}` : "notify.fallback"
  return {
    title: translate(locale, { id: "notify.fallback" }),
    body: translate(locale, { id }, { actor, title: item || "" }),
  }
}

/** Sends one notification on one out-of-app channel. */
export const deliverNotification = (input: {
  readonly notificationId: string
  readonly channel: NotificationChannel
}) =>
  Effect.gen(function* () {
    const store = yield* NotificationStore
    const authz = yield* Authz
    const push = yield* PushTransport
    const mailer = yield* Mailer
    if (input.channel === "email" && !mailer.enabled) return
    const row = yield* store.findNotification(input.notificationId as NotificationId)
    if (!row || row.archivedAt !== null) return
    const userId = row.userId
    const entityId = row.entityId
    // As the recipient: they must still be an active member, and the entity live and readable.
    const role = yield* authz.workspaceRole(userId)
    if (role === null) return
    const visible = yield* authz
      .can("entity.read", entityId)
      .pipe(Effect.provideService(CurrentActor, { _tag: "user", userId, role }))
    if (!visible) return
    const enabled = yield* channelEnabled(userId, row.kind, input.channel)
    if (!enabled) return
    const locale = yield* recipientLocale(userId)
    const account = yield* store.findAccount(userId)
    const actor = row.actorId ? ((yield* store.findAccount(row.actorId))?.name ?? "") : ""
    const message = render(row.kind, row.payload, actor, locale)
    if (input.channel === "push") {
      const subscriptions = yield* store.listPushSubscriptions(userId)
      const payload = JSON.stringify({ title: message.title, body: message.body, url: "/inbox" })
      yield* Effect.forEach(
        subscriptions,
        (subscription) =>
          push
            .send(subscription, payload)
            .pipe(
              Effect.flatMap((outcome) =>
                outcome === "gone" ? store.deletePushSubscription(subscription.id) : Effect.void,
              ),
            ),
        { concurrency: PUSH_CONCURRENCY, discard: true },
      )
      return
    }
    if (!account) return
    const footer = translate(locale, { id: "email.footer" })
    yield* mailer
      .send({ to: account.email, subject: message.title, text: `${message.body}\n\n${footer}` })
      .pipe(Effect.orDie)
  })
