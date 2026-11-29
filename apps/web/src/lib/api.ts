import { AuditApi } from "@audit/contracts/api"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"

/** Client for the `/api` HTTP surface, typed from the shared `AuditApi` definition. */
const makeClient = () => HttpApiClient.make(AuditApi, { baseUrl: window.location.origin })

export type ApiClient = Effect.Success<ReturnType<typeof makeClient>>

/**
 * Effect's default `Fetch` is `globalThis.fetch` as first seen by any Effect HTTP client in the
 * process, cached for good. Reading it at call time instead keeps the client on the page's current
 * `fetch`, whichever code touched Effect's client first (in tests: other packages' suites).
 */
// The cast only drops Bun's `fetch.preconnect`, which the type carries and Effect never calls.
const currentFetch = ((input, init) => globalThis.fetch(input, init)) as typeof globalThis.fetch

const fetchLayer = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.Fetch, currentFetch)),
)

/** Promise-shaped failure. `_tag` is the typed domain error tag, or the transport error tag. */
export class ApiError extends Error {
  readonly _tag: string
  readonly detail: unknown

  constructor(tag: string, detail: unknown) {
    super(tag)
    this._tag = tag
    this.detail = detail
    this.name = "ApiError"
  }
}

const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
    ? error._tag
    : "UnknownError"

/**
 * Runs one API call and resolves with its value. Typed errors reject with `ApiError`, keeping
 * their `_tag` so callers (TanStack Query, forms) can branch on them.
 */
export const callApi = <A>(call: (client: ApiClient) => Effect.Effect<A, unknown>): Promise<A> =>
  Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap(call),
      Effect.provide(fetchLayer),
      Effect.scoped,
      Effect.match({
        onSuccess: (value) => ({ ok: true as const, value }),
        onFailure: (error) => ({ ok: false as const, error }),
      }),
    ),
  ).then((result) => {
    if (result.ok) return result.value
    throw new ApiError(tagOf(result.error), result.error)
  })
