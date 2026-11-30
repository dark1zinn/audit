/**
 * A fresh, migrated database per test file, so suites run in parallel without sharing state.
 */
import type { PersistencePorts } from "@audit/application/services"
import { AiModels } from "@audit/application/ai/models"
import type { AiProviderGateway } from "@audit/application/ai/ports"
import { aiProviderGatewayLayer } from "@audit/infrastructure/ai/gateway"
import type { Authz } from "@audit/application/authz"
import { PersistenceLive } from "@audit/infrastructure/persistence/index"
import { AiUnavailable } from "@audit/domain/ai/errors"
import type { EventBus } from "@audit/application/shared/event-bus"
import { inProcessEventBusLayer } from "@audit/infrastructure/events/in-process-event-bus"
import type { IdGenerator } from "@audit/application/shared/ids"
import { idGeneratorLayer } from "@audit/infrastructure/ids"
import type { MediaProcessor } from "@audit/application/files/ports"
import { mediaProcessorLayer } from "@audit/infrastructure/media"
import type { VaultArchive } from "@audit/application/vault/ports"
import { vaultArchiveLayer } from "@audit/infrastructure/zip"
import type { MailMessage, Mailer } from "@audit/application/notifications/mail"
import { recordingMailer } from "@audit/infrastructure/mail/recording"
import { PasswordBreaches } from "@audit/application/admin/passwords"
import type { AuthCipher, PasswordHasher } from "@audit/application/identity/ports"
import { argon2PasswordHasher } from "@audit/infrastructure/passwords/argon2"
import { authCipherLayer } from "@audit/infrastructure/auth/cipher"
import type { PushTransport } from "@audit/application/notifications/push"
import { type PostFn, webPushTransport } from "@audit/infrastructure/push/web-push"
import type { Resolve } from "@audit/infrastructure/address"
import { vapidConfig } from "@audit/infrastructure/push/vapid"
import { AppConfig, type AppConfigShape } from "@audit/application/shared/config"
import type { BlobStore } from "@audit/application/shared/blob-store"
import { blobStoreLayer } from "@audit/infrastructure/blob-store"
import type { Secrets } from "@audit/application/shared/secrets"
import { secretsLayer } from "@audit/infrastructure/crypto"
import { APP_ROLE, databaseLayer, type Db, migrateDatabase } from "@audit/infrastructure/database"
import { TrailStore } from "@audit/application/trail"
import type { Jobs } from "@audit/application/shared/jobs"
import { type RecordingJobs, recordingJobs } from "@audit/infrastructure/jobs"
import type { SqlClient } from "effect/sql"
import { SQL } from "bun"
import * as EmbeddingModel from "effect/ai/EmbeddingModel"
import * as LanguageModel from "effect/ai/LanguageModel"
import * as HttpClient from "effect/http/HttpClient"
import { Effect, Layer, ManagedRuntime, Option, Redacted } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://audit:audit@127.0.0.1:5432/audit"

export const testConfig = (databaseUrl: string, dataDir: string): AppConfigShape => ({
  url: new URL("http://localhost:3000"),
  port: 0,
  databaseUrl: Redacted.make(databaseUrl),
  databaseMigratorUrl: Redacted.make(databaseUrl),
  secretKey: Redacted.make("test-secret-key-0123456789abcdef-0123456789"),
  setupToken: Option.none(),
  smtpUrl: Option.none(),
  mailFrom: Option.none(),
  vapidPublicKey: Option.none(),
  vapidPrivateKey: Option.none(),
  vapidSubject: Option.none(),
  storage: { driver: "local", root: join(dataDir, "files") },
  dataDir,
  hsts: true,
  trustProxy: false,
  trustProxyHops: 1,
  signInPerIpPerMinute: 30,
  aiAllowPrivateBaseUrl: false,
  logLevel: "warn",
  otelEndpoint: Option.none(),
  webDist: dataDir,
})

/** Everything commands and queries need, as in the server. */
export type TestServices =
  | AppConfig
  | Db
  | SqlClient.SqlClient
  | Authz
  | PersistencePorts
  | EventBus
  | IdGenerator
  | BlobStore
  | MediaProcessor
  | VaultArchive
  | Secrets
  | Jobs
  | Mailer
  | PasswordBreaches
  | PasswordHasher
  | AuthCipher
  | PushTransport
  | AiModels
  | AiProviderGateway

const noModels = new AiUnavailable({ message: "No AI provider in tests" })
const noOutboundHttp = HttpClient.make(() => Effect.die("No outbound HTTP in tests"))

/**
 * Commands allowed to leave a trail row naming nothing (no entity, project, diff or details): the
 * command pipeline's fallback row for a command that recorded no entry itself.
 */
const SUBJECTLESS_ACTIONS = new Set([
  // The caller's own preferences, read state and subscriptions.
  "ai.conversation.create",
  "ai.conversation.delete",
  "ai.preferences.update",
  "channel.notify",
  "channel.read_state",
  "ical.disable",
  "ical.regenerate",
  "message.save",
  "message.unsave",
  "notification.archive",
  "notification.pref",
  "notification.push_subscribe",
  "notification.push_unsubscribe",
  "notification.quiet_hours",
  "notification.read",
  "notification.read_all",
  "notification.unarchive",
  "notification.unread",
  "saved_filter.create",
  "saved_filter.delete",
  "task.unwatch",
  "task.watch",
  "thread.follow",
  "thread.read",
  "thread.unfollow",
  // Scheduled jobs, and job runs that found nothing to do.
  "ai.digest.post",
  "ai.digest.run",
  "ai.index.prepare",
  "ai.index.store",
  "calendar.reminder",
  "chat.retention",
  "docs.freshness",
  "files.mark_orphaned",
  "softdelete.retention",
  "tasks.remind_due_soon",
  "tasks.remind_overdue",
  "trail.retention",
  // Calls that changed nothing (an existing DM, an unchanged profile, a known sign-up address).
  "dm.open",
  "member.signup",
  "profile.updated",
  // Workspace-wide, with no single subject.
  "workspace.exported",
])

/**
 * Fails any trail row that names nothing unless its command is listed above or defined by a test
 * (`test.*`), so a new command must record its subject with `record({ entityId, ... })`.
 */
const requireTrailSubjects = Layer.effect(
  TrailStore,
  Effect.gen(function* () {
    const store = yield* TrailStore
    return TrailStore.of({
      ...store,
      append: (row, key) =>
        row.entityId === null &&
        row.projectId === null &&
        row.diff === null &&
        row.meta["details"] === undefined &&
        !SUBJECTLESS_ACTIONS.has(row.action) &&
        !row.action.startsWith("test.")
          ? Effect.die(
              new Error(
                `Trail row "${row.action}" names no subject: record its entity, project and details`,
              ),
            )
          : store.append(row, key),
    })
  }),
)

export interface PushRequest {
  readonly url: string
  readonly init: RequestInit
  /** The address the request connects to: the one the endpoint check accepted. */
  readonly address: string
}

/** The stubbed push service: records every request and answers with `status` after `delayMs`. */
export interface PushStub {
  readonly requests: PushRequest[]
  status: number
  delayMs: number
  /** Requests open at the same time, and the highest that count reached. */
  inFlight: number
  maxInFlight: number
  /** Addresses a host resolves to; hosts not listed resolve to a public documentation address. */
  readonly addresses: Map<string, string[]>
}

export interface TestDatabase {
  readonly runtime: ManagedRuntime.ManagedRuntime<TestServices, never>
  readonly jobs: RecordingJobs
  readonly config: AppConfigShape
  /** Every email the app sent, in order. */
  readonly mail: MailMessage[]
  readonly push: PushStub
  /** Passwords the breach check reports as breached; tests add to it. */
  readonly breachedPasswords: Set<string>
  /** Login-role connection for fixtures and assertions that bypass the app role. */
  readonly superuser: SQL
  readonly drop: () => Promise<void>
}

/**
 * Creates and migrates a database, returning a runtime with the core services over it. Web push
 * uses the real lazily generated VAPID keys; only the HTTP boundary is stubbed.
 */
export const makeTestDatabase = async (): Promise<TestDatabase> => {
  const name = `audit_test_${Bun.randomUUIDv7().replaceAll("-", "")}`
  const admin = new SQL(adminUrl)
  await admin.unsafe(`create database ${name}`)
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  const databaseUrl = url.toString()
  await Effect.runPromise(migrateDatabase(Redacted.make(databaseUrl)))

  const dataDir = await mkdtemp(join(tmpdir(), "audit-test-"))
  const config = testConfig(databaseUrl, dataDir)
  const jobs = recordingJobs()
  const mail: MailMessage[] = []
  const push: PushStub = {
    requests: [],
    status: 201,
    delayMs: 0,
    inFlight: 0,
    maxInFlight: 0,
    addresses: new Map(),
  }
  const breachedPasswords = new Set<string>()
  const post: PostFn = async (url, init, address) => {
    push.requests.push({ url, init, address })
    push.inFlight++
    push.maxInFlight = Math.max(push.maxInFlight, push.inFlight)
    try {
      if (push.delayMs > 0) await Bun.sleep(push.delayMs)
      return new Response(null, { status: push.status })
    } finally {
      push.inFlight--
    }
  }
  const resolve: Resolve = async (hostname) => push.addresses.get(hostname) ?? ["203.0.113.10"]
  const base = Layer.mergeAll(
    Layer.succeed(AppConfig, config),
    databaseLayer({ url: config.databaseUrl, role: APP_ROLE, maxConnections: 4 }),
    idGeneratorLayer,
  )
  // Over `PersistenceLive`, which it overrides in the merge below.
  const trailGuard = requireTrailSubjects.pipe(Layer.provide(PersistenceLive))
  const layer = Layer.mergeAll(
    PersistenceLive,
    trailGuard,
    inProcessEventBusLayer,
    blobStoreLayer,
    mediaProcessorLayer,
    vaultArchiveLayer,
    secretsLayer,
    jobs.layer,
    recordingMailer(mail),
    argon2PasswordHasher,
    authCipherLayer,
    Layer.succeed(PasswordBreaches, {
      isBreached: (password) => Effect.succeed(breachedPasswords.has(password)),
    }),
    webPushTransport(vapidConfig, post, resolve).pipe(Layer.provide(secretsLayer)),
    // No provider is reachable from tests; AI tests provide fake models explicitly.
    Layer.succeed(AiModels, {
      language: () => Layer.effect(LanguageModel.LanguageModel, Effect.fail(noModels)),
      embedding: () => Layer.effect(EmbeddingModel.EmbeddingModel, Effect.fail(noModels)),
    }),
    // Base URL checks run for real; connection tests provide their own gateway over a fake client.
    aiProviderGatewayLayer.pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, noOutboundHttp)),
    ),
  ).pipe(Layer.provideMerge(base))
  const runtime = ManagedRuntime.make(layer.pipe(Layer.orDie))

  const superuser = new SQL(databaseUrl)
  return {
    runtime,
    jobs,
    config,
    mail,
    push,
    breachedPasswords,
    superuser,
    drop: async () => {
      await runtime.dispose()
      await superuser.close()
      await admin.unsafe(`drop database if exists ${name} with (force)`)
      await admin.close()
      await rm(dataDir, { recursive: true, force: true })
    },
  }
}
