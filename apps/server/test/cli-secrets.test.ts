import { afterAll, beforeAll, expect, test } from "bun:test"
import { join } from "node:path"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { setupWorkspace } from "@audit/testkit/fixtures"
import { Redacted } from "effect"

const cli = join(import.meta.dir, "../src/cli.ts")

let database: TestDatabase

beforeAll(async () => {
  database = await makeTestDatabase()
  await setupWorkspace(database)
}, 60_000)

afterAll(() => database.drop())

/** Runs `audit rotate-secret <args>` against the test database with the test secret. */
const rotateSecret = async (
  args: ReadonlyArray<string>,
  options: { readonly stdin?: string; readonly env?: Record<string, string> } = {},
) => {
  const proc = Bun.spawn(["bun", cli, "rotate-secret", ...args], {
    env: {
      PATH: process.env.PATH ?? "",
      DATABASE_URL: Redacted.value(database.config.databaseUrl),
      AUDIT_URL: database.config.url.toString(),
      AUDIT_SECRET_KEY: Redacted.value(database.config.secretKey),
      DATA_DIR: database.config.dataDir,
      LOG_LEVEL: "warn",
      ...options.env,
    },
    stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}

const previous = () => Redacted.value(database.config.secretKey)

test("rotate-secret reads the previous secret from stdin", async () => {
  const result = await rotateSecret([], { stdin: `${previous()}\n` })
  expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining("Re-encrypted") })
}, 60_000)

test("rotate-secret reads the previous secret from AUDIT_PREVIOUS_SECRET_KEY", async () => {
  const result = await rotateSecret([], { env: { AUDIT_PREVIOUS_SECRET_KEY: previous() } })
  expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining("Re-encrypted") })
}, 60_000)

test("rotate-secret refuses a secret on its command line", async () => {
  const result = await rotateSecret(["--from", previous()])
  expect(result.code).toBe(1)
  expect(result.stdout).not.toContain("Re-encrypted")
}, 60_000)
