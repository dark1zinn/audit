import type { MiddlewareHandler } from "hono"
import type { AppEnv } from "../env.ts"

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
    "connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
}

/**
 * Stamps every response, rejections from later middleware included: the security headers a route
 * did not set itself, the request id, and `no-store` on API responses without their own caching.
 */
export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next()
  const headers = c.res.headers
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value)
  }
  headers.set("x-request-id", c.var.requestId)
  if (c.req.path.startsWith("/api/") && !headers.has("cache-control")) {
    headers.set("cache-control", "no-store")
  }
}
