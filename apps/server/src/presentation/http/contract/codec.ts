/**
 * Decodes requests and encodes responses with the schemas the contract stores on each endpoint, the
 * way Effect's own HttpApi server does: a request that does not decode is a 400 with an empty body,
 * a declared error answers its status with its JSON encoding, and anything else is a defect.
 */
import { Unauthorized } from "@audit/contracts/errors"
import { Data, Effect, Schema, SchemaAST } from "effect"
import { HttpApiSchema } from "effect/http-api"
import type { Context } from "hono"
import { JSON_BODY_LIMIT, readLimited } from "../body.ts"
import type { AppEnv } from "../env.ts"
import type { RouteRow } from "./route-table.ts"

/** The request was refused before the handler ran; `response` is sent as it is. */
export class RequestRejected extends Data.TaggedError("RequestRejected")<{
  readonly response: Response
}> {}

const rejected = (status: number, body: string | null = null) =>
  new RequestRejected({
    response:
      body === null
        ? new Response(null, { status })
        : new Response(body, { status, headers: { "content-type": "text/plain" } }),
  })

export interface DecodedRequest {
  readonly params?: unknown
  readonly query?: unknown
  readonly payload?: unknown
}

/** A key seen once maps to its value, a repeated key to every value in order. */
export const queryRecord = (url: string): Record<string, string | Array<string>> => {
  const record: Record<string, string | Array<string>> = {}
  for (const [key, value] of new URL(url).searchParams) {
    const existing = record[key]
    if (existing === undefined) record[key] = value
    else if (typeof existing === "string") record[key] = [existing, value]
    else existing.push(value)
  }
  return record
}

const BODY_METHODS = new Set(["POST", "PUT", "PATCH"])

const mediaType = (header: string | undefined): string =>
  (header ?? "application/json").split(";")[0]?.trim().toLowerCase() ?? ""

/** The contract's schemas need no services to decode or encode. */
const asCodec = (schema: Schema.Top): Schema.Codec<unknown, unknown> =>
  schema as Schema.Codec<unknown, unknown>
const decodeWith = <A>(effect: Effect.Effect<A, Schema.SchemaError>) =>
  Effect.mapError(effect, () => rejected(400))

/** Builds the request decoder for one route; throws at startup on a payload it cannot carry. */
export const makeRequestDecoder = (row: RouteRow) => {
  const name = `${row.group.identifier}.${row.endpoint.identifier}`
  const { params, query, payload } = row.endpoint
  const decodeParams =
    params === undefined ? undefined : Schema.decodeUnknownEffect(asCodec(params))
  const decodeQuery =
    query === undefined
      ? undefined
      : Schema.decodeUnknownEffect(Schema.toCodecArrayFromSingle(asCodec(query)))
  const payloads = new Map<string, (text: string) => Effect.Effect<unknown, RequestRejected>>()
  for (const [contentType, entry] of payload) {
    if (entry.encoding._tag !== "Json") {
      throw new Error(`${name}: ${entry.encoding._tag} payloads are not supported`)
    }
    if (!BODY_METHODS.has(row.method)) {
      throw new Error(`${name}: a ${row.method} endpoint cannot carry a JSON payload`)
    }
    const schemas = entry.schemas as ReadonlyArray<Schema.Top>
    const decode = Schema.decodeUnknownEffect(asCodec(Schema.Union(schemas)))
    // An empty body decodes as `null` when a payload schema encodes from null, as HttpApi does.
    const nullOnEmpty = schemas.some((schema) => SchemaAST.isNull(SchemaAST.toEncoded(schema.ast)))
    payloads.set(contentType, (text) => {
      if (text === "") return decodeWith(decode(nullOnEmpty ? null : undefined))
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return Effect.fail(rejected(400))
      }
      return decodeWith(decode(parsed))
    })
  }

  return (c: Context<AppEnv>): Effect.Effect<DecodedRequest, RequestRejected> =>
    Effect.gen(function* () {
      const request: { params?: unknown; query?: unknown; payload?: unknown } = {}
      if (decodeParams !== undefined)
        request.params = yield* decodeWith(decodeParams(c.req.param()))
      if (decodeQuery !== undefined) {
        request.query = yield* decodeWith(decodeQuery(queryRecord(c.req.url)))
      }
      if (payloads.size > 0) {
        const contentType = mediaType(c.req.header("content-type"))
        const decodePayload = payloads.get(contentType)
        if (decodePayload === undefined) {
          // Names what is accepted; the request's own header is never reflected back.
          return yield* rejected(
            415,
            `Unsupported content-type; expected ${[...payloads.keys()].join(", ")}`,
          )
        }
        const bytes = yield* Effect.promise(() => readLimited(c, JSON_BODY_LIMIT))
        if (bytes === "too-large") return yield* rejected(413)
        const text = new TextDecoder().decode(bytes)
        request.payload = yield* decodePayload(text)
      }
      return request
    })
}

const jsonResponse = (body: unknown, status: number, contentType: string) =>
  Effect.sync(
    () => new Response(JSON.stringify(body), { status, headers: { "content-type": contentType } }),
  )

/** Builds the success encoder for one route; throws at startup on an encoding it cannot send. */
export const makeSuccessEncoder = (row: RouteRow) => {
  const { status, schema } = row.success
  if (HttpApiSchema.isNoContent(schema.ast)) {
    return (_value: unknown): Effect.Effect<Response> =>
      Effect.succeed(new Response(null, { status }))
  }
  const encoding = HttpApiSchema.getResponseEncodingSchema(schema)
  if (encoding._tag !== "Json" && encoding._tag !== "Text") {
    throw new Error(
      `${row.group.identifier}.${row.endpoint.identifier}: ${encoding._tag} responses are not supported`,
    )
  }
  const encode = Schema.encodeUnknownEffect(asCodec(schema))
  return (value: unknown): Effect.Effect<Response> =>
    encode(value).pipe(
      Effect.orDie,
      Effect.flatMap((encoded) => {
        if (encoding._tag === "Text") {
          return Effect.succeed(
            new Response(encoded as string, {
              status,
              headers: { "content-type": encoding.contentType },
            }),
          )
        }
        if (encoded === undefined) return Effect.succeed(new Response(null, { status }))
        return jsonResponse(encoded, status, encoding.contentType)
      }),
    )
}

/**
 * Builds the error encoder for one route: the declared error the value is an instance of, plus the
 * authentication middleware's `Unauthorized`. An undeclared error is a defect.
 */
export const makeErrorEncoder = (row: RouteRow) => {
  const declared = row.needsAuth
    ? [...row.errors, { status: 401, schema: Unauthorized as Schema.Top }]
    : row.errors
  const entries = declared.map(({ status, schema }) => ({
    status,
    is: Schema.is(schema),
    encode: Schema.encodeUnknownEffect(asCodec(schema)),
    contentType: HttpApiSchema.getResponseEncodingSchema(schema).contentType,
  }))
  return (error: unknown): Effect.Effect<Response> => {
    const entry = entries.find((candidate) => candidate.is(error))
    if (entry === undefined) return Effect.die(error)
    return entry.encode(error).pipe(
      Effect.orDie,
      Effect.flatMap((encoded) => jsonResponse(encoded, entry.status, entry.contentType)),
    )
  }
}
