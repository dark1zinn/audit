import { Cause, Effect, Exit, type ManagedRuntime } from "effect"
import type { Context } from "hono"
import type { AppEnv } from "./env.ts"

/**
 * Runs a route's effect on the server runtime. A defect is logged and answers 500 with no body; the
 * effect is interrupted when the client goes away, which answers 499. A runtime that failed to build
 * answers 500 too.
 */
export const runResponse = async <R>(
  runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
  c: Context<AppEnv>,
  span: string,
  effect: Effect.Effect<Response, never, R>,
): Promise<Response> => {
  const program = effect.pipe(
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
  if (Exit.isSuccess(exit)) return exit.value
  return new Response(null, { status: Cause.hasInterruptsOnly(exit.cause) ? 499 : 500 })
}
