/** Handlers for the `signup` API group. */
import * as adminSignup from "@audit/application/admin/signup"
import { RequestMeta } from "@audit/application/request"
import { CurrentActor } from "@audit/domain/actor"
import { Effect } from "effect"
import { RateLimiter } from "@audit/application/shared/rate-limiter"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

const systemActor = (reason: string) =>
  Effect.provideService(CurrentActor, { _tag: "system", reason } as const)

export const signupHandlers: GroupHandlers<"signup", ServerServices> = {
  signup: ({ payload }) =>
    Effect.gen(function* () {
      const meta = yield* RequestMeta
      const limiter = yield* RateLimiter
      yield* limiter.check("signup", meta.ip ?? "unknown")
      return yield* adminSignup.signup.execute(payload).pipe(systemActor("signup"))
    }),
}
