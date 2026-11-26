import { type MailMessage, Mailer } from "@audit/application/notifications/mail"
import { Effect, Layer } from "effect"

/** Captures messages in memory; used by tests. */
export const recordingMailer = (sent: MailMessage[]) =>
  Layer.succeed(Mailer, {
    enabled: true,
    send: (message: MailMessage) =>
      Effect.sync(() => {
        sent.push(message)
      }),
  })
