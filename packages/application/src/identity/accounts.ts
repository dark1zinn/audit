/**
 * Account creation shared by first-run setup and invite acceptance. Writes the Better Auth user and
 * credential rows directly, so the account, its membership and its grants commit together.
 */
import { Conflict, ValidationError } from "@audit/domain/errors"
import type { UserId } from "@audit/domain/ids"
import type { Locale } from "@audit/domain/identity/schema"
import type { WorkspaceRole } from "@audit/domain/roles"
import { Effect } from "effect"
import { Authz } from "../authz.ts"
import { emit, record } from "../trail.ts"
import { newId } from "../shared/ids.ts"
import { IdentityStore, PasswordHasher } from "./ports.ts"

export type NewAccount = {
  readonly name: string
  readonly email: string
  readonly role: WorkspaceRole
  readonly invitedBy: UserId | null
  readonly locale?: Locale
  readonly timezone?: string
} & ({ readonly password: string } | { readonly passwordHash: string })

export const normalizeEmail = (email: string) => email.trim().toLowerCase()

/** Refuses a time zone the runtime does not know; quiet hours and reminders format dates in it. */
export const checkTimezone = (timezone: string | undefined) =>
  timezone === undefined || Intl.supportedValuesOf("timeZone").includes(timezone)
    ? Effect.void
    : Effect.fail(new ValidationError({ message: "Unknown time zone", field: "timezone" }))

export const createAccount = (input: NewAccount) =>
  Effect.gen(function* () {
    yield* checkTimezone(input.timezone)
    const store = yield* IdentityStore
    const email = normalizeEmail(input.email)
    const userId = yield* newId<UserId>()
    const passwordHash =
      "passwordHash" in input
        ? input.passwordHash
        : yield* (yield* PasswordHasher).hash(input.password)

    yield* store
      .insertAccount({
        userId,
        name: input.name,
        email,
        passwordHash,
        timezone: input.timezone ?? "UTC",
        locale: input.locale ?? null,
        role: input.role,
        invitedBy: input.invitedBy,
      })
      .pipe(
        Effect.catchTag("UniqueViolation", () =>
          Effect.fail(new Conflict({ message: "An account with this email already exists" })),
        ),
      )
    // Role-based grants (workspace space, workspace-visible projects) apply from the first request.
    const authz = yield* Authz
    yield* authz.rebuild({ userId })

    yield* record({
      action: "member.joined",
      entityId: userId,
      entityType: "user",
      details: { email, role: input.role },
    })
    yield* emit({
      _tag: "MembersChanged",
      userId,
      entityId: userId,
      projectId: null,
      actorId: input.invitedBy,
      version: null,
    })
    return userId
  })
