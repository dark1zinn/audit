import { afterAll, beforeAll, expect, test } from "bun:test"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { type Person, setupWorkspace } from "@audit/testkit/fixtures"
import { Option, Redacted } from "effect"
import type { TCPSocketListener } from "bun"
import { type RunningServer, startServer } from "../src/main.ts"

let database: TestDatabase
let owner: Person
let running: RunningServer
let origin: string
let smtp: TCPSocketListener

beforeAll(async () => {
  // A mail server that accepts connections and never answers.
  smtp = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => {} } })
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port ?? 0
  probe.stop(true)
  origin = `http://127.0.0.1:${port}`
  running = await startServer({
    ...database.config,
    port,
    url: new URL(origin),
    smtpUrl: Option.some(Redacted.make(`smtp://127.0.0.1:${smtp.port}`)),
    mailFrom: Option.some("audit@example.test"),
  })
}, 60_000)

afterAll(async () => {
  await running.stop()
  smtp.stop(true)
  await database.drop()
})

const requestReset = (email: string) =>
  fetch(`${origin}/api/auth/request-password-reset`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email, redirectTo: "/reset-password" }),
    // The mail server never answers: a response that waits for it times out here.
    signal: AbortSignal.timeout(5_000),
  })

test("a stalled mail server answers a reset request like an unknown address", async () => {
  const known = await requestReset(owner.email)
  const unknown = await requestReset("nobody@example.test")
  expect({ status: known.status, body: await known.json() }).toEqual({
    status: unknown.status,
    body: await unknown.json(),
  })
  expect(known.status).toBe(200)
}, 60_000)
