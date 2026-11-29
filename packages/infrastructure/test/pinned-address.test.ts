import { afterAll, beforeAll, expect, test } from "bun:test"
import { PushTransport } from "@audit/application/notifications/push"
import { guardedHttp } from "@audit/infrastructure/ai/provider"
import { outboundHttp } from "@audit/infrastructure/http"
import {
  endpointAllowed,
  type PostFn,
  postPush,
  webPushTransport,
} from "@audit/infrastructure/push/web-push"
import { Effect } from "effect"
import * as HttpClient from "effect/http/HttpClient"

/** A local server standing in for a remote host; it reports the Host header it was sent. */
let server: Bun.Server<undefined>
const seenHosts: string[] = []

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      seenHosts.push(request.headers.get("host") ?? "")
      return new Response("{}", { status: 201 })
    },
  })
})

afterAll(() => server.stop(true))

test("a push connects to the checked address, not to a fresh lookup of its host", async () => {
  // `.invalid` never resolves: the request only arrives if it goes to the given address.
  const host = `push.invalid:${server.port}`
  const response = await postPush(
    `http://${host}/push`,
    { method: "POST", body: new Uint8Array([1]) },
    "127.0.0.1",
  )
  expect(response.status).toBe(201)
  expect(seenHosts.at(-1)).toBe(host)
})

test("a push goes to the address its check accepted even if DNS answers differently later", async () => {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ])
  const vapid = {
    publicKey: Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString(
      "base64url",
    ),
    privateKey: (await crypto.subtle.exportKey("jwk", keys.privateKey)).d!,
    subject: "mailto:ops@example.test",
  }
  const receiver = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])
  const subscription = {
    endpoint: "https://push.example.test/sub",
    p256dh: Buffer.from(await crypto.subtle.exportKey("raw", receiver.publicKey)).toString(
      "base64url",
    ),
    auth: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url"),
  }
  // Rebinding: the first answer is public, every later one points inside the network.
  let lookups = 0
  const resolve = async () => (lookups++ === 0 ? ["203.0.113.10"] : ["10.0.0.5"])
  const addresses: string[] = []
  const post: PostFn = async (_url, _init, address) => {
    addresses.push(address)
    return new Response(null, { status: 201 })
  }
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const push = yield* PushTransport
      return yield* push.send(subscription, "hello")
    }).pipe(Effect.provide(webPushTransport(Effect.succeed(vapid), post, resolve))),
  )
  expect(outcome).toBe("delivered")
  expect(addresses).toEqual(["203.0.113.10"])
})

test("push endpoints must use https on port 443", async () => {
  const resolve = async () => ["203.0.113.10"]
  expect(await endpointAllowed("https://push.example.test/sub", resolve)).toBe(true)
  expect(await endpointAllowed("https://push.example.test:443/sub", resolve)).toBe(true)
  expect(await endpointAllowed("https://push.example.test:8443/sub", resolve)).toBe(false)
  expect(await endpointAllowed("http://push.example.test/sub", resolve)).toBe(false)
})

test("an AI provider request connects to the address its check accepted", async () => {
  const host = `models.invalid:${server.port}`
  const status = await Effect.runPromise(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      const guarded = guardedHttp(http, {
        allowPrivate: true,
        resolve: async () => ["127.0.0.1"],
      })
      const response = yield* guarded.post(`http://${host}/v1/chat/completions`)
      return response.status
    }).pipe(Effect.provide(outboundHttp)),
  )
  expect(status).toBe(201)
  expect(seenHosts.at(-1)).toBe(host)
})
