import { expect, test } from "bun:test"
import { Sessions } from "@audit/application/identity/sessions"
import { RequestMeta } from "@audit/application/request"
import { RpcAuthentication } from "@audit/contracts/http"
import { Effect, Layer } from "effect"
import { Headers, HttpServerRequest } from "effect/http"
import { RpcAuthenticationLive, withRequestMeta } from "../src/presentation/realtime/rpc.ts"

const signedIn = Layer.succeed(Sessions, {
  resolve: () =>
    Effect.succeed({
      twoFactorRequired: false,
      actor: { _tag: "user", userId: Bun.randomUUIDv7(), role: "member" },
    }),
} as never)

test("RPCs on a socket carry the upgrade request's origin, and a client cannot replace it", async () => {
  const origin = {
    ip: "203.0.113.7",
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)",
    requestId: "req-upgrade-1",
  }
  const upgrade = withRequestMeta(
    HttpServerRequest.fromWeb(
      new Request("http://localhost/rpc", { headers: { cookie: "session=abc" } }),
    ),
    origin,
  )
  // The RPC server appends each message's own headers after the upgrade's; this client also sends
  // a forged origin.
  const forged = encodeURIComponent(JSON.stringify({ ip: "198.51.100.66", requestId: "forged" }))
  const headers = Headers.fromInput(
    Object.entries(upgrade.headers).concat([["x-audit-request-meta", forged]]),
  )
  const seen: unknown = await Effect.runPromise(
    Effect.gen(function* () {
      const middleware = yield* RpcAuthentication
      const readMeta = Effect.gen(function* () {
        return yield* RequestMeta
      })
      return yield* middleware(readMeta as never, { headers } as never)
    }).pipe(
      Effect.scoped,
      Effect.provide(RpcAuthenticationLive.pipe(Layer.provide(signedIn))),
    ) as Effect.Effect<unknown>,
  )
  expect(seen).toEqual(origin)
})
