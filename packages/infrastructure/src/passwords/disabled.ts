import { PasswordBreaches } from "@audit/application/admin/passwords"
import { Effect, Layer } from "effect"

/** No breach lookups: every password passes. Used only where the check is turned off. */
export const disabledPasswordBreaches = Layer.succeed(PasswordBreaches, {
  isBreached: () => Effect.succeed(false),
})
