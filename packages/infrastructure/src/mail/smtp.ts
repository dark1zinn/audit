/**
 * Outbound email over SMTP (nodemailer).
 */
import { MailError, type MailMessage, Mailer } from "@audit/application/notifications/mail"
import { Effect, Layer } from "effect"
import nodemailer from "nodemailer"

/** SMTP mailer. `smtpUrl` is a nodemailer URL such as `smtp://user:pass@host:587`. */
export const smtpMailer = (smtpUrl: string, from: string) =>
  Layer.effect(
    Mailer,
    Effect.sync(() => {
      const transport = nodemailer.createTransport(smtpUrl)
      return {
        enabled: true,
        send: (message: MailMessage) =>
          Effect.tryPromise({
            try: () => transport.sendMail({ from, ...message }),
            catch: (cause) => new MailError({ message: String(cause) }),
          }).pipe(Effect.asVoid),
      }
    }),
  )
