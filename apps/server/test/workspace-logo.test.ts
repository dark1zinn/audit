import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, PASSWORD, setupWorkspace } from "@audit/testkit/fixtures"
import { type RunningServer, startServer } from "../src/main.ts"

/** A 1×1 transparent PNG. */
const PNG = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
)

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

const uploadLogo = async (): Promise<string> => {
  const form = new FormData()
  form.set("file", new File([PNG], "logo.png", { type: "image/png" }))
  const response = await fetch(`${origin}/api/admin/branding/logo`, {
    method: "POST",
    headers: { cookie: ownerCookie, origin },
    body: form,
  })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { url: string }
  return body.url
}

const download = (url: string, cookie: string) =>
  fetch(`${origin}${url}`, { headers: { cookie, origin } })

beforeAll(async () => {
  db = await makeTestDatabase()
  const port = freePort()
  origin = `http://localhost:${port}`
  running = await startServer({ ...db.config, port, url: new URL(origin) })
  const owner = await setupWorkspace(db)
  const member = await addPerson(db, owner, "Logo Member", "member")
  ownerCookie = await signIn(owner.email)
  memberCookie = await signIn(member.email)
}, 60_000)

afterAll(async () => {
  await running?.stop()
  await db?.drop()
})

describe("workspace logo", () => {
  test("the uploaded logo downloads for the owner and for a member", async () => {
    const url = await uploadLogo()
    for (const cookie of [ownerCookie, memberCookie]) {
      const response = await download(url, cookie)
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toBe("image/png")
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG)
    }
  })

  test("a replaced logo is no longer readable by members", async () => {
    const previous = await uploadLogo()
    const current = await uploadLogo()
    expect((await download(previous, memberCookie)).status).toBe(404)
    expect((await download(current, memberCookie)).status).toBe(200)
  })
})
