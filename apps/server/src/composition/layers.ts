/**
 * Infrastructure layers shared by every entry point: the server, the CLI and the search benchmark.
 */
import { aiProviderGatewayLayer } from "@audit/infrastructure/ai/gateway"
import { liveAiModels } from "@audit/infrastructure/ai/models"
import { inProcessEventBusLayer } from "@audit/infrastructure/events/in-process-event-bus"
import { blobStoreLayer } from "@audit/infrastructure/blob-store"
import { AppConfig, type AppConfigShape } from "@audit/application/shared/config"
import { secretsLayer } from "@audit/infrastructure/crypto"
import { APP_ROLE, databaseLayer } from "@audit/infrastructure/database"
import { outboundHttp } from "@audit/infrastructure/http"
import { idGeneratorLayer } from "@audit/infrastructure/ids"
import { PersistenceLive } from "@audit/infrastructure/persistence/index"
import { argon2PasswordHasher } from "@audit/infrastructure/passwords/argon2"
import { authCipherLayer } from "@audit/infrastructure/auth/cipher"
import { hibpPasswordBreaches } from "@audit/infrastructure/passwords/hibp"
import { vapidConfig } from "@audit/infrastructure/push/vapid"
import { webPushTransport } from "@audit/infrastructure/push/web-push"
import { disabledMailer } from "@audit/infrastructure/mail/disabled"
import { smtpMailer } from "@audit/infrastructure/mail/smtp"
import { mediaProcessorLayer } from "@audit/infrastructure/media"
import { vaultArchiveLayer } from "@audit/infrastructure/zip"
import { pgBossLayer } from "@audit/infrastructure/jobs"
import { Layer, Option, Redacted } from "effect"
import { jobDefinitions } from "@audit/application/jobs"
import { observabilityLayer } from "@audit/infrastructure/observability"

/** Web push always has keys (env or generated per workspace); email stays off until SMTP is set. */
const notificationTransports = (config: AppConfigShape) =>
  Layer.mergeAll(
    webPushTransport(vapidConfig).pipe(Layer.provide(secretsLayer)),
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
    PersistenceLive,
    inProcessEventBusLayer,
    blobStoreLayer,
    mediaProcessorLayer,
    vaultArchiveLayer,
    hibpPasswordBreaches,
    argon2PasswordHasher,
    authCipherLayer,
    outboundHttp,
    liveAiModels.pipe(Layer.provide(outboundHttp)),
    aiProviderGatewayLayer.pipe(Layer.provide(outboundHttp)),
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

/** Database, persistence and secrets only: enough to chain the trail without the job runner. */
export const makeTrailLayer = (config: AppConfigShape) =>
  Layer.mergeAll(PersistenceLive, secretsLayer).pipe(
    Layer.provideMerge(databaseLayer({ url: config.databaseUrl, role: APP_ROLE })),
    Layer.provide(Layer.succeed(AppConfig, config)),
  )
