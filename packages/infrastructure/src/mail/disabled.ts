import { MailError, Mailer } from "@audit/application/notifications/mail"
import { Effect, Layer } from "effect"

/** No SMTP configured: email channels are unavailable. */
export const disabledMailer = Layer.succeed(Mailer, {
  enabled: false,
  send: () => Effect.fail(new MailError({ message: "email is not configured" })),
})
