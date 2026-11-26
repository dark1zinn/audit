/** Handlers for the `setup` API group. */
import * as identity from "@audit/application/identity/commands"
import * as identityQueries from "@audit/application/identity/queries"
import { CurrentActor } from "@audit/domain/actor"
import { Forbidden } from "@audit/domain/errors"
import { Effect } from "effect"
import { SetupToken } from "../../../setup-token.ts"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

const systemActor = (reason: string) =>
  Effect.provideService(CurrentActor, { _tag: "system", reason } as const)

export const setupHandlers: GroupHandlers<"setup", ServerServices> = {
  status: () => identityQueries.setupStatus,
  complete: ({ payload }) =>
    Effect.gen(function* () {
      const setupToken = yield* SetupToken
      if (!(yield* setupToken.matches(payload.token))) {
        return yield* new Forbidden({
          action: "workspace.setup",
          message: "Invalid setup token",
        })
      }
      yield* identity.completeSetup.execute(payload).pipe(systemActor("setup"))
      yield* setupToken.destroy
    }),
}
