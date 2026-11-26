/**
 * Better Auth's at-rest encryption (XChaCha20-Poly1305 under SHA-256 of the secret, hex), which it
 * uses for TOTP secrets and backup codes. `makeAuth` passes the server secret as a plain string, so
 * values carry no version envelope.
 */
import { AuthCipher, type AuthCipherShape } from "@audit/application/identity/ports"
import { AppConfig } from "@audit/application/shared/config"
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto"
import { Effect, Layer, Redacted } from "effect"

export const makeAuthCipher = (secret: Redacted.Redacted<string>): AuthCipherShape => ({
  encrypt: (plaintext) =>
    Effect.promise(() => symmetricEncrypt({ key: Redacted.value(secret), data: plaintext })),
  decrypt: (ciphertext) =>
    Effect.promise(() => symmetricDecrypt({ key: Redacted.value(secret), data: ciphertext })),
  withKey: makeAuthCipher,
})

export const authCipherLayer = Layer.effect(
  AuthCipher,
  Effect.gen(function* () {
    const config = yield* AppConfig
    return makeAuthCipher(config.secretKey)
  }),
)
