/**
 * Secrets derived from the server secret: seals values kept encrypted at rest (AI provider keys,
 * the VAPID private key, the trail HMAC key).
 */
import { Context, type Effect, type Redacted } from "effect"

export interface Sealed {
  readonly ciphertext: string
  readonly nonce: string
}

export interface SecretsShape {
  /** Encrypts with a key derived from the server secret for `purpose`. */
  readonly seal: (purpose: string, plaintext: string) => Effect.Effect<Sealed>
  readonly open: (purpose: string, sealed: Sealed) => Effect.Effect<Redacted.Redacted<string>>
  /** The same sealing under another server secret, e.g. the previous one during a rotation. */
  readonly withKey: (secret: Redacted.Redacted<string>) => SecretsShape
}

export class Secrets extends Context.Service<Secrets, SecretsShape>()(
  "@audit/application/Secrets",
) {}
