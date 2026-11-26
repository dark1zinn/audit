/**
 * Serves `AuditApi` through Hono: one route per endpoint, each running authentication, decoding and
 * its handler as one effect on the server runtime.
 */
import { RequestMeta } from "@audit/application/request"
import { AuditApi } from "@audit/contracts/api"
import { CurrentActor } from "@audit/domain/actor"
import { Effect, type ManagedRuntime } from "effect"
import type { Hono } from "hono"
import type { Sessions } from "@audit/application/identity/sessions"
import type { AppEnv } from "../env.ts"
import { runResponse } from "../run.ts"
import { authenticate, requestMeta } from "./authenticate.ts"
import {
  makeErrorEncoder,
  makeRequestDecoder,
  makeSuccessEncoder,
  RequestRejected,
} from "./codec.ts"
import type { ApiHandlers } from "./handlers.ts"
import { routeTable } from "./route-table.ts"

type AnyHandler<R> = (request: object) => Effect.Effect<unknown, unknown, R>

export const mountApi = <R>(
  app: Hono<AppEnv>,
  runtime: ManagedRuntime.ManagedRuntime<R | Sessions, unknown>,
  handlers: ApiHandlers<R>,
): void => {
  for (const row of routeTable(AuditApi)) {
    const groupHandlers = (handlers as unknown as Record<string, Record<string, AnyHandler<R>>>)[
      row.group.identifier
    ]
    const handler = groupHandlers?.[row.endpoint.identifier]
    if (handler === undefined) {
      throw new Error(`No handler for ${row.group.identifier}.${row.endpoint.identifier}`)
    }
    const decode = makeRequestDecoder(row)
    const encodeSuccess = makeSuccessEncoder(row)
    const encodeError = makeErrorEncoder(row)
    const span = `http ${row.method} ${row.path}`

    app.on(row.method, row.path, (c) =>
      runResponse(
        runtime,
        c,
        span,
        Effect.gen(function* () {
          const actor = row.needsAuth
            ? yield* authenticate(row.group.identifier, c.req.raw.headers)
            : undefined
          const request = yield* decode(c)
          const run = handler(request).pipe(Effect.provideService(RequestMeta, requestMeta(c)))
          const value = yield* actor === undefined
            ? run
            : run.pipe(Effect.provideService(CurrentActor, actor))
          return yield* encodeSuccess(value)
        }).pipe(
          Effect.catch((error) =>
            error instanceof RequestRejected ? Effect.succeed(error.response) : encodeError(error),
          ),
        ),
      ),
    )
  }
}
