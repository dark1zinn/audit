/**
 * Host-side commands behind `audit create-owner`, `audit reset-password`, `audit reindex`, and
 * `audit reembed`. Whoever can run the binary already controls the database, so these run as the
 * system actor and skip sign-in. Every change is still a named command with its own trail entry.
 */
import { reembedAll } from "../ai/reembed.ts"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { createAccount, normalizeEmail } from "../identity/accounts.ts"
import * as identity from "../identity/commands.ts"
import { IdentityStore } from "../identity/ports.ts"
import { resetIdentifier } from "../identity/reset-token.ts"
import { reindexSearch } from "../search/reindex.ts"
import { record } from "../trail.ts"
import type { UserId } from "@audit/domain/ids"
import { PasswordResetLink } from "@audit/domain/identity/schema"
import { generateToken } from "../shared/tokens.ts"
import { AppConfig } from "../shared/config.ts"
import { Effect, Schema } from "effect"

const RESET_LINK_HOURS = 24

/** A password nobody knows: the owner sets their own through the one-time link. */
const unknownPassword = () => generateToken(24)

/** Issues a one-time reset link for any account, owners included (the host controls the box). */
const issueResetLink = Command.make("member.password_reset_link_created", {
  input: Schema.String,
  output: PasswordResetLink,
  authorize: () => Effect.void,
  run: (userId) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const config = yield* AppConfig
      const token = generateToken(24)
      const expiresAt = new Date(Date.now() + RESET_LINK_HOURS * 3_600_000)
      yield* store.insertResetToken({ identifier: resetIdentifier(token), userId, expiresAt })
      yield* record({
        action: "member.password_reset_link_created",
        entityId: userId as UserId,
        entityType: "user",
        details: { via: "cli" },
      })
      return { url: new URL(`/reset-password?token=${token}`, config.url).toString(), expiresAt }
    }),
})

/** New owner account for an email with no account yet. */
const createOwnerAccount = Command.make("operator.owner_created", {
  input: Schema.Struct({ name: Schema.String, email: Schema.String, password: Schema.String }),
  output: Schema.String,
  authorize: () => Effect.void,
  run: (input) =>
    createAccount({ ...input, role: "owner", invitedBy: null }).pipe(
      Effect.map((userId) => userId as string),
    ),
})

/** Gives an existing member the owner role; sessions and password stay as they are. */
const promoteToOwner = Command.make("member.role_changed", {
  input: Schema.String,
  output: Schema.Void,
  authorize: () => Effect.void,
  run: (userId) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const authz = yield* Authz
      const role = yield* store.findMemberRole(userId as UserId)
      if (role === undefined || role === "owner") return
      yield* store.updateMemberRole(userId as UserId, "owner")
      yield* authz.rebuild({ userId: userId as UserId })
      yield* record({
        action: "member.role_changed",
        entityId: userId as UserId,
        entityType: "user",
        diff: { role: [role, "owner"] },
        details: { via: "cli" },
      })
    }),
})

const accountByEmail = (email: string) =>
  Effect.gen(function* () {
    const store = yield* IdentityStore
    return yield* store.findUserByEmail(normalizeEmail(email))
  })

export type OwnerStatus = "setup" | "created" | "promoted" | "unchanged"

export interface OwnerResult {
  readonly status: OwnerStatus
  readonly email: string
  readonly url: string
  readonly expiresAt: Date
}

/**
 * Recovery path for a lost owner. With no workspace it runs setup; otherwise it creates an owner
 * for an unknown email, or promotes the existing member, and returns a one-time password link.
 */
export const createOwner = (input: {
  readonly email: string
  readonly name: string
  readonly workspaceName: string
}) =>
  Effect.gen(function* () {
    const store = yield* IdentityStore
    const email = normalizeEmail(input.email)
    let userId: string
    let status: OwnerStatus
    if (!(yield* store.workspaceExists())) {
      userId = yield* identity.completeSetup.executeUnknown({
        token: "cli",
        workspaceName: input.workspaceName,
        name: input.name,
        email,
        password: unknownPassword(),
      })
      status = "setup"
    } else {
      const account = yield* accountByEmail(email)
      if (account === undefined) {
        userId = yield* createOwnerAccount.execute({
          name: input.name,
          email,
          password: unknownPassword(),
        })
        status = "created"
      } else {
        userId = account.id
        const role = yield* store.findMemberRole(account.id)
        status = role === "owner" ? "unchanged" : "promoted"
        // Reactivating an active member is a no-op, so a deactivated owner-to-be comes back too.
        yield* identity.reactivateMember.execute(account.id)
        yield* promoteToOwner.execute(account.id)
      }
    }
    const link = yield* issueResetLink.execute(userId)
    return { status, email, url: link.url, expiresAt: link.expiresAt } satisfies OwnerResult
  })

/** One-time password link for an existing account; null when no account has that email. */
export const resetPassword = (email: string) =>
  Effect.gen(function* () {
    const account = yield* accountByEmail(email)
    if (account === undefined) return null
    const link = yield* issueResetLink.execute(account.id)
    return { email: account.email, url: link.url, expiresAt: link.expiresAt }
  })

/** Recomputes search text for every indexed entity. */
export const reindex = reindexSearch.execute({})

/** Drops every embedding and queues re-sync jobs; the running server processes the queue. */
export const reembed = reembedAll.execute({})
