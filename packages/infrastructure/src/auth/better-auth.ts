/**
 * Better Auth handles credentials and sessions; audit owns membership, so sessions are only
 * created for active members, and sign-ins, failures and security changes are written to the trail.
 *
 * The trail rows are written through the application's trail writer on its own connection, after
 * Better Auth has committed the change: Better Auth runs most changes as single autocommit
 * statements on its own pool, and its adapter only reaches its own tables, so a trail row cannot
 * join the change's transaction.
 */
import * as authSchema from "@audit/db/auth-schema"
import { passkey } from "@better-auth/passkey"
import { type BetterAuthPlugin, betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { APIError, createAuthMiddleware } from "better-auth/api"
import { twoFactor } from "better-auth/plugins"
import { defineRelations } from "drizzle-orm"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import type { AppConfigShape } from "@audit/application/shared/config"
import { sha256Hex } from "@audit/application/shared/tokens"
import { RESET_IDENTIFIER_PREFIX, resetIdentifier } from "@audit/application/identity/reset-token"
import { Redacted } from "effect"
import { makeSignInLockout } from "@audit/application/identity/signin-lockout"
import { makeResetRequestLimit } from "@audit/application/identity/reset-request-limit"
import { hashPassword, verifyPassword } from "../passwords/argon2.ts"

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}

/**
 * Reset rows are stored under the hash of their token (see resetIdentifier), so the token Better
 * Auth receives is hashed here before it looks the row up.
 */
const hashResetToken = (ctx: { readonly body?: unknown; readonly query?: unknown }) => {
  const body = recordOf(ctx.body)
  if (typeof body.token === "string") {
    return { context: { body: { ...body, token: sha256Hex(body.token) } } }
  }
  const query = recordOf(ctx.query)
  if (typeof query.token === "string") {
    return { context: { query: { ...query, token: sha256Hex(query.token) } } }
  }
  return undefined
}

const DAY = 60 * 60 * 24

/** Upper bound of a session; the application extends it to this on use (persistence touchSession). */
export const SESSION_EXPIRES_IN_SECONDS = 365 * DAY

/** One audit entry from Better Auth's sign-in and security hooks. */
export interface TrailWriterEntry {
  /** `null` records the server as actor (e.g. a failed sign-in for an unknown account). */
  readonly actor: { readonly userId: string } | null
  readonly action: string
  readonly entityId?: string
  readonly entityType?: string
  readonly meta?: {
    readonly ip?: string
    readonly userAgent?: string
    readonly details?: Record<string, unknown>
  }
}

export type TrailWriter = (entry: TrailWriterEntry) => Promise<void>

export interface AuthOptions {
  readonly config: AppConfigShape
  /** The request header the HTTP layer stamps the client address into. */
  readonly clientIpHeader: string
  /** Whether a user may get a session (an active workspace member). */
  readonly canSignIn: (userId: string) => Promise<boolean>
  readonly trail: TrailWriter
  /** Sends the password reset link through the notification mail service. */
  readonly sendResetPassword: (input: {
    userId: string
    email: string
    url: string
  }) => Promise<void>
  /** Returns the refusal message for a password the workspace rejects, or null when it passes. */
  readonly checkPassword: (password: string) => Promise<string | null>
}

const requestMeta = (request: Request | undefined, clientIpHeader: string) => {
  const userAgent = request?.headers.get("user-agent")
  const ip = request?.headers.get(clientIpHeader)
  return { ...(userAgent ? { userAgent } : {}), ...(ip ? { ip } : {}) }
}

/** The password fields Better Auth receives on the paths that set a password. */
const PASSWORD_FIELDS: Record<string, string> = {
  "/sign-up/email": "password",
  "/change-password": "newPassword",
  "/reset-password": "newPassword",
}

const passwordOf = (path: string, body: unknown): string | undefined => {
  const field = PASSWORD_FIELDS[path]
  if (field === undefined || typeof body !== "object" || body === null) return undefined
  const value = (body as Record<string, unknown>)[field]
  return typeof value === "string" ? value : undefined
}

const emailOf = (body: unknown): string | null => {
  if (typeof body !== "object" || body === null) return null
  const value = (body as Record<string, unknown>).email
  return typeof value === "string" ? value : null
}

/**
 * Paths whose successful calls change the account's security and are audited from the session the
 * request carries. Password resets and sign-outs carry none and are recorded by their own hooks.
 */
const auditedPaths: Record<string, string> = {
  "/two-factor/enable": "auth.two_factor_enrollment_started",
  "/two-factor/verify-totp": "auth.two_factor_verified",
  "/two-factor/disable": "auth.two_factor_disabled",
  "/two-factor/generate-backup-codes": "auth.backup_codes_regenerated",
  "/passkey/verify-registration": "auth.passkey_added",
  "/passkey/delete-passkey": "auth.passkey_removed",
  "/change-password": "auth.password_changed",
  "/revoke-session": "auth.session_revoked",
  "/revoke-other-sessions": "auth.sessions_revoked",
}

/** Sessions created but not yet recorded; bounds the map if a request dies in between. */
const MAX_PENDING_SIGN_INS = 1_000

export interface AuthSession {
  readonly session: { readonly id: string; readonly token: string; readonly updatedAt: Date }
  readonly user: { readonly id: string }
}

/** The parts of Better Auth the rest of the server uses. */
export interface AuthHandle {
  readonly handler: (request: Request) => Promise<Response>
  /** Reads the session without extending it. */
  readonly getSession: (headers: Headers) => Promise<AuthSession | null>
  readonly close: () => Promise<void>
}

export const makeAuth = (options: AuthOptions): AuthHandle => {
  const { config } = options
  const signInLockout = makeSignInLockout()
  const resetRequests = makeResetRequestLimit()
  const client = new SQL(Redacted.value(config.databaseUrl), { max: 4 })
  const db = drizzle({ client, relations: defineRelations(authSchema) })
  const secure = config.url.protocol === "https:"
  /**
   * `auth.signed_in` entries by session token, written once the request's hooks have run: the
   * two-factor plugin deletes the password-only session a sign-in creates when a second factor is
   * due, and that session must not be recorded as a sign-in.
   */
  const pendingSignIns = new Map<string, TrailWriterEntry>()

  /** Runs after the two-factor plugin's hooks, so `newSession` is only set when it did not take over. */
  const signInTrail = {
    id: "audit-sign-in-trail",
    hooks: {
      after: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            const token = ctx.context.newSession?.session.token
            const entry = token === undefined ? undefined : pendingSignIns.get(token)
            if (token === undefined || entry === undefined) return
            pendingSignIns.delete(token)
            await options.trail(entry)
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin

  const auth = betterAuth({
    appName: "audit",
    baseURL: config.url.origin,
    basePath: "/api/auth",
    secret: Redacted.value(config.secretKey),
    trustedOrigins: [config.url.origin],
    database: drizzleAdapter(db, { provider: "pg", schema: authSchema, transaction: true }),
    emailAndPassword: {
      enabled: true,
      // Accounts are created by setup and invites, never by public sign-up.
      disableSignUp: true,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, token }) => {
        // Links straight to the app; Better Auth's own link would look up the raw token.
        const url = new URL(`/reset-password?token=${token}`, config.url).toString()
        await options.sendResetPassword({ userId: user.id, email: user.email, url })
      },
      onPasswordReset: async ({ user }, request) => {
        await options.trail({
          actor: { userId: user.id },
          action: "auth.password_reset",
          entityId: user.id,
          entityType: "user",
          meta: requestMeta(request, options.clientIpHeader),
        })
      },
      minPasswordLength: 10,
      password: {
        hash: hashPassword,
        verify: ({ hash, password }) => verifyPassword(password, hash),
      },
    },
    session: {
      // Upper bound; the workspace session and idle settings are enforced per request (sessions.ts).
      expiresIn: SESSION_EXPIRES_IN_SECONDS,
      // Better Auth would extend a session on every read, its own get-session included, before the
      // idle timeout is checked. The application checks first and then records the activity.
      disableSessionRefresh: true,
    },
    advanced: {
      useSecureCookies: secure,
      defaultCookieAttributes: { httpOnly: true, secure, sameSite: "lax" },
      database: { generateId: () => Bun.randomUUIDv7() },
      // The client-ip middleware sets this header from the socket or the trusted proxy.
      ipAddress: { ipAddressHeaders: [options.clientIpHeader] },
    },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      storage: "database",
      customRules: {
        // Per client IP. Generous enough for a team behind one office address; brute force against
        // one account is stopped by the per-email lockout instead.
        "/sign-in/email": { window: 60, max: options.config.signInPerIpPerMinute },
        "/two-factor/verify-totp": { window: 60, max: 5 },
        "/two-factor/verify-backup-code": { window: 60, max: 5 },
        "/reset-password": { window: 60, max: 5 },
        "/request-password-reset": { window: 60, max: 5 },
      },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session) => options.canSignIn(String(session.userId)),
          after: async (session, context) => {
            pendingSignIns.set(String(session.token), {
              actor: { userId: String(session.userId) },
              action: "auth.signed_in",
              entityId: String(session.userId),
              entityType: "user",
              meta: {
                ...requestMeta(context?.request, options.clientIpHeader),
                ...(session.ipAddress ? { ip: String(session.ipAddress) } : {}),
              },
            })
            if (pendingSignIns.size > MAX_PENDING_SIGN_INS) {
              const oldest = pendingSignIns.keys().next().value
              if (oldest !== undefined) pendingSignIns.delete(oldest)
            }
          },
        },
        delete: {
          after: async (session, context) => {
            pendingSignIns.delete(String(session.token))
            if (context?.path !== "/sign-out") return
            await options.trail({
              actor: { userId: String(session.userId) },
              action: "auth.signed_out",
              entityId: String(session.userId),
              entityType: "user",
              meta: requestMeta(context.request, options.clientIpHeader),
            })
          },
        },
      },
      verification: {
        create: {
          before: async (row) => {
            if (!row.identifier.startsWith(RESET_IDENTIFIER_PREFIX)) return undefined
            const token = row.identifier.slice(RESET_IDENTIFIER_PREFIX.length)
            return { data: { ...row, identifier: resetIdentifier(token) } }
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/sign-in/email") {
          const email = emailOf(ctx.body)
          const ip = requestMeta(ctx.request, options.clientIpHeader).ip
          if (email !== null && signInLockout.lockedFor(email, ip) !== null) {
            throw new APIError("TOO_MANY_REQUESTS", {
              message: "Too many failed sign-in attempts. Try again later.",
            })
          }
          return
        }
        if (ctx.path === "/request-password-reset") {
          const email = emailOf(ctx.body)
          if (email !== null && !resetRequests.allow(email)) {
            throw new APIError("TOO_MANY_REQUESTS", {
              message: "Too many password reset requests for this address. Try again later.",
            })
          }
          return
        }
        const password = passwordOf(ctx.path, ctx.body)
        if (password !== undefined) {
          const refusal = await options.checkPassword(password)
          if (refusal !== null) throw new APIError("BAD_REQUEST", { message: refusal })
        }
        if (ctx.path === "/reset-password") return hashResetToken(ctx)
      }),
      after: createAuthMiddleware(async (ctx) => {
        const returned = ctx.context.returned
        const failed = returned instanceof APIError
        if (ctx.path === "/sign-in/email") {
          const email = emailOf(ctx.body)
          const ip = requestMeta(ctx.request, options.clientIpHeader).ip
          if (failed) {
            if (email !== null) signInLockout.recordFailure(email, ip)
            await options.trail({
              actor: null,
              action: "auth.sign_in_failed",
              meta: { ...requestMeta(ctx.request, options.clientIpHeader), details: { email } },
            })
          } else if (email !== null) {
            signInLockout.recordSuccess(email, ip)
          }
          return
        }
        const action = auditedPaths[ctx.path]
        const userId = ctx.context.session?.user.id ?? ctx.context.newSession?.user.id
        if (action === undefined || failed || userId === undefined) return
        await options.trail({
          actor: { userId },
          action,
          entityId: userId,
          entityType: "user",
          meta: requestMeta(ctx.request, options.clientIpHeader),
        })
      }),
    },
    plugins: [
      twoFactor({ issuer: "audit", totpOptions: { digits: 6, period: 30 } }),
      passkey({ rpID: config.url.hostname, rpName: "audit", origin: config.url.origin }),
      // Last: its after-hook must see what the two-factor plugin left of the new session.
      signInTrail,
    ],
  })

  return {
    handler: (request) => auth.handler(request),
    getSession: (headers) => auth.api.getSession({ headers, query: { disableRefresh: true } }),
    close: () => client.close(),
  }
}
