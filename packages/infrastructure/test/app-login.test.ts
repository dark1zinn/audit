/**
 * The server signs in as the app role. Platforms that skip the Postgres init script leave the
 * `NOLOGIN`, passwordless role the migrations create (issue #4); startup repairs it through the
 * owner login. Each test uses its own throwaway role so the shared `audit_app` is untouched.
 */
import { afterAll, expect, test } from "bun:test"
import { AppLoginError, ensureAppLogin, scramVerifier } from "@audit/infrastructure/app-login"
import { SQL } from "bun"
import { Effect, Exit, Redacted } from "effect"

const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://audit:audit@127.0.0.1:5432/audit"
const admin = new SQL(adminUrl)
const roles: Array<string> = []

afterAll(async () => {
  for (const role of roles) await admin.unsafe(`drop role if exists "${role}"`)
  await admin.close()
})

const freshRole = async (attributes: string) => {
  const role = `audit_app_test_${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`
  roles.push(role)
  await admin.unsafe(`create role "${role}" ${attributes}`)
  return role
}

const urlFor = (role: string, password: string) => {
  const url = new URL(adminUrl)
  url.username = role
  url.password = password
  return url.toString()
}

const canSignIn = async (url: string) => {
  const client = new SQL(url)
  try {
    await client`select 1`
    return true
  } catch {
    return false
  } finally {
    await client.close()
  }
}

const ensure = (role: string, url: string, migratorUrl = adminUrl) =>
  Effect.runPromiseExit(
    ensureAppLogin({ url: Redacted.make(url), migratorUrl: Redacted.make(migratorUrl), role }),
  )

test("a role the migrations left without login or password is given both", async () => {
  const role = await freshRole("nologin")
  const url = urlFor(role, "app pass/with:symbols@1")
  expect(await canSignIn(url)).toBe(false)

  const repaired = await ensure(role, url)
  expect(repaired).toEqual(Exit.succeed(true))
  expect(await canSignIn(url)).toBe(true)

  // Once it signs in, startup leaves the role alone.
  expect(await ensure(role, url)).toEqual(Exit.succeed(false))
})

test("a login that already works is not touched", async () => {
  const role = await freshRole("login password 'kept'")
  expect(await ensure(role, urlFor(role, "kept"))).toEqual(Exit.succeed(false))
})

const failsWithAppLoginError = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some(
    (reason) => reason._tag === "Fail" && reason.error instanceof AppLoginError,
  )

test("an owner login that may not manage roles gets a clear error, not a crash", async () => {
  const role = await freshRole("nologin")
  const weak = await freshRole("login password 'weak' nocreaterole")
  expect(
    failsWithAppLoginError(await ensure(role, urlFor(role, "secret"), urlFor(weak, "weak"))),
  ).toBe(true)
})

test("without a separate owner login, or with one the database refuses, the error says what to run", async () => {
  const role = await freshRole("nologin")
  const url = urlFor(role, "secret")
  // DATABASE_MIGRATOR_URL unset: it defaults to DATABASE_URL.
  expect(failsWithAppLoginError(await ensure(role, url, url))).toBe(true)
  const owner = await freshRole("nologin")
  expect(failsWithAppLoginError(await ensure(role, url, urlFor(owner, "nope")))).toBe(true)
})

test("the stored password is a SCRAM verifier Postgres accepts", async () => {
  const role = await freshRole("nologin")
  await admin.unsafe(`alter role "${role}" login password '${scramVerifier("verifier pass")}'`)
  expect(await canSignIn(urlFor(role, "verifier pass"))).toBe(true)
  expect(await canSignIn(urlFor(role, "wrong pass"))).toBe(false)
})
