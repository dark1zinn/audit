import type { UserId } from "@audit/domain/ids"
import { Context, type Effect } from "effect"

/** The credential session behind a request, as the authentication provider stores it. */
export interface AuthSession {
  readonly sessionId: string
  readonly userId: UserId
  /** Refreshed when the provider extends the session (at most daily). */
  readonly updatedAt: Date
}

export interface AuthSessionLookupShape {
  /**
   * Reads the session the request's cookies carry, or `null` when there is none. With
   * `disableRefresh` the read does not extend the session.
   */
  readonly lookup: (
    headers: Headers,
    options: { readonly disableRefresh: boolean },
  ) => Effect.Effect<AuthSession | null>
}

export class AuthSessionLookup extends Context.Service<AuthSessionLookup, AuthSessionLookupShape>()(
  "@audit/application/AuthSessionLookup",
) {}

export interface PasswordHasherShape {
  /** A hash of the password in the format the authentication provider verifies. */
  readonly hash: (password: string) => Effect.Effect<string>
}

export class PasswordHasher extends Context.Service<PasswordHasher, PasswordHasherShape>()(
  "@audit/application/PasswordHasher",
) {}
