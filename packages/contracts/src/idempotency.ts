/**
 * The optional `Idempotency-Key` request header on writes. A signed-in client that retries a write
 * with the same key within 24 h gets the first call's result instead of running it again; the same
 * key with a different request answers 422 `ValidationError`. GET requests ignore it.
 */
import type { OpenApi } from "effect/http-api"

export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key"

/** 1 to 255 visible ASCII characters; anything else is a 400. */
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]{1,255}$/

const WRITE_METHODS = ["post", "put", "patch", "delete"] as const

const HEADER_PARAMETER: OpenApi.OpenAPISpecParameter = {
  name: IDEMPOTENCY_KEY_HEADER,
  in: "header",
  required: false,
  description:
    "Makes a signed-in retry safe: for 24 h the same key returns the first result instead of running again. Reusing it for a different request answers 422.",
  schema: { type: "string", minLength: 1, maxLength: 255, pattern: "^[\\x21-\\x7E]+$" },
}

/** OpenAPI transform, annotated on the whole API, documenting the header on every write. */
export const documentIdempotencyKey = (input: Record<string, unknown>): Record<string, unknown> => {
  // An API-level `OpenApi.Transform` receives the generated document.
  const spec = input as unknown as OpenApi.OpenAPISpec
  for (const item of Object.values(spec.paths)) {
    for (const method of WRITE_METHODS) {
      const operation = item[method]
      if (operation !== undefined)
        operation.parameters = [...operation.parameters, HEADER_PARAMETER]
    }
  }
  return input
}
