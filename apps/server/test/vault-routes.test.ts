import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { VaultArchive } from "@audit/application/vault/ports"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { PASSWORD, setupWorkspace, type Person } from "@audit/testkit/fixtures"
import { Effect, Stream } from "effect"
import { type RunningServer, startServer } from "../src/main.ts"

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

const zipOf = (files: Record<string, string>) =>
  db.runtime.runPromise(
    Effect.gen(function* () {
      const archive = yield* VaultArchive
      const chunks = yield* Stream.runCollect(
        archive.write(
          Stream.fromIterable(
            Object.entries(files).map(([path, text]) => ({
              path,
              content: new TextEncoder().encode(text),
              compress: true,
            })),
          ),
        ),
      )
      return new Blob([...chunks])
    }),
  )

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

describe("vault routes", () => {
  test("an uploaded vault is imported by the job, then exported as a zip", async () => {
    const form = new FormData()
    form.append(
      "file",
      await zipOf({ "Team/Home.md": "[[Guide#Start]]\n", "Team/Guide.md": "# Start\n" }),
      "team.zip",
    )
    const started = await fetch(`${origin}/api/vault/import?parentId=${WORKSPACE_SPACE_ID}`, {
      method: "POST",
      headers: { cookie, origin },
      body: form,
    })
    expect(started.status).toBe(202)
    const { id } = (await started.json()) as { id: string }

    let status: { status: string; rootDocId: string | null; report: { unresolvedLinks: number } }
    const deadline = Date.now() + 30_000
    do {
      // The import runs in the real pg-boss worker; its row is the only signal to wait on.
      await Bun.sleep(200)
      const response = await fetch(`${origin}/api/vault/imports/${id}`, { headers: { cookie } })
      expect(response.status).toBe(200)
      status = (await response.json()) as typeof status
    } while (status.status !== "done" && status.status !== "failed" && Date.now() < deadline)
    expect(status.status).toBe("done")
    expect(status.report.unresolvedLinks).toBe(0)

    // A GET navigation cannot start an export.
    const get = await fetch(`${origin}/api/vault/export?rootId=${status.rootDocId}`, {
      headers: { cookie, origin },
    })
    expect(get.status).not.toBe(200)
    const exported = await fetch(
      `${origin}/api/vault/export?rootId=${status.rootDocId}&mode=portable`,
      { method: "POST", headers: { cookie, origin } },
    )
    expect(exported.status).toBe(200)
    expect(exported.headers.get("content-type")).toBe("application/zip")
    const zip = await exported.blob()
    const names = await db.runtime.runPromise(
      Effect.gen(function* () {
        const archive = yield* VaultArchive
        const entries = yield* archive.list(zip, { maxEntries: 100 })
        return entries.map((entry) => entry.name)
      }),
    )
    // The exported folder's own note sits inside it, as the import reads it back.
    expect(names.toSorted()).toEqual(["Team/Guide.md", "Team/Home.md", "Team/Team.md"])
  }, 60_000)

  test("refuses an import without access before reading the body", async () => {
    const response = await fetch(`${origin}/api/vault/import?parentId=${crypto.randomUUID()}`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "multipart/form-data; boundary=x" },
      body: "--x--",
    })
    expect(response.status).toBe(404)
  })
})
