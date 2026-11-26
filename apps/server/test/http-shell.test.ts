import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { type RunningServer, startServer } from "../src/main.ts"

let db: TestDatabase
let running: RunningServer
let origin: string
let webDist: string

const freePort = (): number => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port ?? 0
  probe.stop(true)
  return port
}

beforeAll(async () => {
  db = await makeTestDatabase()
  webDist = await mkdtemp(join(tmpdir(), "audit-web-"))
  await mkdir(join(webDist, "assets"))
  await writeFile(join(webDist, "index.html"), "<!doctype html><title>audit</title>")
  await writeFile(join(webDist, "assets", "app-abc123.js"), "console.log(1)")
  const port = freePort()
  origin = `http://localhost:${port}`
  running = await startServer({ ...db.config, port, url: new URL(origin), webDist })
}, 60_000)

afterAll(async () => {
  await running?.stop()
  await db?.drop()
  await rm(webDist, { recursive: true, force: true })
})

const SECURITY_HEADERS = [
  "x-content-type-options",
  "referrer-policy",
  "content-security-policy",
  "permissions-policy",
]

const expectShellHeaders = (response: Response) => {
  for (const name of SECURITY_HEADERS) expect(response.headers.get(name)).not.toBeNull()
  expect(response.headers.get("x-request-id")).not.toBeNull()
}

describe("HTTP shell", () => {
  test("API, static and rejected responses all carry the security headers and a request id", async () => {
    expectShellHeaders(await fetch(`${origin}/api/setup`))
    expectShellHeaders(await fetch(`${origin}/`))
    expectShellHeaders(
      await fetch(`${origin}/api/files`, {
        method: "POST",
        headers: { origin: "https://evil.test" },
      }),
    )
  })

  test("a sane incoming request id is echoed and anything else is replaced", async () => {
    const kept = await fetch(`${origin}/healthz`, { headers: { "x-request-id": "trace-42.a_b" } })
    expect(kept.headers.get("x-request-id")).toBe("trace-42.a_b")
    const replaced = await fetch(`${origin}/healthz`, {
      headers: { "x-request-id": "bad id <script>" },
    })
    expect(replaced.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/)
  })

  test("a cross-site POST is refused before it reaches a route", async () => {
    const response = await fetch(`${origin}/api/chat/channels`, {
      method: "POST",
      headers: { origin: "https://evil.test", "content-type": "application/json" },
      body: "{}",
    })
    expect(response.status).toBe(403)
    expect(await response.text()).toBe("Forbidden")
  })

  test("health and readiness answer ok once migrations ran", async () => {
    const health = await fetch(`${origin}/healthz`)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true })
    const ready = await fetch(`${origin}/readyz`)
    expect(ready.status).toBe(200)
    expect(await ready.json()).toEqual({ ok: true })
  })

  test("an unknown API path is a 404 that is never cached", async () => {
    const response = await fetch(`${origin}/api/does-not-exist`)
    expect(response.status).toBe(404)
    expect(response.headers.get("cache-control")).toBe("no-store")
  })

  test("hashed assets are cached for good, other paths get index.html revalidated", async () => {
    const asset = await fetch(`${origin}/assets/app-abc123.js`)
    expect(asset.status).toBe(200)
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    const route = await fetch(`${origin}/p/ABC/board`)
    expect(route.status).toBe(200)
    expect(route.headers.get("cache-control")).toBe("no-cache")
    expect(await route.text()).toContain("<title>audit</title>")
  })
})
