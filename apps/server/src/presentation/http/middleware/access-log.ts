import { Effect, type ManagedRuntime } from "effect"
import type { Context, MiddlewareHandler } from "hono"
import { routePath } from "hono/route"
import type { AppEnv } from "../env.ts"

/** A path segment kept verbatim by the fallback: a plain lowercase word such as `sign-in`. */
const PLAIN_SEGMENT = /^[a-z][a-z-]{0,31}$/

/**
 * The path written to the access log. Some paths carry a credential (`/ical/<token>.ics`,
 * `/api/join/<token>`, Better Auth's reset links), so the log records the route template that
 * answered. A wildcard route (Better Auth, the SPA, an early refusal by middleware) has no useful
 * template; its path is logged with every segment that is not a plain word replaced by `:redacted`.
 */
export const loggedPath = (c: Context<AppEnv>): string => {
  const template = routePath(c)
  if (template !== "" && !template.includes("*")) return template
  return c.req.path
    .split("/")
    .map((segment) => (segment === "" || PLAIN_SEGMENT.test(segment) ? segment : ":redacted"))
    .join("/")
}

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
          "http.url": loggedPath(c),
          "http.status": c.res.status,
          "http.durationMs": Math.round(performance.now() - started),
          requestId: c.var.requestId,
        }),
      ),
    )
  }
