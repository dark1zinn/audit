import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import type { Me } from "@audit/domain/identity/schema"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, PASSWORD, setupWorkspace } from "@audit/testkit/fixtures"
import { type RunningServer, startServer } from "../src/main.ts"

let db: TestDatabase
let running: RunningServer
let origin: string
let ownerCookie: string
let memberCookie: string

const freePort = (): number => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port ?? 0
  probe.stop(true)
  return port
}

const signIn = async (email: string): Promise<string> => {
  const response = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email, password: PASSWORD }),
  })
  expect(response.status).toBe(200)
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ")
}

const send = (method: "GET" | "PATCH", path: string, cookie: string, body?: unknown) =>
  fetch(`${origin}${path}`, {
    method,
    headers: { cookie, origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

const meOf = async (response: Response) => (await response.json()) as Me

beforeAll(async () => {
  db = await makeTestDatabase()
  const port = freePort()
  origin = `http://localhost:${port}`
  running = await startServer({ ...db.config, port, url: new URL(origin) })
  const owner = await setupWorkspace(db)
  const member = await addPerson(db, owner, "Editor Member", "member")
  ownerCookie = await signIn(owner.email)
  memberCookie = await signIn(member.email)
}, 60_000)

afterAll(async () => {
  await running?.stop()
  await db?.drop()
})

describe("source-mode switches over HTTP", () => {
  test("a member cannot change the workspace switch; the owner can", async () => {
    const refused = await send("PATCH", "/api/admin/editor", memberCookie, { sourceMode: true })
    expect(refused.status).toBe(403)
    const me = await send("GET", "/api/me", memberCookie)
    expect((await meOf(me)).workspace.editorSourceMode).toBe(false)

    const allowed = await send("PATCH", "/api/admin/editor", ownerCookie, { sourceMode: true })
    expect(allowed.status).toBe(204)
    const after = await send("GET", "/api/me", memberCookie)
    expect((await meOf(after)).workspace.editorSourceMode).toBe(true)
  })

  test("each person sets their own opt-in and gets their updated Me back", async () => {
    const response = await send("PATCH", "/api/me/editor", memberCookie, {
      sourceMode: true,
      vimKeys: false,
    })
    expect(response.status).toBe(200)
    expect((await meOf(response)).editor).toEqual({ sourceMode: true, vimKeys: false })
    const owner = await send("GET", "/api/me", ownerCookie)
    expect((await meOf(owner)).editor).toEqual({ sourceMode: false, vimKeys: false })
  })
})
