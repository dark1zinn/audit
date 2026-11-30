/**
 * The one process: builds the runtimes, wires the Hono app (see `presentation/http/app.ts` for the
 * routes) and serves it with `Bun.serve`, which also dispatches WebSocket events.
 */
import { assertPasswordAllowed } from "@audit/application/admin/passwords"
import { Authz } from "@audit/application/authz"
import { MAX_DOC_STATE_BYTES } from "@audit/application/docs/content"
import { LiveDocuments } from "@audit/application/docs/live-documents"
import { sendResetPasswordEmail } from "@audit/application/notifications/account-mail"
import { trailChainer } from "@audit/application/trail-chain"
import { loadTrailKey } from "@audit/application/trail"
import type { UserId } from "@audit/domain/ids"
import type { AppConfigShape } from "@audit/application/shared/config"
import { migrateDatabase, migrationStatus } from "@audit/infrastructure/database"
import { ensureAppLogin } from "@audit/infrastructure/app-login"
import type { ServerWebSocket } from "bun"
import { Effect, Fiber, Layer, ManagedRuntime } from "effect"
import { type AuthHandle, makeAuth } from "@audit/infrastructure/auth/better-auth"
import { authSessionLookupLayer } from "@audit/infrastructure/auth/session-lookup"
import { setupLinkFileLayer } from "@audit/infrastructure/setup-link-file"
import { CLIENT_IP_HEADER } from "./presentation/http/middleware/client-ip.ts"
import { type CollabSocketData, createCollab } from "./presentation/collab/collab.ts"
import { makeInfrastructureLayer } from "./composition/layers.ts"
import { jobWorkersLayer } from "./presentation/jobs/workers.ts"
import { Presence } from "@audit/application/realtime/presence"
import { createHttpApp } from "./presentation/http/app.ts"
import { MAX_REQUEST_BODY_BYTES, stagingDir, sweepStaging } from "./presentation/http/body.ts"
import { RpcUpgrade, rpcLayer } from "./presentation/realtime/rpc.ts"
import { type RpcSocketData, rpcSocketHandlers } from "./presentation/realtime/websocket.ts"
import type { SocketData } from "./presentation/socket-data.ts"
import { rateLimiterLayer } from "@audit/infrastructure/rate-limit/in-memory"
import { Realtime } from "@audit/application/realtime/realtime"
import { sessionsLayer } from "@audit/application/identity/sessions"
import { SetupToken } from "@audit/application/identity/setup-token"
import {
  createSocketTracker,
  recheckSession,
  sessionAccessChange,
  resolveSession,
} from "./presentation/realtime/socket-tracker.ts"
import { makeTrailWriter } from "./composition/trail-writer.ts"

const isRpcSocket = (ws: ServerWebSocket<SocketData>): ws is ServerWebSocket<RpcSocketData> =>
  ws.data.kind === "rpc"

const isCollabSocket = (ws: ServerWebSocket<SocketData>): ws is ServerWebSocket<CollabSocketData> =>
  ws.data.kind === "collab"

export interface RunningServer {
  readonly server: Bun.Server<SocketData>
  readonly stop: () => Promise<void>
}

export interface ServerOptions {
  /**
   * How long `stop` waits for open requests before closing every connection. Bun's graceful stop
   * never resolves while a client holds a request open (one stalled mid-body, or one answered
   * before its body was read), so it must not be awaited unbounded.
   */
  readonly gracefulStopMs?: number
}

/** Staged upload files untouched this long belong to no running upload. */
const STALE_STAGING_MS = 60 * 60 * 1000

export const startServer = async (
  config: AppConfigShape,
  { gracefulStopMs = 10_000 }: ServerOptions = {},
): Promise<RunningServer> => {
  await Effect.runPromise(migrateDatabase(config.databaseMigratorUrl))
  await Effect.runPromise(
    ensureAppLogin({ url: config.databaseUrl, migratorUrl: config.databaseMigratorUrl }),
  )
  // Staged uploads a crash or kill left behind; an upload still being written is never this old.
  await sweepStaging(stagingDir(config.dataDir), STALE_STAGING_MS)

  const infrastructure = makeInfrastructureLayer(config)
  const runtime = ManagedRuntime.make(infrastructure)
  // Refuse to start under a secret that cannot open the trail key: every audit write needs it.
  await runtime.runPromise(loadTrailKey)
  // Chains the audit trail as commands commit; stopped with the server, before the runtime goes.
  const chainer = runtime.runFork(Effect.scoped(trailChainer))

  const auth: AuthHandle = makeAuth({
    config,
    clientIpHeader: CLIENT_IP_HEADER,
    canSignIn: (userId) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const authz = yield* Authz
          return (yield* authz.workspaceRole(userId as UserId)) !== null
        }),
      ),
    checkPassword: (password) =>
      runtime.runPromise(
        assertPasswordAllowed(password).pipe(
          Effect.as<string | null>(null),
          Effect.catch((error) => Effect.succeed(error.message)),
        ),
      ),
    trail: makeTrailWriter(runtime),
    // Sent in the background: a mail failure (or the time the mail server takes) must not change
    // the answer, which would tell which addresses have accounts. Not queued as a job, so the
    // reset link (a bearer token) is never stored in plain text.
    sendResetPassword: async (input) => {
      runtime.runFork(
        sendResetPasswordEmail(input).pipe(
          Effect.catchCause((cause) => Effect.logError("Password reset mail failed", cause)),
        ),
      )
    },
  })

  const sessions = sessionsLayer.pipe(Layer.provide(authSessionLookupLayer(auth)))

  // Shares the memo map so Db, Authz and EventBus are the same instances as in `runtime`.
  const collabRuntime = ManagedRuntime.make(sessions.pipe(Layer.provideMerge(infrastructure)), {
    memoMap: runtime.memoMap,
  })
  const tracker = createSocketTracker(collabRuntime)
  const collab = createCollab({ runtime: collabRuntime, tracker })

  // Compaction reads the collaboration server's open docs, and resolving links updates them live;
  // the jobs and handlers see them through the layer.
  const liveDocuments = Layer.succeed(LiveDocuments, {
    isOpen: (docId) => collab.isOpen(docId),
    updateLinks: (docId, edit, actor) =>
      Effect.promise(() => collab.updateLinks(docId, edit, actor)).pipe(
        Effect.catchCause((cause) => Effect.logError("live link update failed", cause)),
      ),
  })

  const serverLayer = Layer.mergeAll(
    sessions,
    SetupToken.layer.pipe(Layer.provide(setupLinkFileLayer)),
    rateLimiterLayer({
      join: { max: 20, windowMs: 10 * 60_000 },
      signup: { max: 10, windowMs: 60 * 60_000 },
    }),
    Presence.layer,
    Realtime.layer,
    jobWorkersLayer,
  ).pipe(Layer.provideMerge(liveDocuments), Layer.provideMerge(infrastructure))

  const serverRuntime = ManagedRuntime.make(rpcLayer.pipe(Layer.provideMerge(serverLayer)), {
    memoMap: runtime.memoMap,
  })
  const upgrade = await serverRuntime.runPromise(Effect.service(RpcUpgrade))
  await collab.start()
  await tracker.start()

  const app = createHttpApp({
    runtime: serverRuntime,
    config,
    authHandler: auth.handler,
    collab,
    rpc: { upgrade },
    checkReady: () =>
      runtime.runPromise(migrationStatus).then(
        (status) => status.ready,
        () => false,
      ),
  })

  /** Tracks an RPC socket for the access sweep once its session resolves. */
  const trackRpc = async (ws: ServerWebSocket<RpcSocketData>) => {
    const session = await resolveSession(collabRuntime, ws.data.headers)
    if (session._tag === "None" || ws.data.closed === true) return
    ws.data.untrack = tracker.track({
      userId: session.value.actor.userId,
      close: (code, reason) => ws.close(code, reason),
      stillAllowed: async () => {
        const current = await recheckSession(collabRuntime, ws.data.headers)
        return current._tag === "Some" && !current.value.twoFactorRequired
      },
      recheckOn: sessionAccessChange,
    })
  }

  const server: Bun.Server<SocketData> = Bun.serve<SocketData>({
    port: config.port,
    // Seconds an idle keep-alive connection stays open. Longer than common reverse-proxy upstream
    // idle timeouts (Traefik 90 s, nginx 60 s), so the proxy closes first; if the app closed first,
    // a request racing the close would fail (a POST becomes a 502 at the proxy).
    idleTimeout: 120,
    // Bun's default (128 MiB) would refuse uploads a workspace may allow; routes stream the body
    // and enforce their own limits, so this is only the outer bound.
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    fetch: (request, bunServer) => app.fetch(request, { server: bunServer }),
    websocket: {
      // One message carries at most a whole doc's Yjs state (a first sync) plus its framing; RPC
      // messages are far smaller. A larger message closes the socket (1009) before it is buffered.
      maxPayloadLength: MAX_DOC_STATE_BYTES + 64 * 1024,
      open(ws) {
        if (isCollabSocket(ws)) collab.open(ws)
        else if (isRpcSocket(ws)) {
          rpcSocketHandlers.open(ws)
          void trackRpc(ws)
        }
      },
      message(ws, message) {
        if (isCollabSocket(ws)) collab.message(ws, message)
        else if (isRpcSocket(ws)) rpcSocketHandlers.message(ws, message)
      },
      close(ws, code, reason) {
        if (isCollabSocket(ws)) collab.close(ws, code, reason)
        else if (isRpcSocket(ws)) {
          ws.data.closed = true
          ws.data.untrack?.()
          rpcSocketHandlers.close(ws, code, reason)
        }
      },
    },
  })

  return {
    server,
    stop: async () => {
      // In order: stop accepting connections (in-flight requests finish); land collab stores while
      // their runtime is alive; then drop what remains (open RPC sockets) before the services
      // underneath go away. A failing step must not skip the rest, so the first error is rethrown
      // only after every step ran.
      const steps: ReadonlyArray<() => Promise<unknown>> = [
        () => Promise.race([server.stop(false), Bun.sleep(gracefulStopMs)]),
        () => collab.shutdown(),
        () => tracker.stop(),
        () => server.stop(true),
        () => serverRuntime.dispose(),
        () => collabRuntime.dispose(),
        () => runtime.runPromise(Fiber.interrupt(chainer)),
        () => runtime.dispose(),
        () => auth.close(),
      ]
      let failure: { readonly error: unknown } | undefined
      for (const step of steps) {
        try {
          await step()
        } catch (error) {
          failure ??= { error }
        }
      }
      if (failure !== undefined) throw failure.error
    },
  }
}
