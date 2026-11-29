import { CurrentActor } from "@audit/domain/actor"
import { Forbidden } from "@audit/domain/errors"
import type { SetupInput } from "@audit/domain/identity/schema"
import { Effect } from "effect"
import { completeSetup } from "./commands.ts"
import { SetupToken } from "./setup-token.ts"

/**
 * Claims the workspace with the one-time setup token. The setup runs as the system, since nobody
 * is signed in yet, and the token is destroyed once it succeeded.
 */
export const completeSetupWithToken = (input: SetupInput) =>
  Effect.gen(function* () {
    const setupToken = yield* SetupToken
    if (!(yield* setupToken.matches(input.token))) {
      return yield* new Forbidden({ action: "workspace.setup", message: "Invalid setup token" })
    }
    yield* completeSetup
      .execute(input)
      .pipe(Effect.provideService(CurrentActor, { _tag: "system", reason: "setup" } as const))
    yield* setupToken.destroy
  })
