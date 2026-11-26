import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { PASSWORD, setupWorkspace, type Person } from "@audit/testkit/fixtures"
import { AuditApi } from "@audit/contracts/api"
import { type RunningServer, startServer } from "../src/main.ts"
import { routeTable } from "../src/presentation/http/contract/route-table.ts"

let db: TestDatabase
let running: RunningServer
let origin: string
let owner: Person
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
  owner = await setupWorkspace(db)
  const response = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email: owner.email, password: PASSWORD }),
  })
  expect(response.status).toBe(200)
  cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ")
}, 60_000)

afterAll(async () => {
  await running?.stop()
  await db?.drop()
})

describe("command error statuses", () => {
  test("a Forbidden command error answers 403", async () => {
    const created = await fetch(`${origin}/api/chat/channels`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "status-probe", kind: "public" }),
    })
    expect(created.status).toBe(200)
    const channel = (await created.json()) as { id: string }

    const response = await fetch(`${origin}/api/chat/admin/channels/${channel.id}`, {
      headers: { cookie, origin },
    })
    expect(response.status).toBe(403)
    expect(((await response.json()) as { _tag: string })._tag).toBe("Forbidden")
  })

  test("a NotFound command error answers 404", async () => {
    const response = await fetch(`${origin}/api/chat/admin/channels/${Bun.randomUUIDv7()}`, {
      headers: { cookie, origin },
    })
    expect(response.status).toBe(404)
    expect(((await response.json()) as { _tag: string })._tag).toBe("NotFound")
  })

  test("every authenticated contract route is mounted and refuses a request without a session", async () => {
    const wrong: Array<string> = []
    for (const row of routeTable(AuditApi).filter((candidate) => candidate.needsAuth)) {
      const path = row.path.replaceAll(/:([A-Za-z]+)/g, (_, name: string) =>
        name.endsWith("Id") ? Bun.randomUUIDv7() : "x",
      )
      const response = await fetch(`${origin}${path}`, { method: row.method, headers: { origin } })
      const body = response.headers.get("content-type")?.includes("json")
        ? ((await response.json()) as { _tag?: string })
        : { _tag: await response.text() }
      if (response.status !== 401 || body._tag !== "Unauthorized") {
        wrong.push(`${row.method} ${row.path}: ${response.status} ${body._tag}`)
      }
    }
    expect(wrong).toEqual([])
  })
})
