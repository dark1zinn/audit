import { describe, expect, test } from "bun:test"
import { AuditApi } from "@audit/contracts/api"
import { Forbidden, Unauthorized } from "@audit/domain/errors"
import type { UserId } from "@audit/domain/ids"
import { Effect, Layer, ManagedRuntime } from "effect"
import { Hono } from "hono"
import { queryRecord } from "../src/presentation/http/contract/codec.ts"
import type { ApiHandlers } from "../src/presentation/http/contract/handlers.ts"
import { mountApi } from "../src/presentation/http/contract/mount.ts"
import { routeTable } from "../src/presentation/http/contract/route-table.ts"
import type { AppEnv } from "../src/presentation/http/env.ts"
import { clientIp } from "../src/presentation/http/middleware/client-ip.ts"
import { requestId } from "../src/presentation/http/middleware/request-id.ts"
import { Sessions } from "@audit/application/identity/sessions"

const userId = "0190a000-0000-7000-8000-000000000001" as UserId
const docId = "0190a000-0000-7000-8000-0000000000d0"

/** A valid cookie is `session=ok`; `session=2fa` still owes its second factor. */
const sessions = Layer.succeed(Sessions, {
  resolve: (headers: Headers) => {
    const cookie = headers.get("cookie")
    if (cookie === "session=ok" || cookie === "session=2fa") {
      return Effect.succeed({
        actor: { _tag: "user", userId, role: "member" } as const,
        twoFactorRequired: cookie === "session=2fa",
      })
    }
    return Effect.fail(new Unauthorized({ message: "Not signed in" }))
  },
  resolveWithoutRefresh: () => Effect.die("unused"),
  canSignIn: () => Effect.succeed(true),
})

type Handler = (request: never) => Effect.Effect<unknown, unknown, never>

const makeApp = (overrides: Record<string, Record<string, Handler>>) => {
  const handlers = new Proxy(
    {},
    {
      get: (_, group: string) =>
        new Proxy(
          {},
          {
            get: (__, endpoint: string) =>
              overrides[group]?.[endpoint] ??
              (() => Effect.die(`${group}.${endpoint} not stubbed`)),
          },
        ),
    },
  ) as ApiHandlers<never>
  const app = new Hono<AppEnv>()
  app.use(requestId, clientIp({ trustProxy: false, trustProxyHops: 1 }))
  mountApi(app, ManagedRuntime.make(sessions), handlers)
  return app
}

const env = {
  server: { requestIP: () => ({ address: "127.0.0.1" }), upgrade: () => false },
}

const get = (app: Hono<AppEnv>, path: string, cookie = "session=ok") =>
  app.request(path, { headers: { cookie } }, env)

describe("contract adapter", () => {
  test("a key repeated in the query string becomes an array", () => {
    expect(queryRecord("http://x/api?a=1&a=2&b=3")).toEqual({ a: ["1", "2"], b: "3" })
  })

  test("query values decode through their schema, dates included", async () => {
    let received: unknown
    const app = makeApp({
      trail: {
        list: (request: { query: unknown }) =>
          Effect.sync(() => {
            received = request.query
            return { events: [], nextBefore: null }
          }),
      },
    })
    const response = await get(app, "/api/trail?from=2024-03-01T00:00:00.000Z&limit=5")
    expect(response.status).toBe(200)
    expect(received).toEqual({ from: new Date("2024-03-01T00:00:00.000Z"), limit: 5 })
  })

  test("a void success answers 204 with no body", async () => {
    const row = routeTable(AuditApi).find(
      (candidate) =>
        candidate.success.status === 204 &&
        candidate.endpoint.params === undefined &&
        candidate.endpoint.payload.size === 0 &&
        candidate.needsAuth,
    )
    if (row === undefined) throw new Error("the contract has no parameterless 204 endpoint")
    const app = makeApp({
      [row.group.identifier]: { [row.endpoint.identifier]: () => Effect.void },
    })
    const response = await app.request(
      row.path,
      { method: row.method, headers: { cookie: "session=ok" } },
      env,
    )
    expect(response.status).toBe(204)
    expect(await response.text()).toBe("")
  })

  test("a text success keeps its content type", async () => {
    const app = makeApp({ docs: { exportMarkdown: () => Effect.succeed("# Title\n") } })
    const response = await get(app, `/api/docs/${docId}/export/md`)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toStartWith("text/markdown")
    expect(await response.text()).toBe("# Title\n")
  })

  test("the Markdown export mode is a decoded query parameter", async () => {
    const app = makeApp({
      docs: {
        exportMarkdown: (request: { readonly query: { readonly mode?: string } }) =>
          Effect.succeed(request.query.mode ?? "default"),
      },
    })
    expect(await (await get(app, `/api/docs/${docId}/export/md?mode=lossless`)).text()).toBe(
      "lossless",
    )
    expect(await (await get(app, `/api/docs/${docId}/export/md`)).text()).toBe("default")
    expect((await get(app, `/api/docs/${docId}/export/md?mode=raw`)).status).toBe(400)
  })

  test("params that do not decode answer 400 with no body", async () => {
    const app = makeApp({ docs: { exportMarkdown: () => Effect.succeed("unreachable") } })
    const response = await get(app, "/api/docs/not-a-uuid/export/md")
    expect(response.status).toBe(400)
    expect(await response.text()).toBe("")
  })

  test("a declared error answers its status with its tagged body", async () => {
    const app = makeApp({
      docs: {
        exportMarkdown: () => Effect.fail(new Forbidden({ action: "doc.read", message: "No" })),
      },
    })
    const response = await get(app, `/api/docs/${docId}/export/md`)
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ _tag: "Forbidden", action: "doc.read", message: "No" })
  })

  test("a defect answers 500 with no body", async () => {
    const app = makeApp({ docs: { exportMarkdown: () => Effect.die(new Error("boom")) } })
    const response = await get(app, `/api/docs/${docId}/export/md`)
    expect(response.status).toBe(500)
    expect(await response.text()).toBe("")
  })

  test("a JSON body over the limit answers 413 without reaching the handler", async () => {
    const app = makeApp({ chat: { createChannel: () => Effect.die("reached") } })
    const name = "x".repeat(17 * 1024 * 1024)
    const response = await app.request(
      "/api/chat/channels",
      {
        method: "POST",
        headers: { cookie: "session=ok", "content-type": "application/json" },
        body: JSON.stringify({ name, kind: "public" }),
      },
      env,
    )
    expect(response.status).toBe(413)
    expect(await response.text()).toBe("")
  })

  test("a request without a session answers 401 before its params are decoded", async () => {
    const app = makeApp({})
    const response = await get(app, "/api/docs/not-a-uuid/export/md", "")
    expect(response.status).toBe(401)
    expect(((await response.json()) as { _tag: string })._tag).toBe("Unauthorized")
  })

  test("a session owing its second factor reaches only the me group", async () => {
    const app = makeApp({
      me: {
        get: () => Effect.die("reached"),
      },
      docs: { exportMarkdown: () => Effect.succeed("unreachable") },
    })
    const refused = await get(app, `/api/docs/${docId}/export/md`, "session=2fa")
    expect(refused.status).toBe(401)
    expect(await refused.json()).toEqual({ _tag: "Unauthorized", message: "two_factor_required" })
    // The me group runs its handler; this one dies, which proves it was reached.
    const allowed = await get(app, "/api/me", "session=2fa")
    expect(allowed.status).toBe(500)
  })
})
