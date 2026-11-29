import type { UserId } from "@audit/domain/ids"
import { translate } from "@audit/i18n/server"
import { defineJob } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import { recipientLocale, workspaceLocale } from "./locale.ts"
import { Mailer } from "./mail.ts"
import { NotificationStore } from "./ports.ts"

/** Password reset mail, in the account's locale (profile, then workspace default, then English). */
export const sendResetPasswordEmail = (input: {
  readonly userId: string
  readonly email: string
  readonly url: string
}) =>
  Effect.gen(function* () {
    const mailer = yield* Mailer
    if (!mailer.enabled) return
    const locale = yield* recipientLocale(input.userId as UserId)
    yield* mailer
      .send({
        to: input.email,
        subject: translate(locale, { id: "email.reset_subject" }),
        text: translate(locale, { id: "email.reset_body" }, { url: input.url }),
      })
      .pipe(Effect.orDie)
  })

/** Invitation mail, in the workspace's default locale: the invitee has no account yet. */
export const sendInviteEmail = (input: { readonly email: string; readonly url: string }) =>
  Effect.gen(function* () {
    const mailer = yield* Mailer
    if (!mailer.enabled) return
    const store = yield* NotificationStore
    const workspaceName = yield* store.findWorkspaceName()
    const locale = yield* workspaceLocale
    yield* mailer
      .send({
        to: input.email,
        subject: translate(
          locale,
          { id: "email.invite_subject" },
          { workspace: workspaceName ?? "" },
        ),
        text: translate(locale, { id: "email.invite_body" }, { url: input.url }),
      })
      .pipe(Effect.orDie)
  })

/**
 * Invitation mail, queued by the invite command so the caller's response never depends on the
 * mail server. The worker sends it in the workspace's default locale.
 */
export const inviteMailJob = defineJob(
  "invite.mail",
  Schema.Struct({ email: Schema.String, url: Schema.String }),
)
