import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createProject } from "@audit/application/projects/commands"
import { defaultWorkspaceSettings } from "@audit/domain/identity/schema"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, PASSWORD, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { type RunningServer, startServer } from "../src/main.ts"
import { Hono } from "hono"
import type { AppEnv } from "../src/presentation/http/env.ts"
import { requestId } from "../src/presentation/http/middleware/request-id.ts"
import { securityHeaders } from "../src/presentation/http/middleware/security-headers.ts"

let db: TestDatabase
let running: RunningServer
let origin: string
let webDist: string
/** The owner's session cookie. */
let cookie: string
/** A plain member's session cookie. */
let memberCookie: string
/** A project the owner may upload onto. */
let projectId: string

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
  // The over-limit upload is answered before its body is read, which keeps Bun from stopping
  // gracefully; a short grace keeps teardown quick.
  running = await startServer(
    { ...db.config, port, url: new URL(origin), webDist },
    { gracefulStopMs: 500 },
  )
  const owner = await setupWorkspace(db)
  const member = await addPerson(db, owner, "Shell Member", "member")
  cookie = await signIn(owner.email)
  memberCookie = await signIn(member.email)
  const project = await runAs(
    db,
    owner.actor,
  )(createProject.execute({ key: "SHELL", name: "Shell", visibility: "workspace" }))
  projectId = project.id
}, 60_000)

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

afterAll(async () => {
  await running?.stop()
  await db?.drop()
  await rm(webDist, { recursive: true, force: true })
})

/** Sends `bytes` with `Transfer-Encoding: chunked`: a stream body carries no `Content-Length`. */
const chunked = (bytes: Uint8Array) => {
  const size = 256 * 1024
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close()
      controller.enqueue(bytes.subarray(offset, offset + size))
      offset += size
    },
  })
}

const BOUNDARY = "audit-test-boundary"
const CHUNK = 1024 * 1024

/** A multipart body whose `file` part is `size` zero bytes, generated as it is sent. */
const multipartOf = (name: string, size: number) => {
  const encoder = new TextEncoder()
  const head = encoder.encode(
    `--${BOUNDARY}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\n` +
      "content-type: application/octet-stream\r\n\r\n",
  )
  const tail = encoder.encode(`\r\n--${BOUNDARY}--\r\n`)
  const zeros = new Uint8Array(CHUNK)
  let sent = -1
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === -1) {
        controller.enqueue(head)
        sent = 0
      } else if (sent < size) {
        const length = Math.min(CHUNK, size - sent)
        controller.enqueue(zeros.subarray(0, length))
        sent += length
      } else {
        controller.enqueue(tail)
        controller.close()
      }
    },
  })
}

/** A multipart body that starts and never ends: only a route that answers first can reply. */
const endless = () =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          `--${BOUNDARY}\r\ncontent-disposition: form-data; name="file"; filename="x.bin"\r\n\r\n`,
        ),
      )
    },
    pull: () => new Promise<void>(() => undefined),
  })

const setUploadLimitMb = async (uploadLimitMb: number) => {
  const response = await fetch(`${origin}/api/workspace`, {
    method: "PATCH",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({ settings: { ...defaultWorkspaceSettings, uploadLimitMb } }),
  })
  expect(response.status).toBe(200)
}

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

  test("a known API path called with the wrong method is a 405 naming the allowed methods", async () => {
    const response = await fetch(`${origin}/api/chat/channels`, {
      method: "DELETE",
      headers: { cookie, origin },
    })
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET, HEAD, POST")
    expect(response.headers.get("cache-control")).toBe("no-store")
  })

  test("an unsupported request content type is refused without echoing it", async () => {
    const response = await fetch(`${origin}/api/docs/import`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "text/x-reflected-marker" },
      body: "{}",
    })
    expect(response.status).toBe(415)
    expect(await response.text()).not.toContain("x-reflected-marker")
  })

  test("a path with a NUL byte is a 400, not a crash", async () => {
    const response = await fetch(`${origin}/%00`)
    expect(response.status).toBe(400)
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

  test("an upload over the limit is refused by its bytes, even chunked without a length", async () => {
    await setUploadLimitMb(1)
    // A well-formed form, so only the size can refuse it: 1 MB limit + 1 MB multipart allowance.
    const form = new FormData()
    form.set("file", new File([new Uint8Array(3 * 1024 * 1024)], "big.bin"))
    const encoded = new Response(form)
    const response = await fetch(`${origin}/api/files?parentId=${projectId}`, {
      method: "POST",
      headers: { cookie, origin, "content-type": encoded.headers.get("content-type") ?? "" },
      body: chunked(new Uint8Array(await encoded.arrayBuffer())),
    })
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({
      _tag: "ValidationError",
      message: "The file is larger than the upload limit",
    })
  })

  test("an upload onto a parent the user cannot see is refused before its body is read", async () => {
    const response = await fetch(`${origin}/api/files?parentId=${Bun.randomUUIDv7()}`, {
      method: "POST",
      headers: { cookie, origin, "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
      body: endless(),
      signal: AbortSignal.timeout(5_000),
    })
    expect(response.status).toBe(404)
  })

  test("a logo from a member is refused before its body is read", async () => {
    const response = await fetch(`${origin}/api/admin/branding/logo`, {
      method: "POST",
      headers: {
        cookie: memberCookie,
        origin,
        "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
      },
      body: endless(),
      signal: AbortSignal.timeout(5_000),
    })
    expect(response.status).toBe(403)
  })

  test("an upload above Bun's default body cap streams to disk and is stored intact", async () => {
    await setUploadLimitMb(200)
    const size = 130 * 1024 * 1024
    const response = await fetch(`${origin}/api/files?parentId=${projectId}`, {
      method: "POST",
      headers: { cookie, origin, "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
      body: multipartOf("large.bin", size),
    })
    expect(response.status).toBe(201)
    const ref = (await response.json()) as { id: string; size: number }
    expect(ref.size).toBe(size)
    const [row] = await db.superuser`select sha256 from files where id = ${ref.id}`
    const expected = new Bun.CryptoHasher("sha256")
    const zeros = new Uint8Array(CHUNK)
    for (let sent = 0; sent < size; sent += CHUNK) {
      expected.update(zeros.subarray(0, Math.min(CHUNK, size - sent)))
    }
    expect(row.sha256).toBe(expected.digest("hex"))
  }, 60_000)

  test("a JSON body over 16 MiB is refused with 413", async () => {
    const response = await fetch(`${origin}/api/docs/import`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ markdown: "x".repeat(17 * 1024 * 1024) }),
    })
    expect(response.status).toBe(413)
  })

  test("a plain GET on the RPC endpoint is told to upgrade", async () => {
    const response = await fetch(`${origin}/rpc`)
    expect(response.status).toBe(426)
    expect(response.headers.get("upgrade")).toBe("websocket")
  })
})

/** The shell's header middleware alone, for public URLs the shared server does not use. */
const headersApp = (url: string, hsts: boolean) => {
  const app = new Hono<AppEnv>()
  app.use(requestId, securityHeaders({ url: new URL(url), hsts }))
  app.get("/healthz", (c) => c.text("ok"))
  return app
}

describe("Strict-Transport-Security", () => {
  test("an HTTPS public URL sends HSTS on every response", async () => {
    const app = headersApp("https://audit.example.com", true)
    for (const path of ["/healthz", "/api/missing"]) {
      const response = await app.request(path)
      expect(response.headers.get("strict-transport-security")).toBe(
        "max-age=31536000; includeSubDomains",
      )
    }
  })

  test("a plain HTTP public URL never sends HSTS", async () => {
    for (const path of ["/healthz", "/", "/api/setup"]) {
      const response = await fetch(`${origin}${path}`)
      expect(response.headers.get("strict-transport-security")).toBeNull()
    }
    const response = await headersApp("http://audit.example.com", true).request("/healthz")
    expect(response.headers.get("strict-transport-security")).toBeNull()
  })

  test("HSTS=false keeps it off on an HTTPS public URL", async () => {
    const response = await headersApp("https://audit.example.com", false).request("/healthz")
    expect(response.headers.get("strict-transport-security")).toBeNull()
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
  })
})

const createTeam = (key: string, slug: string) =>
  fetch(`${origin}/api/teams`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ name: slug, slug }),
  })

const readAllNotifications = (key: string) =>
  fetch(`${origin}/api/notifications/read-all`, {
    method: "POST",
    headers: { cookie, origin, "idempotency-key": key },
  })

describe("Idempotency-Key", () => {
  test("a retried write with the same key returns the first result and runs once", async () => {
    const first = await createTeam("http-retry", "http-retry")
    const second = await createTeam("http-retry", "http-retry")
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(await second.json()).toEqual(await first.json())
    const [row] = await db.superuser`select count(*)::int as n from teams where slug = 'http-retry'`
    expect(row.n).toBe(1)
  })

  test("the same key on a different request is a 422", async () => {
    expect((await createTeam("http-other", "http-other-a")).status).toBe(200)
    const reused = await createTeam("http-other", "http-other-b")
    expect(reused.status).toBe(422)
    expect(await reused.json()).toMatchObject({ _tag: "ValidationError" })
  })

  test("a write without a result replays as 204", async () => {
    expect((await readAllNotifications("http-void")).status).toBe(204)
    expect((await readAllNotifications("http-void")).status).toBe(204)
  })

  test("a malformed key is a 400", async () => {
    expect((await createTeam("has space", "http-bad")).status).toBe(400)
  })
})
