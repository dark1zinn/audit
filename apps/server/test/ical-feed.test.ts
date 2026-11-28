import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { PASSWORD, setupWorkspace } from "@audit/testkit/fixtures"
import { type RunningServer, startServer } from "../src/main.ts"

let db: TestDatabase
let running: RunningServer
let origin: string
/** The owner's session cookie. */
let cookie: string

const freePort = (): number => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port ?? 0
  probe.stop(true)
  return port
}

beforeAll(async () => {
  db = await makeTestDatabase()
  const port = freePort()
  origin = `http://localhost:${port}`
  running = await startServer({ ...db.config, port, url: new URL(origin) })
  const owner = await setupWorkspace(db)
  const signIn = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email: owner.email, password: PASSWORD }),
  })
  expect(signIn.status).toBe(200)
  cookie = signIn.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ")
}, 60_000)

afterAll(async () => {
  await running?.stop()
  await db?.drop()
})

const post = (path: string, headers: Record<string, string> = {}) =>
  fetch(`${origin}${path}`, { method: "POST", headers: { cookie, origin, ...headers } })

/** Issues a feed link for the owner and returns its path. */
const regenerate = async (headers: Record<string, string> = {}) => {
  const response = await post("/api/me/ical-feed", headers)
  expect(response.status).toBe(200)
  return ((await response.json()) as { url: string }).url
}

describe("personal iCal feed", () => {
  test("a turned-off feed answers 404 until a new link is generated", async () => {
    const before = await regenerate()
    expect((await fetch(`${origin}${before}`)).status).toBe(200)

    const disabled = await post("/api/me/ical-feed/disable")
    expect(disabled.ok).toBe(true)
    const gone = await fetch(`${origin}${before}`)
    expect(gone.status).toBe(404)
    expect(await gone.text()).toBe("Not found")

    const after = await regenerate()
    expect(after).not.toBe(before)
    expect((await fetch(`${origin}${after}`)).status).toBe(200)
    expect((await fetch(`${origin}${before}`)).status).toBe(404)
  })

  test("a feed is never stored by a shared or browser cache", async () => {
    const response = await fetch(`${origin}${await regenerate()}`)
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("private, no-store")
  })

  test("an Idempotency-Key never stores the feed token, and a retry issues a fresh link", async () => {
    const key = { "idempotency-key": "ical-retry-1" }
    const first = await regenerate(key)
    const retry = await regenerate(key)
    expect(retry).not.toBe(first)
    expect((await fetch(`${origin}${retry}`)).status).toBe(200)
    const token = first.slice("/ical/".length, -".ics".length)
    const stored = await db.superuser`
      select count(*)::int as n from idempotency_keys where result::text like ${`%${token}%`}`
    expect(stored[0]?.n).toBe(0)
    const keys = await db.superuser`
      select count(*)::int as n from idempotency_keys where key = ${key["idempotency-key"]}`
    expect(keys[0]?.n).toBe(0)
  })
})
