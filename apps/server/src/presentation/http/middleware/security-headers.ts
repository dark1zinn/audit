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

const HSTS = "max-age=31536000; includeSubDomains"

export interface SecurityHeadersOptions {
  /** The public URL; HSTS is only sent when it is `https://`. */
  readonly url: URL
  /** `HSTS=false` turns HSTS off, for proxies that set it or subdomains that must stay on HTTP. */
  readonly hsts: boolean
}

/**
 * Stamps every response, rejections from later middleware included: the security headers a route
 * did not set itself (HSTS too when the public URL is HTTPS), the request id, and `no-store` on API
 * responses without their own caching.
 */
export const securityHeaders = (options: SecurityHeadersOptions): MiddlewareHandler<AppEnv> => {
  const headerValues =
    options.hsts && options.url.protocol === "https:"
      ? { ...SECURITY_HEADERS, "strict-transport-security": HSTS }
      : SECURITY_HEADERS
  return async (c, next) => {
    await next()
    const headers = c.res.headers
    for (const [name, value] of Object.entries(headerValues)) {
      if (!headers.has(name)) headers.set(name, value)
    }
    headers.set("x-request-id", c.var.requestId)
    if (c.req.path.startsWith("/api/") && !headers.has("cache-control")) {
      headers.set("cache-control", "no-store")
    }
  }
}
