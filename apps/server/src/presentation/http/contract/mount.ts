/**
 * Serves `AuditApi` through Hono: one route per endpoint, each running authentication, decoding and
 * its handler as one effect on the server runtime.
 */
import { RequestMeta } from "@audit/application/request"
import { AuditApi } from "@audit/contracts/api"
import { CurrentActor } from "@audit/domain/actor"
import { Cause, Effect, Exit, type ManagedRuntime } from "effect"
import type { Hono } from "hono"
import type { Sessions } from "../../../sessions.ts"
import type { AppEnv } from "../env.ts"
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
  runtime: ManagedRuntime.ManagedRuntime<R | Sessions, never>,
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

    app.on(row.method, row.path, async (c) => {
      const program = Effect.gen(function* () {
        const meta = requestMeta(c)
        const actor = row.needsAuth
          ? yield* authenticate(row.group.identifier, c.req.raw.headers)
          : undefined
        const request = yield* decode(c)
        const run = handler(request).pipe(Effect.provideService(RequestMeta, meta))
        const value = yield* actor === undefined
          ? run
          : run.pipe(Effect.provideService(CurrentActor, actor))
        return yield* encodeSuccess(value)
      }).pipe(
        Effect.catch((error) =>
          error instanceof RequestRejected ? Effect.succeed(error.response) : encodeError(error),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logError("Unhandled HTTP failure", Cause.pretty(cause)).pipe(
                Effect.as(new Response(null, { status: 500 })),
              ),
        ),
        Effect.withSpan(span, { kind: "server" }),
        Effect.annotateLogs({ requestId: c.var.requestId }),
      )
      const exit = await runtime.runPromiseExit(program, { signal: c.req.raw.signal })
      // Only an interruption is left: the client went away before the response was ready.
      return Exit.isSuccess(exit) ? exit.value : new Response(null, { status: 499 })
    })
  }
}
