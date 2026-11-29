import { join, normalize } from "node:path"
import type { Hono } from "hono"
import type { AppEnv } from "../env.ts"
import { resolveStaticPath } from "./static-path.ts"

const text = (body: string, status: number) =>
  new Response(body, { status, headers: { "content-type": "text/plain;charset=utf-8" } })

/**
 * The built SPA: an existing file is served as it is (hashed `/assets/*` cached for a year), any
 * other path gets `index.html` so the client router can handle it.
 */
export const staticRoutes = (app: Hono<AppEnv>, webDist: string): void => {
  const webRoot = normalize(webDist)
  app.get("*", async (c) => {
    // The raw pathname: Hono's own path is partly decoded, and the resolver decodes it once.
    const { pathname } = new URL(c.req.url)
    const resolved = resolveStaticPath(webRoot, pathname)
    if (resolved.kind === "malformed") return text("Bad request", 400)
    if (resolved.kind === "file" && pathname !== "/") {
      const file = Bun.file(resolved.path)
      if (await file.exists()) {
        const immutable = pathname.startsWith("/assets/")
        return new Response(file, {
          headers: immutable ? { "cache-control": "public, max-age=31536000, immutable" } : {},
        })
      }
    }
    const index = Bun.file(join(webRoot, "index.html"))
    if (await index.exists()) {
      return new Response(index, { headers: { "cache-control": "no-cache" } })
    }
    return text("The web app is not built. Run `bun run build:web`.", 404)
  })
}
