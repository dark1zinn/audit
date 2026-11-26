/**
 * Breached-password policy: a password chosen by a person is checked against a breach corpus when
 * the workspace turned the check on.
 */
import { workspace } from "@audit/db/schema"
import { ValidationError } from "@audit/domain/errors"
import { defaultWorkspaceSettings, type WorkspaceSettings } from "@audit/domain/identity/schema"
import { Db } from "@audit/infrastructure/database"
import { Context, Effect } from "effect"

export interface PasswordBreachesShape {
  /** Whether the password appears in a breach corpus; an unavailable lookup fails closed. */
  readonly isBreached: (password: string) => Effect.Effect<boolean, ValidationError>
}

export class PasswordBreaches extends Context.Service<PasswordBreaches, PasswordBreachesShape>()(
  "@audit/application/PasswordBreaches",
) {}

/** Rejects a password that appears in a breach corpus, when the workspace turned the check on. */
export const assertNotBreached = (password: string, enabled: boolean) =>
  Effect.gen(function* () {
    if (!enabled) return
    const breaches = yield* PasswordBreaches
    const breached = yield* breaches.isBreached(password)
    if (breached) {
      return yield* new ValidationError({
        message: "This password appears in a known data breach. Choose another.",
        field: "password",
      })
    }
  })

/**
 * Applies the workspace's breached-password setting to a password chosen by a person (sign-up,
 * change, reset). The auth hook and the sign-up command both use this.
 */
export const assertPasswordAllowed = (password: string) =>
  Effect.gen(function* () {
    const db = yield* Db
    const [row] = yield* db
      .select({ settings: workspace.settings })
      .from(workspace)
      .pipe(Effect.orDie)
    const settings: WorkspaceSettings = {
      ...defaultWorkspaceSettings,
      ...(row?.settings as Partial<WorkspaceSettings> | undefined),
    }
    yield* assertNotBreached(password, settings.breachedPasswordCheck === true)
  })
