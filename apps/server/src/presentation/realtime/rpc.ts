/**
 * Effect RPC over the `/rpc` WebSocket: realtime subscriptions, presence and AI chat. The upgrade
 * runs through Bun's own `server.upgrade`, bridged in `websocket.ts`.
 */
import { AiRpcs } from "@audit/contracts/ai/rpc"
import { RpcAuthentication } from "@audit/contracts/http"
import { RealtimeRpcs } from "@audit/contracts/realtime"
import { CurrentActor } from "@audit/domain/actor"
import { Unauthorized } from "@audit/domain/errors"
import { Context, Effect, Layer, type ManagedRuntime, Schema, type Scope } from "effect"
import { Headers as HttpHeaders, HttpServerRequest, type HttpServerResponse } from "effect/http"
import { RequestMeta, type RequestMetaShape } from "@audit/application/request"
import { RpcSerialization, RpcServer } from "effect/rpc"
import type { Hono } from "hono"
import { AiRpcLive } from "./ai-rpc.ts"
import { RealtimeRpcLive } from "./realtime-rpc.ts"
import { Sessions } from "@audit/application/identity/sessions"
import type { AppEnv } from "../http/env.ts"
import { requestMeta } from "../http/contract/authenticate.ts"
import { upgradeWaiters, withBunUpgrade } from "./websocket.ts"

/** Upgrades the current request to an RPC socket and serves it until it closes. */
export class RpcUpgrade extends Context.Service<
  RpcUpgrade,
  Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    never,
    Scope.Scope | HttpServerRequest.HttpServerRequest
  >
>()("@audit/server/RpcUpgrade") {}

/** One socket protocol for the RPC server, and the upgrade effect that feeds it. */
const rpcProtocolLayer = Layer.effectContext(
  Effect.map(RpcServer.makeProtocolWithHttpEffectWebsocket, ({ protocol, httpEffect }) =>
    Context.make(RpcServer.Protocol, protocol).pipe(Context.add(RpcUpgrade, httpEffect)),
  ),
).pipe(Layer.provide(RpcSerialization.layerJson))

/**
 * Carries where the upgrade request came from (client IP, user agent, request id) to every RPC on
 * the socket, for the audit trail. The RPC server joins a message's own headers after the
 * upgrade's with ", ", and the value is URI-encoded (no commas), so its first entry is always the
 * server's: a client cannot replace it.
 */
const REQUEST_META_HEADER = "x-audit-request-meta"

const StoredRequestMeta = Schema.fromJsonString(
  Schema.Struct({
    ip: Schema.optionalKey(Schema.String),
    userAgent: Schema.optionalKey(Schema.String),
    requestId: Schema.optionalKey(Schema.String),
  }),
)

/** The upgrade request with its origin attached for `RpcAuthenticationLive`. */
export const withRequestMeta = (
  request: HttpServerRequest.HttpServerRequest,
  meta: RequestMetaShape,
): HttpServerRequest.HttpServerRequest =>
  request.modify({
    headers: HttpHeaders.set(
      request.headers,
      REQUEST_META_HEADER,
      encodeURIComponent(Schema.encodeSync(StoredRequestMeta)(meta)),
    ),
  })

const requestMetaOf = (headers: HttpHeaders.Headers): RequestMetaShape => {
  const first = headers[REQUEST_META_HEADER]?.split(",")[0] ?? ""
  try {
    return Schema.decodeSync(StoredRequestMeta)(decodeURIComponent(first))
  } catch {
    return {}
  }
}

export const RpcAuthenticationLive = Layer.effect(
  RpcAuthentication,
  Effect.gen(function* () {
    const sessions = yield* Sessions
    // The cookie travels on the WebSocket upgrade; its headers are merged into every RPC request.
    return RpcAuthentication.of((effect, { headers }) =>
      Effect.gen(function* () {
        const resolved = yield* sessions.resolve(new Headers(headers as Record<string, string>))
        // A session still waiting on its second factor is not authenticated for RPC.
        if (resolved.twoFactorRequired) {
          return yield* new Unauthorized({ message: "Two-factor authentication required" })
        }
        return yield* effect.pipe(
          Effect.provideService(CurrentActor, resolved.actor),
          Effect.provideService(RequestMeta, requestMetaOf(headers)),
        )
      }),
    )
  }),
)

/** The RPC server and its protocol; provides `RpcUpgrade` for the route. */
export const rpcLayer = RpcServer.layer(RealtimeRpcs.merge(AiRpcs)).pipe(
  Layer.provide([RealtimeRpcLive, AiRpcLive, RpcAuthenticationLive]),
  Layer.provideMerge(rpcProtocolLayer),
)

/**
 * `GET /rpc`: answers once the socket is upgraded (Bun ignores the response then), or 426 when the
 * upgrade effect ends first: the request was not a WebSocket handshake.
 */
export const rpcRoute = <R>(
  app: Hono<AppEnv>,
  runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
  upgrade: RpcUpgrade["Service"],
): void => {
  app.get("/rpc", async (c) => {
    const request = withBunUpgrade(
      withRequestMeta(HttpServerRequest.fromWeb(c.req.raw), requestMeta(c)),
      c.env.server,
    )
    const upgraded = new Promise<"upgraded">((resolve) => {
      upgradeWaiters.set(c.req.raw, () => resolve("upgraded"))
    })
    const fiber = runtime.runFork(
      upgrade.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.scoped,
        Effect.annotateLogs({ requestId: c.var.requestId }),
      ),
    )
    const ended = new Promise<"ended">((resolve) => {
      fiber.addObserver(() => resolve("ended"))
    })
    const outcome = await Promise.race([upgraded, ended])
    return outcome === "upgraded"
      ? new Response(null)
      : new Response("Upgrade required", {
          status: 426,
          headers: { "content-type": "text/plain", upgrade: "websocket" },
        })
  })
}
