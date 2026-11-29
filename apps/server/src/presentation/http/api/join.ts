/** Handlers for the `join` API group. */
import * as identity from "@audit/application/identity/commands"
import * as identityQueries from "@audit/application/identity/queries"
import { RequestMeta } from "@audit/application/request"
import { CurrentActor } from "@audit/domain/actor"
import { Effect } from "effect"
import { RateLimiter } from "@audit/application/shared/rate-limiter"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

const systemActor = (reason: string) =>
  Effect.provideService(CurrentActor, { _tag: "system", reason } as const)

const limit = Effect.gen(function* () {
  const meta = yield* RequestMeta
  const limiter = yield* RateLimiter
  yield* limiter.check("join", meta.ip ?? "unknown")
})

export const joinHandlers: GroupHandlers<"join", ServerServices> = {
  preview: ({ params }) => limit.pipe(Effect.andThen(identityQueries.previewInvite(params.token))),
  accept: ({ payload }) =>
    Effect.gen(function* () {
      yield* limit
      yield* identity.acceptInvite.execute(payload).pipe(systemActor("invite"))
    }),
}
