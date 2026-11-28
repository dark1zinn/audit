/**
 * Re-encrypts every value sealed under the previous AUDIT_SECRET_KEY with the current one: AI
 * provider keys (purpose `ai-key`), the trail HMAC key, the workspace VAPID private key (purpose
 * `vapid`) and Better Auth's TOTP secrets and backup codes. One command, so one transaction:
 * either every sealed value moves to the new key or none does.
 */
import { ValidationError } from "@audit/domain/errors"
import { CurrentActor } from "@audit/domain/actor"
import { type Sealed, Secrets, type SecretsShape } from "../shared/secrets.ts"
import { Effect, Redacted, Schema } from "effect"
import * as Command from "../command.ts"
import { record } from "../trail.ts"
import { TRAIL_KEY_PURPOSE } from "../trail-key.ts"
import { AuthCipher, type AuthCipherShape } from "../identity/ports.ts"
import { AdminReads, AdminStore } from "./ports.ts"

const AI_KEY_PURPOSE = "ai-key"
const VAPID_PURPOSE = "vapid"

const requireSystem = Effect.gen(function* () {
  const actor = yield* CurrentActor
  if (actor._tag !== "system") {
    return yield* new ValidationError({ message: "Secret rotation runs from the server CLI only" })
  }
})

/** Opens with the old key and reseals with the current one; a wrong old key fails clearly. */
const reseal = (
  old: SecretsShape,
  current: SecretsShape,
  purpose: string,
  sealed: Sealed,
  what: string,
) =>
  Effect.gen(function* () {
    const plaintext = yield* old.open(purpose, sealed).pipe(
      Effect.catchDefect(() =>
        Effect.fail(
          new ValidationError({
            message: `Could not open the ${what} with the previous secret; check the previous key`,
          }),
        ),
      ),
    )
    return yield* current.seal(purpose, Redacted.value(plaintext))
  })

/** Decrypts a 2FA value with the old secret and encrypts it with the current one. */
const reencrypt = (old: AuthCipherShape, current: AuthCipherShape, ciphertext: string) =>
  Effect.gen(function* () {
    const plaintext = yield* old.decrypt(ciphertext).pipe(
      Effect.catchDefect(() =>
        Effect.fail(
          new ValidationError({
            message:
              "Could not open a two-factor secret with the previous secret; check the previous key",
          }),
        ),
      ),
    )
    return yield* current.encrypt(plaintext)
  })

/** Rotates every sealed value from `previous` to the current AUDIT_SECRET_KEY. */
export const rotateSecrets = (previous: Redacted.Redacted<string>) =>
  Command.make("secrets.rotate", {
    input: Schema.Struct({}),
    output: Schema.Struct({
      aiKeys: Schema.Number,
      vapid: Schema.Boolean,
      twoFactor: Schema.Number,
    }),
    authorize: () => requireSystem,
    run: () =>
      Effect.gen(function* () {
        const store = yield* AdminStore
        const reads = yield* AdminReads
        const current = yield* Secrets
        const authCurrent = yield* AuthCipher
        const old = current.withKey(previous)

        const keys = yield* store.listSealedAiKeys()
        for (const key of keys) {
          const sealed = yield* reseal(
            old,
            current,
            AI_KEY_PURPOSE,
            { ciphertext: key.ciphertext ?? "", nonce: key.nonce ?? "" },
            "AI provider key",
          )
          yield* store.updateAiKey(key.id, sealed)
        }

        // The trail HMAC key is sealed like the other values; a null key is generated later under
        // the current secret, so there is nothing to move.
        const trailKeyRow = yield* store.findTrailKey()
        if (trailKeyRow?.ciphertext != null && trailKeyRow.nonce != null) {
          const sealed = yield* reseal(
            old,
            current,
            TRAIL_KEY_PURPOSE,
            { ciphertext: trailKeyRow.ciphertext, nonce: trailKeyRow.nonce },
            "trail key",
          )
          yield* store.updateTrailKey(sealed)
        }

        const row = yield* reads.findWorkspace()
        const stored = (
          row?.settings as
            | { readonly vapid?: { readonly publicKey: string; readonly sealed: Sealed } }
            | undefined
        )?.vapid
        let vapid = false
        if (stored !== undefined) {
          const sealed = yield* reseal(
            old,
            current,
            VAPID_PURPOSE,
            stored.sealed,
            "VAPID private key",
          )
          const value = { publicKey: stored.publicKey, sealed }
          yield* store.updateVapid(value)
          vapid = true
        }

        // Better Auth encrypts TOTP secrets and backup codes under the server secret too; left
        // behind, every 2FA user would be locked out after the rotation.
        const authOld = authCurrent.withKey(previous)
        const twoFactors = yield* store.lockTwoFactorSecrets()
        for (const enrolled of twoFactors) {
          const secret = yield* reencrypt(authOld, authCurrent, enrolled.secret)
          const backupCodes = yield* reencrypt(authOld, authCurrent, enrolled.backupCodes)
          yield* store.updateTwoFactorSecrets(enrolled.id, { secret, backupCodes })
        }

        yield* record({
          action: "secret.rotated",
          details: { aiKeys: keys.length, vapid, twoFactor: twoFactors.length },
        })
        return { aiKeys: keys.length, vapid, twoFactor: twoFactors.length }
      }),
  })
