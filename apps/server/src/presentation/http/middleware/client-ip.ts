import type { MiddlewareHandler } from "hono"
import type { AppEnv } from "../env.ts"

/** Set from the socket or trusted proxy headers before Better Auth sees a request. */
export const CLIENT_IP_HEADER = "x-audit-client-ip"

/**
 * The client is the entry `hops` places from the right of X-Forwarded-For: each trusted proxy
 * appends the peer it received from, so anything further left is client-controlled.
 */
export const clientIpFromForwarded = (forwardedFor: string, hops: number): string | undefined => {
  const entries = forwardedFor.split(",").map((entry) => entry.trim())
  const index = entries.length - hops
  if (index < 0) return undefined
  const ip = entries[index]
  return ip === undefined || ip === "" ? undefined : ip
}

/**
 * Resolves the client address for Better Auth, rate limits and the trail. The socket address comes
 * from `server.requestIP()` on the request Bun handed to `fetch`: Bun resolves the socket only for
 * that object, never for a rebuilt `new Request(...)`.
 */
export const clientIp =
  (options: {
    readonly trustProxy: boolean
    readonly trustProxyHops: number
  }): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    const forwardedFor = options.trustProxy ? c.req.header("x-forwarded-for") : undefined
    const forwarded =
      forwardedFor === undefined
        ? undefined
        : clientIpFromForwarded(forwardedFor, options.trustProxyHops)
    c.set("clientIp", forwarded ?? c.env.server.requestIP(c.req.raw)?.address)
    await next()
  }

/** Rebuilds the request with the resolved client address; a client-sent value is replaced. */
export const withClientIp = (request: Request, ip: string | undefined): Request => {
  const headers = new Headers(request.headers)
  headers.delete(CLIENT_IP_HEADER)
  if (ip !== undefined) headers.set(CLIENT_IP_HEADER, ip)
  return new Request(request, { headers })
}
