import type { MiddlewareHandler } from "hono"
import type { AppEnv } from "../env.ts"

/** Accepts the caller's `x-request-id` when it is a sane token; otherwise mints one. */
export const requestIdFrom = (header: string | null): string =>
  header !== null && /^[A-Za-z0-9._-]{1,128}$/.test(header) ? header : crypto.randomUUID()

export const requestId: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set("requestId", requestIdFrom(c.req.header("x-request-id") ?? null))
  await next()
}
