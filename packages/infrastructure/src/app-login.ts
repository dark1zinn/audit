/**
 * Makes sure the server can sign in as `audit_app` (DATABASE_URL). The deploy templates create
 * that login when the Postgres volume is first initialized, but platforms that skip the init
 * script leave only the `NOLOGIN` role the migrations create. When the app login is refused, the
 * owner login (DATABASE_MIGRATOR_URL) gives the role LOGIN and the password from DATABASE_URL.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto"
import { type Cause, Data, Effect, Exit, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { APP_ROLE, pgLayer } from "./database.ts"
import { hasSqlState } from "./persistence/errors.ts"

export class AppLoginError extends Data.TaggedError("AppLoginError")<{
  readonly message: string
}> {}

/** SQLSTATEs of a refused sign-in: wrong or missing password, or a role without LOGIN. */
const SIGN_IN_REFUSED = ["28P01", "28000"]
const INSUFFICIENT_PRIVILEGE = ["42501"]

/** The stored form of a SCRAM-SHA-256 password, so the plaintext never reaches the server. */
export const scramVerifier = (password: string, salt = randomBytes(16), iterations = 4096) => {
  const salted = pbkdf2Sync(password.normalize("NFKC"), salt, iterations, 32, "sha256")
  const clientKey = createHmac("sha256", salted).update("Client Key").digest()
  const storedKey = createHash("sha256").update(clientKey).digest("base64")
  const serverKey = createHmac("sha256", salted).update("Server Key").digest("base64")
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey}:${serverKey}`
}

const signIn = (url: Redacted.Redacted) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`select 1`
  }).pipe(Effect.scoped, Effect.provide(pgLayer({ url, maxConnections: 1 })))

const grantLogin = (migratorUrl: Redacted.Redacted, role: string, password: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // The verifier is base64, digits, `$` and `:` only, so it needs no escaping.
    yield* sql.unsafe(`alter role "${role}" with login password '${scramVerifier(password)}'`)
  }).pipe(Effect.scoped, Effect.provide(pgLayer({ url: migratorUrl, maxConnections: 1 })))

const manualFix = (role: string) =>
  `As the database owner, run: ALTER ROLE ${role} LOGIN PASSWORD '<the password in DATABASE_URL>';`

/** Fails with `error` when `cause` reports one of `states`, else keeps the original failure. */
const refusedAs =
  (states: ReadonlyArray<string>, message: string) =>
  <E>(cause: Cause.Cause<E>): Effect.Effect<never, E | AppLoginError> =>
    hasSqlState(cause, states)
      ? Effect.fail(new AppLoginError({ message }))
      : Effect.failCause(cause)

/**
 * Checks that DATABASE_URL can sign in and, when it signs in as the app role (`audit_app`) and is
 * refused, repairs the role through the owner login. Returns whether the role was repaired. Run
 * after migrations, which create the role.
 */
export const ensureAppLogin = (options: {
  readonly url: Redacted.Redacted
  readonly migratorUrl: Redacted.Redacted
  readonly role?: string
}) =>
  Effect.gen(function* () {
    const role = options.role ?? APP_ROLE
    const target = new URL(Redacted.value(options.url))
    // A single-login setup, or an operator-managed login that switches to the role, is left alone.
    if (decodeURIComponent(target.username) !== role) return false
    const first = yield* Effect.exit(signIn(options.url))
    if (Exit.isSuccess(first)) return false
    if (!hasSqlState(first.cause, SIGN_IN_REFUSED)) return yield* Effect.failCause(first.cause)
    const password = decodeURIComponent(target.password)
    if (password === "") {
      return yield* new AppLoginError({
        message: `The database refused ${role} and DATABASE_URL has no password to give it. ${manualFix(role)}`,
      })
    }
    // Without DATABASE_MIGRATOR_URL the owner login defaults to DATABASE_URL: nobody can repair it.
    if (decodeURIComponent(new URL(Redacted.value(options.migratorUrl)).username) === role) {
      return yield* new AppLoginError({
        message: `The database refused ${role}, and DATABASE_MIGRATOR_URL (the owner login that could fix it) is not set. ${manualFix(role)}`,
      })
    }
    yield* grantLogin(options.migratorUrl, role, password).pipe(
      Effect.catchCause(
        refusedAs(
          INSUFFICIENT_PRIVILEGE,
          `The database refused ${role}, and the DATABASE_MIGRATOR_URL login may not manage roles. ${manualFix(role)}`,
        ),
      ),
      Effect.catchCause(
        refusedAs(
          SIGN_IN_REFUSED,
          `The database refused ${role}, and also refused the DATABASE_MIGRATOR_URL login that could fix it. ${manualFix(role)}`,
        ),
      ),
    )
    yield* signIn(options.url).pipe(
      Effect.catchCause(
        refusedAs(
          SIGN_IN_REFUSED,
          `The database still refuses ${role} after setting its password; check pg_hba.conf for that role.`,
        ),
      ),
    )
    yield* Effect.logWarning(
      `${role} could not sign in; gave it LOGIN and the password from DATABASE_URL`,
    )
    return true
  })
