/**
 * Every HTTP route of the process, in matching order:
 *
 *   /api/auth/*  → Better Auth
 *   /collab      → Hocuspocus co-editing over WebSocket
 *   /rpc         → Effect RPC over WebSocket
 *   /api/*       → the AuditApi contract, uploads and exports
 *   /files/*, /ical/*, /healthz, /readyz
 *   /*           → the built SPA
 */
import { Cause, Effect, type ManagedRuntime } from "effect"
import { Hono } from "hono"
import { TrieRouter } from "hono/router/trie-router"
import { type RpcUpgrade, rpcRoute } from "../realtime/rpc.ts"
import { apiHandlers } from "./api/index.ts"
import { mountApi } from "./contract/mount.ts"
import type { AppEnv } from "./env.ts"
import { accessLog } from "./middleware/access-log.ts"
import { clientIp, withClientIp } from "./middleware/client-ip.ts"
import { originGuard } from "./middleware/origin.ts"
import { requestId } from "./middleware/request-id.ts"
import { securityHeaders } from "./middleware/security-headers.ts"
import { fileRoutes } from "./routes/files.ts"
import { vaultRoutes } from "./routes/vault.ts"
import { healthRoutes } from "./routes/health.ts"
import { icalRoutes } from "./routes/ical.ts"
import { openApiRoute } from "./routes/openapi.ts"
import { staticRoutes } from "./routes/static.ts"
import type { ServerServices } from "./services.ts"

export interface HttpAppDeps {
  readonly runtime: ManagedRuntime.ManagedRuntime<ServerServices | RpcUpgrade, unknown>
  readonly config: {
    readonly url: URL
    readonly hsts: boolean
    readonly trustProxy: boolean
    readonly trustProxyHops: number
    readonly webDist: string
  }
  /** Better Auth's request handler. */
  readonly authHandler: (request: Request) => Promise<Response>
  readonly collab: { handleUpgrade(request: Request, server: Bun.Server<unknown>): boolean }
  readonly rpc: { readonly upgrade: RpcUpgrade["Service"] }
  /** Whether the database schema is current; an error counts as not ready. */
  readonly checkReady: () => Promise<boolean>
}

export const createHttpApp = (deps: HttpAppDeps): Hono<AppEnv> => {
  const app = new Hono<AppEnv>()
  app.use(
    requestId,
    securityHeaders({ url: deps.config.url, hsts: deps.config.hsts }),
    originGuard(deps.config.url.origin),
    clientIp({ trustProxy: deps.config.trustProxy, trustProxyHops: deps.config.trustProxyHops }),
    accessLog(deps.runtime),
  )

  app.on(["GET", "POST"], "/api/auth/*", (c) =>
    deps.authHandler(withClientIp(c.req.raw, c.var.clientIp)),
  )
  app.get("/collab", (c) =>
    // Bun ignores the response once the socket is upgraded.
    deps.collab.handleUpgrade(c.req.raw, c.env.server)
      ? new Response(null)
      : c.text("Unauthorized", 401),
  )
  rpcRoute(app, deps.runtime, deps.rpc.upgrade)
  openApiRoute(app)
  fileRoutes(app, deps.runtime)
  vaultRoutes(app, deps.runtime)
  mountApi<ServerServices>(app, deps.runtime, apiHandlers)
  icalRoutes(app, deps.runtime)
  healthRoutes(app, deps.checkReady)
  const allowed = allowedMethods(app)
  app.all("/api/*", (c) => {
    const methods = allowed(c.req.path)
    return methods.length === 0
      ? new Response(null, { status: 404 })
      : new Response(null, { status: 405, headers: { allow: methods.join(", ") } })
  })
  staticRoutes(app, deps.config.webDist)
  app.onError((error, c) => {
    deps.runtime.runFork(
      Effect.logError("Unhandled HTTP failure", Cause.pretty(Cause.die(error))).pipe(
        Effect.annotateLogs({ requestId: c.var.requestId }),
      ),
    )
    return new Response(null, { status: 500 })
  })
  return app
}

/**
 * The methods the `/api` routes registered so far answer for a path, for the 405 a known path
 * called with another method gets. A GET route also answers HEAD.
 */
const allowedMethods = (app: Hono<AppEnv>): ((path: string) => ReadonlyArray<string>) => {
  const router = new TrieRouter<string>()
  for (const route of app.routes) {
    if (route.method !== "ALL" && route.path.startsWith("/api/")) {
      router.add("PROBE", route.path, route.method)
    }
  }
  return (path) => {
    const methods = new Set(router.match("PROBE", path)[0].map(([method]) => method))
    if (methods.has("GET")) methods.add("HEAD")
    return [...methods].toSorted()
  }
}
