/**
 * Turns a Better Auth session cookie into the `CurrentActor`, enforcing membership, deactivation,
 * the idle timeout and the workspace 2FA policy.
 */
import type { Actor } from "@audit/domain/actor"
import { Unauthorized } from "@audit/domain/errors"
import { defaultWorkspaceSettings, type WorkspaceSettings } from "@audit/domain/identity/schema"
import type { UserId } from "@audit/domain/ids"
import { Context, Effect, Layer } from "effect"
import { AuthSessionLookup, IdentityReads, IdentityStore } from "./ports.ts"

export interface ResolvedSession {
  readonly actor: Extract<Actor, { _tag: "user" }>
  /** The workspace requires 2FA for this person and they have not enrolled yet. */
  readonly twoFactorRequired: boolean
}

export interface SessionsShape {
  readonly resolve: (headers: Headers) => Effect.Effect<ResolvedSession, Unauthorized>
  /**
   * Same checks as `resolve`, but the read does not extend the session. Background rechecks use it
   * so an idle socket cannot keep its session alive past the idle timeout.
   */
  readonly resolveWithoutRefresh: (headers: Headers) => Effect.Effect<ResolvedSession, Unauthorized>
  /** Whether a user may be given a session at all. */
  readonly canSignIn: (userId: UserId) => Effect.Effect<boolean>
}

export class Sessions extends Context.Service<Sessions, SessionsShape>()(
  "@audit/application/Sessions",
) {}

const DAY_MS = 86_400_000
/** Activity is written at most this often per session; the idle timeout is counted in days. */
const TOUCH_INTERVAL_MS = 3_600_000

export const sessionsLayer = Layer.effect(
  Sessions,
  Effect.gen(function* () {
    const reads = yield* IdentityReads
    const store = yield* IdentityStore
    const auth = yield* AuthSessionLookup

    const member = reads.findSessionMember

    const settings = Effect.map(reads.findWorkspaceSettings(), (stored): WorkspaceSettings => ({
      ...defaultWorkspaceSettings,
      ...(stored as Partial<WorkspaceSettings> | undefined),
    }))

    const unauthorized = (message: string) => Effect.fail(new Unauthorized({ message }))

    const lookup = (headers: Headers, refresh: boolean) =>
      Effect.gen(function* () {
        const found = yield* auth.lookup(headers)
        if (found === null) return yield* unauthorized("Not signed in")
        const userId = found.userId
        const row = yield* member(userId)
        if (row === undefined || row.deactivatedAt !== null) {
          return yield* unauthorized("This account is not active in the workspace")
        }
        const policy = yield* settings
        // `updatedAt` is the last recorded use. Both the rolling lifetime and the idle timeout count
        // from it; the shorter one applies. It is checked before the use is recorded, so a session
        // past either limit cannot be revived by reading it.
        const lifetimeDays = Math.min(policy.sessionDays, policy.idleDays)
        const idleMs = Date.now() - found.updatedAt.getTime()
        if (idleMs > lifetimeDays * DAY_MS) {
          yield* store.deleteSession(found.sessionId)
          return yield* unauthorized("The session expired after inactivity")
        }
        if (refresh && idleMs > TOUCH_INTERVAL_MS) yield* store.touchSession(found.sessionId)
        const needsTwoFactor =
          policy.twoFactorPolicy === "everyone" ||
          (policy.twoFactorPolicy === "admins" && (row.role === "owner" || row.role === "admin"))
        return {
          actor: { _tag: "user", userId, role: row.role },
          twoFactorRequired: needsTwoFactor && row.twoFactorEnabled !== true,
        } satisfies ResolvedSession
      })

    return Sessions.of({
      canSignIn: (userId) =>
        Effect.map(member(userId), (row) => row !== undefined && row.deactivatedAt === null),
      resolve: (headers) => lookup(headers, true),
      resolveWithoutRefresh: (headers) => lookup(headers, false),
    })
  }),
)
