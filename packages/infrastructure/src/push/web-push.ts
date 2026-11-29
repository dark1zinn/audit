/**
 * Web Push transport: RFC 8291 aes128gcm payload encryption and RFC 8292 VAPID (ES256) signing,
 * both with WebCrypto. The HTTP call is injected so tests can stub the boundary.
 */
import {
  type PushOutcome,
  type PushSubscription,
  PushTransport,
} from "@audit/application/notifications/push"
import { Effect, Layer } from "effect"
import {
  type Resolve,
  hostAddresses,
  isLocalName,
  isPublicAddress,
  normalizeHost,
  resolveHost,
} from "../address.ts"
import { pinnedFetch } from "../pinned-fetch.ts"

export interface VapidConfig {
  readonly publicKey: string
  readonly privateKey: string
  readonly subject: string
}

/** Sends one push request to `url`, connecting to `address` (the one the endpoint check accepted). */
export type PostFn = (url: string, init: RequestInit, address: string) => Promise<Response>

/** How long one push request may take before it counts as failed. */
export const PUSH_TIMEOUT_MS = 10_000

/**
 * The real HTTP call, abandoned after `timeoutMs` so an endpoint that never answers cannot hold a
 * delivery worker. It connects to the checked address instead of resolving the host again, so DNS
 * cannot move it onto a private address after the check. Redirects are not followed: a 3xx counts
 * as failed, as only the original host was checked.
 */
export const postPushWithin =
  (timeoutMs: number): PostFn =>
  (url, init, address) =>
    pinnedFetch(address)(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })

export const postPush: PostFn = postPushWithin(PUSH_TIMEOUT_MS)

/**
 * Web Push over HTTP. `vapid` resolves the keys once, on first use (see `vapid.ts`); `post` is the
 * HTTP boundary, injected so tests can stub it.
 */
export const webPushTransport = <R>(
  vapid: Effect.Effect<VapidConfig, never, R>,
  post: PostFn = postPush,
  resolve: Resolve = resolveHost,
) =>
  Layer.effect(
    PushTransport,
    Effect.gen(function* () {
      const context = yield* Effect.context<R>()
      const keys = yield* Effect.cached(Effect.provideContext(vapid, context))
      return {
        publicKey: keys.pipe(Effect.map((config) => config.publicKey)),
        allowsEndpoint: (endpoint) =>
          Effect.promise(() => endpointAllowed(endpoint, resolve).catch(() => false)),
        send: (subscription, message) =>
          keys.pipe(
            Effect.flatMap((config) =>
              Effect.promise(() => deliver(config, post, resolve, subscription, message)),
            ),
          ),
      }
    }),
  )

/**
 * The address a push endpoint is sent to, or null when it may not receive a push. The endpoint
 * must be https on the default port 443. A host name must resolve, and every address it resolves
 * to must be public; the first one is used. `localhost` names are refused without a lookup.
 */
const endpointAddress = async (endpoint: string, resolve: Resolve): Promise<string | null> => {
  const url = new URL(endpoint)
  if (url.protocol !== "https:" || url.port !== "") return null
  const host = normalizeHost(url.hostname)
  if (isLocalName(host)) return null
  const addresses = await hostAddresses(host, resolve)
  return addresses.length > 0 && addresses.every(isPublicAddress) ? addresses[0]! : null
}

/** Whether a push endpoint may receive a push (see `endpointAddress`). */
export const endpointAllowed = async (endpoint: string, resolve: Resolve): Promise<boolean> =>
  (await endpointAddress(endpoint, resolve)) !== null

const deliver = async (
  vapid: VapidConfig,
  post: PostFn,
  resolve: Resolve,
  subscription: PushSubscription,
  message: string,
): Promise<PushOutcome> => {
  try {
    // Checked again here, after the subscription was stored: the host may now resolve elsewhere.
    // The request then goes to the address this check accepted, never to a fresh lookup.
    const address = await endpointAddress(subscription.endpoint, resolve)
    if (address === null) return "failed"
    const body = await encryptPayload(subscription, new TextEncoder().encode(message))
    const jwt = await vapidToken(vapid, new URL(subscription.endpoint).origin)
    const response = await post(
      subscription.endpoint,
      {
        method: "POST",
        headers: {
          Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: "86400",
        },
        body,
      },
      address,
    )
    if (response.status === 404 || response.status === 410) return "gone"
    return response.ok ? "delivered" : "failed"
  } catch {
    return "failed"
  }
}

const enc = new TextEncoder()

const fromBase64Url = (value: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.from(value, "base64url"))

const toBase64Url = (bytes: ArrayBuffer | Uint8Array): string =>
  Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString("base64url")

const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const hkdf = (
  salt: Uint8Array<ArrayBuffer>,
  ikm: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  bits: number,
): Promise<ArrayBuffer> =>
  crypto.subtle
    .importKey("raw", ikm, "HKDF", false, ["deriveBits"])
    .then((key) =>
      crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bits),
    )

/** RFC 8291: encrypt one payload for a subscription as a single aes128gcm record. */
const encryptPayload = async (
  subscription: PushSubscription,
  plaintext: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> => {
  const uaPublic = fromBase64Url(subscription.p256dh)
  const authSecret = fromBase64Url(subscription.auth)
  const ephemeral = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey))
  const receiver = await crypto.subtle.importKey(
    "raw",
    uaPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  )
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: receiver },
    ephemeral.privateKey,
    256,
  )
  const keyInfo = concat(enc.encode("WebPush: info\0"), uaPublic, asPublic)
  const ikm = new Uint8Array(await hkdf(authSecret, new Uint8Array(shared), keyInfo, 256))
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const cek = new Uint8Array(
    await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 128),
  )
  const nonce = new Uint8Array(await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 96))
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"])
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      key,
      concat(plaintext, new Uint8Array([2])),
    ),
  )
  const recordSize = new Uint8Array([0, 0, 16, 0])
  return concat(salt, recordSize, new Uint8Array([asPublic.length]), asPublic, sealed)
}

/** RFC 8292: an ES256 JWT for the push service origin, signed with the VAPID private key. */
const vapidToken = async (vapid: VapidConfig, audience: string): Promise<string> => {
  const publicBytes = fromBase64Url(vapid.publicKey)
  const header = toBase64Url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })))
  const payload = toBase64Url(
    enc.encode(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
        sub: vapid.subject,
      }),
    ),
  )
  const key = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      x: toBase64Url(publicBytes.slice(1, 33)),
      y: toBase64Url(publicBytes.slice(33, 65)),
      d: vapid.privateKey,
      ext: true,
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  )
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    enc.encode(`${header}.${payload}`),
  )
  return `${header}.${payload}.${toBase64Url(signature)}`
}
