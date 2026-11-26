/**
 * Infrastructure layers shared by every entry point: the server, the CLI and the search benchmark.
 */
import { PasswordBreaches } from "@audit/application/admin/passwords"
import { liveAiModels } from "@audit/application/ai/models"
import { Authz } from "@audit/application/authz"
import { inProcessEventBusLayer } from "@audit/infrastructure/events/in-process-event-bus"
import { PushTransport } from "@audit/application/notifications/push"
import { vapidConfig } from "@audit/application/notifications/vapid"
import { blobStoreLayer } from "@audit/infrastructure/blob-store"
import { AppConfig, type AppConfigShape } from "@audit/application/shared/config"
import { secretsLayer } from "@audit/infrastructure/crypto"
import { APP_ROLE, databaseLayer } from "@audit/infrastructure/database"
import { outboundHttp } from "@audit/infrastructure/http"
import { idGeneratorLayer } from "@audit/infrastructure/ids"
import { disabledMailer } from "@audit/infrastructure/mail/disabled"
import { smtpMailer } from "@audit/infrastructure/mail/smtp"
import { mediaProcessorLayer } from "@audit/infrastructure/media"
import { pgBossLayer } from "@audit/infrastructure/jobs"
import { Layer, Option, Redacted } from "effect"
import { jobDefinitions } from "@audit/application/jobs"
import { observabilityLayer } from "@audit/infrastructure/observability"

/** Web push always has keys (env or generated per workspace); email stays off until SMTP is set. */
const notificationTransports = (config: AppConfigShape) =>
  Layer.mergeAll(
    PushTransport.live(vapidConfig).pipe(Layer.provide(secretsLayer)),
    Option.match(Option.all({ smtp: config.smtpUrl, from: config.mailFrom }), {
      onNone: () => disabledMailer,
      onSome: ({ smtp, from }) => smtpMailer(Redacted.value(smtp), from),
    }),
  )

/** Infrastructure shared by every entry point; built once per process. */
export const makeInfrastructureLayer = (config: AppConfigShape) => {
  const base = Layer.mergeAll(
    Layer.succeed(AppConfig, config),
    databaseLayer({ url: config.databaseUrl, role: APP_ROLE }),
    observabilityLayer(config),
    idGeneratorLayer,
  )
  const services = Layer.mergeAll(
    Authz.layer,
    inProcessEventBusLayer,
    blobStoreLayer,
    mediaProcessorLayer,
    PasswordBreaches.live,
    outboundHttp,
    liveAiModels.pipe(Layer.provide(outboundHttp)),
    secretsLayer,
    notificationTransports(config),
    pgBossLayer({
      url: config.databaseUrl,
      setupUrl: config.databaseMigratorUrl,
      jobs: jobDefinitions,
    }),
  )
  return services.pipe(Layer.provideMerge(base))
}

/** Database and secrets only: enough to chain the trail without starting the job runner. */
export const makeTrailLayer = (config: AppConfigShape) =>
  Layer.mergeAll(databaseLayer({ url: config.databaseUrl, role: APP_ROLE }), secretsLayer).pipe(
    Layer.provide(Layer.succeed(AppConfig, config)),
  )
