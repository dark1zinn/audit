/**
 * Outbound email. Without a mail transport the mailer is disabled and email channels stay off;
 * callers check `enabled` instead of failing.
 */
import { Context, type Effect } from "effect"

export interface MailMessage {
  readonly to: string
  readonly subject: string
  readonly text: string
}

export class MailError extends Error {
  readonly _tag = "MailError"
  constructor(readonly props: { readonly message: string }) {
    super(props.message)
  }
}

export interface MailerShape {
  readonly enabled: boolean
  readonly send: (message: MailMessage) => Effect.Effect<void, MailError>
}

export class Mailer extends Context.Service<Mailer, MailerShape>()("@audit/application/Mailer") {}
