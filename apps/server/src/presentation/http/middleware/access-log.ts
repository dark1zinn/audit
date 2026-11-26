import { Effect, type ManagedRuntime } from "effect"
import type { MiddlewareHandler } from "hono"
import type { AppEnv } from "../env.ts"

/** One log line per response, through the server runtime's logger. Health probes are skipped. */
export const accessLog =
  <R>(runtime: ManagedRuntime.ManagedRuntime<R, unknown>): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    const started = performance.now()
    await next()
    if (c.req.path === "/healthz") return
    runtime.runFork(
      Effect.logInfo("Sent HTTP response").pipe(
        Effect.annotateLogs({
          "http.method": c.req.method,
          "http.url": c.req.path,
          "http.status": c.res.status,
          "http.durationMs": Math.round(performance.now() - started),
          requestId: c.var.requestId,
        }),
      ),
    )
  }
