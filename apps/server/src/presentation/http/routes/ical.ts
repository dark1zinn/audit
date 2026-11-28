import { icalFeed } from "@audit/application/calendar/queries"
import { Effect, type ManagedRuntime } from "effect"
import type { Hono } from "hono"
import type { AppEnv } from "../env.ts"
import { runResponse } from "../run.ts"
import type { ServerServices } from "../services.ts"

const notFound = () =>
  new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } })

/**
 * Personal calendar feed. The token in the path is the only credential: `icalFeed` resolves the
 * owner from the token's hash. The body is private to that person, so no cache may keep it.
 */
export const icalRoutes = (
  app: Hono<AppEnv>,
  runtime: ManagedRuntime.ManagedRuntime<ServerServices, unknown>,
): void => {
  app.get("/ical/:file", (c) => {
    const file = c.req.param("file")
    if (!file.endsWith(".ics")) return notFound()
    return runResponse(
      runtime,
      c,
      "http GET /ical/:file",
      icalFeed(file.slice(0, -".ics".length)).pipe(
        Effect.map(
          (body) =>
            new Response(body, {
              headers: {
                "content-type": "text/calendar; charset=utf-8",
                "cache-control": "private, no-store",
              },
            }),
        ),
        Effect.catchTag("NotFound", () => Effect.succeed(notFound())),
      ),
    )
  })
}
