/**
 * The HMAC key of the audit trail. It is generated once, stored sealed under AUDIT_SECRET_KEY, and
 * read on every trail write and verification; rotate-secret re-seals it.
 */
import { Effect, Redacted } from "effect"
import { Secrets } from "./shared/secrets.ts"
import { generateToken } from "./shared/tokens.ts"
import { TrailStore } from "./trail.ts"

export const TRAIL_KEY_PURPOSE = "trail-key"

/** The plaintext trail key. The first call stores a freshly generated key; later calls read it. */
export const loadTrailKey = Effect.gen(function* () {
  const store = yield* TrailStore
  const secrets = yield* Secrets
  let row = yield* store.readKey()
  if (row === undefined) {
    const sealed = yield* secrets.seal(TRAIL_KEY_PURPOSE, generateToken(32))
    // Conditional, so concurrent first writers settle on the one stored key.
    yield* store.storeKeyIfAbsent(sealed)
    row = yield* store.readKey()
  }
  if (row === undefined) {
    return yield* Effect.die(new Error("trail key row is missing"))
  }
  const key = yield* secrets
    .open(TRAIL_KEY_PURPOSE, row)
    .pipe(
      Effect.catchDefect(() =>
        Effect.die(
          new Error(
            "AUDIT_SECRET_KEY does not open the trail key; restore with the original secret",
          ),
        ),
      ),
    )
  return Redacted.value(key)
})
