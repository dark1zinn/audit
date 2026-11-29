import type { Hono } from "hono"
import type { AppEnv } from "../env.ts"

/** Liveness always answers; readiness answers 503 until the database schema is current. */
export const healthRoutes = (app: Hono<AppEnv>, checkReady: () => Promise<boolean>): void => {
  app.get("/healthz", () => Response.json({ ok: true }))
  app.get("/readyz", async () => {
    const ready = await checkReady()
    return Response.json({ ok: ready }, { status: ready ? 200 : 503 })
  })
}
