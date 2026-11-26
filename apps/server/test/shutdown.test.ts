import { afterAll, expect, test } from "bun:test"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { startServer } from "../src/main.ts"

let db: TestDatabase | undefined

afterAll(async () => {
  await db?.drop()
}, 30_000)

test("stopping the server does not wait forever on a client that stalls mid-body", async () => {
  db = await makeTestDatabase()
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port ?? 0
  probe.stop(true)
  const origin = `http://localhost:${port}`
  const running = await startServer(
    { ...db.config, port, url: new URL(origin) },
    { gracefulStopMs: 500 },
  )

  // Announces a 100-byte JSON body and sends 10 bytes of it, so the request never completes.
  const socket = await Bun.connect({
    hostname: "localhost",
    port,
    socket: { data: () => {} },
  })
  socket.write(
    [
      "POST /api/auth/sign-in/email HTTP/1.1",
      `Host: localhost:${port}`,
      `Origin: ${origin}`,
      "Content-Type: application/json",
      "Content-Length: 100",
      "",
      '{"email":"',
    ].join("\r\n"),
  )
  // Bun exposes no hook for "request received", so give it a moment to parse the request head.
  await Bun.sleep(200)

  const started = performance.now()
  await running.stop()
  expect(performance.now() - started).toBeLessThan(3_000)
  socket.end()
}, 30_000)
