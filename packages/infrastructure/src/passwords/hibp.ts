/**
 * Breached-password lookup over the Have I Been Pwned range API. Only the first five hex characters
 * of the SHA-1 leave the server (k-anonymity). Lookups fail closed: an unreachable service rejects.
 */
import { PasswordBreaches } from "@audit/application/admin/passwords"
import { ValidationError } from "@audit/domain/errors"
import { createHash } from "node:crypto"
import { Data, Effect, Layer } from "effect"

const RANGE_URL = "https://api.pwnedpasswords.com/range/"

/** The range API answered with a non-success status. */
class BreachLookupFailed extends Data.TaggedError("BreachLookupFailed")<{
  readonly status: number
}> {}

export const hibpPasswordBreaches = Layer.succeed(PasswordBreaches, {
  isBreached: (password: string) => {
    const digest = createHash("sha1").update(password).digest("hex").toUpperCase()
    const prefix = digest.slice(0, 5)
    const suffix = digest.slice(5)
    return Effect.tryPromise({
      try: async () => {
        const response = await fetch(`${RANGE_URL}${prefix}`, {
          headers: { "Add-Padding": "true" },
        })
        if (!response.ok) throw new BreachLookupFailed({ status: response.status })
        const body = await response.text()
        return body.split("\n").some((line) => line.split(":")[0]?.trim() === suffix)
      },
      catch: () =>
        new ValidationError({
          message: "Could not check the password right now. Try again shortly.",
          field: "password",
        }),
    })
  },
})
