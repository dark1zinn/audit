/**
 * Password hashing with Bun's argon2id, the format Better Auth verifies sign-ins against.
 */
import { PasswordHasher } from "@audit/application/identity/ports"
import { Effect, Layer } from "effect"

export const hashPassword = (password: string): Promise<string> =>
  Bun.password.hash(password, { algorithm: "argon2id" })

export const verifyPassword = (password: string, hash: string): Promise<boolean> =>
  Bun.password.verify(password, hash)

export const argon2PasswordHasher = Layer.succeed(PasswordHasher, {
  hash: (password) => Effect.promise(() => hashPassword(password)),
})
