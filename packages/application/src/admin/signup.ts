/**
 * Self sign-up. The workspace sign-up policy decides who may ask. With mail, a valid request
 * invites that exact address: the invite link is mailed and the applicant chooses a password on
 * the join page. Without mail, the request waits for an admin, who approves it into an invite link
 * or rejects it. The answer never depends on whether the address already has an account.
 */
import { Forbidden, NotFound } from "@audit/domain/errors"
import { ApprovedSignup, SignedUp, SignupInput } from "@audit/domain/admin/schema"
import {
  defaultWorkspaceSettings,
  type SignupPolicy,
  type WorkspaceSettings,
} from "@audit/domain/identity/schema"
import { Uuid } from "@audit/domain/ids"
import { AppConfig } from "../shared/config.ts"
import { generateToken, sha256Hex } from "../shared/tokens.ts"
import { Jobs } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { createInvite } from "../identity/commands.ts"
import { normalizeEmail } from "../identity/accounts.ts"
import { inviteMailJob } from "../notifications/account-mail.ts"
import { Mailer } from "../notifications/mail.ts"
import { record } from "../trail.ts"
import { requireSettings } from "./commands.ts"
import { AdminReads, AdminStore } from "./ports.ts"

/** Same expiry as an invite made by an admin. */
const INVITE_DAYS = 7
/** How long a request waits for an admin when no mail is configured. */
const REQUEST_DAYS = 14
const DAY_MS = 24 * 3_600_000

const loadWorkspace = Effect.gen(function* () {
  const reads = yield* AdminReads
  const row = yield* reads.findWorkspace()
  const settings: WorkspaceSettings = {
    ...defaultWorkspaceSettings,
    ...(row?.settings as Partial<WorkspaceSettings> | undefined),
  }
  return { settings, policy: row?.signupPolicy as SignupPolicy }
})

export const signup = Command.make("member.signup", {
  input: SignupInput,
  output: SignedUp,
  authorize: (input) =>
    Effect.gen(function* () {
      const { policy } = yield* loadWorkspace
      const closed = new Forbidden({
        action: "member.signup",
        message: "Sign-up is closed for this workspace",
      })
      if (policy.mode === "closed") return yield* closed
      const domain = normalizeEmail(input.email).split("@")[1] ?? ""
      const allowed = policy.domains.map((entry) => entry.trim().toLowerCase())
      if (!allowed.includes(domain)) return yield* closed
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* AdminStore
      const mailer = yield* Mailer
      const config = yield* AppConfig
      const email = normalizeEmail(input.email)
      const name = input.name === undefined || input.name === "" ? null : input.name
      const delivery = mailer.enabled ? "email" : "approval"
      if (yield* store.existsUserWithEmail(email)) return { delivery }
      if (mailer.enabled) {
        // A newer request replaces an older unused invite for the same address.
        yield* store.revokeSelfInvites(email)
        const token = generateToken()
        yield* store.insertSelfInvite({
          tokenHash: sha256Hex(token),
          email,
          expiresAt: new Date(Date.now() + INVITE_DAYS * DAY_MS),
        })
        const jobs = yield* Jobs
        yield* jobs.enqueue(inviteMailJob, {
          email,
          url: new URL(`/join/${token}`, config.url).toString(),
        })
      } else {
        const expiresAt = new Date(Date.now() + REQUEST_DAYS * DAY_MS)
        yield* store.upsertSignupRequest({ email, name, expiresAt })
      }
      yield* record({ action: "member.signup_requested", details: { delivery } })
      return { delivery }
    }),
})

/** Requests waiting for an admin, oldest first. Only requests made without mail exist here. */
export const pendingSignups = Effect.gen(function* () {
  yield* requireSettings()
  const reads = yield* AdminReads
  return yield* reads.listPendingSignups()
})

/** Turns a pending request into an invite bound to its address; the admin copies the link. */
export const approveSignup = Command.make("signup.approve", {
  input: Schema.Struct({ id: Uuid }),
  output: ApprovedSignup,
  // The output is the invite link, a bearer token: it must not be stored for replay.
  idempotent: false,
  authorize: () => requireSettings(),
  run: ({ id }) =>
    Effect.gen(function* () {
      const store = yield* AdminStore
      const request = yield* store.deleteLiveSignupRequest(id)
      if (request === undefined) return yield* Effect.fail(new NotFound({ entity: "signup", id }))
      const { url } = yield* createInvite.execute({ email: request.email, role: "member" })
      yield* record({ action: "signup.approve", details: { signupId: id, email: request.email } })
      return { url }
    }),
})

export const rejectSignup = Command.make("signup.reject", {
  input: Schema.Struct({ id: Uuid }),
  output: Schema.Void,
  authorize: () => requireSettings(),
  run: ({ id }) =>
    Effect.gen(function* () {
      const store = yield* AdminStore
      const removed = yield* store.deleteSignupRequest(id)
      if (!removed) return yield* Effect.fail(new NotFound({ entity: "signup", id }))
      yield* record({ action: "signup.reject", details: { signupId: id } })
    }),
})
