import { describe, expect, test } from "bun:test"
import { Sessions } from "@audit/application/identity/sessions"
import { Effect, Layer, Logger, ManagedRuntime, References } from "effect"
import { Hono } from "hono"
import type { ApiHandlers } from "../src/presentation/http/contract/handlers.ts"
import { mountApi } from "../src/presentation/http/contract/mount.ts"
import type { AppEnv } from "../src/presentation/http/env.ts"
import { accessLog } from "../src/presentation/http/middleware/access-log.ts"
import { requestId } from "../src/presentation/http/middleware/request-id.ts"
import { icalRoutes } from "../src/presentation/http/routes/ical.ts"
import type { ServerServices } from "../src/presentation/http/services.ts"

const TOKEN = "s3cretTokenValue_abcDEF0123456789"

const env = {
  server: { requestIP: () => ({ address: "127.0.0.1" }), upgrade: () => false },
}

/** Serves the given routes behind the access log and returns every logged `http.url`. */
const loggedUrls = async (paths: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
  const urls: Array<string> = []
  const capture = Logger.make(({ fiber }) => {
    const url = fiber.getRef(References.CurrentLogAnnotations)["http.url"]
    if (typeof url === "string") urls.push(url)
  })
  const sessions = Layer.succeed(Sessions, {
    resolve: () => Effect.die("unused"),
    resolveWithoutRefresh: () => Effect.die("unused"),
    canSignIn: () => Effect.succeed(true),
  })
  const runtime = ManagedRuntime.make(Layer.merge(sessions, Logger.layer([capture])))
  const handlers = new Proxy(
    {},
    {
      get: (_, group: string) =>
        new Proxy(
          {},
          {
            get: (__, endpoint: string) => () =>
              group === "join" && endpoint === "preview"
                ? Effect.succeed({ workspaceName: "Acme", email: "a@example.test", role: "member" })
                : Effect.die(`${group}.${endpoint} not stubbed`),
          },
        ),
    },
  ) as ApiHandlers<never>
  const app = new Hono<AppEnv>()
  app.use(requestId, accessLog(runtime))
  mountApi(app, runtime, handlers)
  // The feed's services are absent, so it dies; only the logged path matters here.
  icalRoutes(app, runtime as unknown as ManagedRuntime.ManagedRuntime<ServerServices, unknown>)
  app.get("*", (c) => c.text("spa"))
  for (const path of paths) await app.request(path, {}, env)
  await runtime.dispose()
  return urls
}

describe("access log", () => {
  test("paths carrying a credential are logged as their route template", async () => {
    const urls = await loggedUrls([`/ical/${TOKEN}.ics`, `/api/join/${TOKEN}`])
    expect(urls).toEqual(["/ical/:file", "/api/join/:token"])
  })

  test("a path answered by a wildcard route is logged with its tokens redacted", async () => {
    const urls = await loggedUrls([`/join/${TOKEN}`])
    expect(urls).toEqual(["/join/:redacted"])
  })
})
