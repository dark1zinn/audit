/**
 * Realtime subscriptions over the real `/rpc` socket: a subscriber who loses access to a scope has
 * their subscription ended, through the wiring the server actually runs. The test speaks Effect
 * RPC's JSON protocol directly: one `Request`, an `Ack` per `Chunk`, and the final `Exit`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createProject } from "@audit/application/projects/commands"
import type { ProjectId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, PASSWORD, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { type RunningServer, startServer } from "../src/main.ts"

let db: TestDatabase
let running: RunningServer
let origin: string
let ownerCookie: string
let memberCookie: string
let projectId: ProjectId

const freePort = (): number => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port ?? 0
  probe.stop(true)
  return port
}

const signIn = async (email: string) => {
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

beforeAll(async () => {
  db = await makeTestDatabase()
  const port = freePort()
  origin = `http://localhost:${port}`
  running = await startServer({ ...db.config, port, url: new URL(origin) }, { gracefulStopMs: 500 })
  const owner = await setupWorkspace(db)
  const member = await addPerson(db, owner, "Mia", "member")
  const project = await runAs(db, owner.actor)(createProject.execute({ key: "LIVE", name: "Live" }))
  projectId = project.id as ProjectId
  ownerCookie = await signIn(owner.email)
  memberCookie = await signIn(member.email)
}, 60_000)

afterAll(async () => {
  await running?.stop()
  await db?.drop()
})

interface RpcExit {
  readonly _tag: "Success" | "Failure"
  readonly cause?: ReadonlyArray<{ readonly _tag: string; readonly error?: { _tag: string } }>
}

/**
 * Opens `/rpc` with `cookie` and subscribes to `scopes`. Resolves once the server said hello;
 * `exit` settles with the subscription's end.
 */
const subscribe = async (cookie: string, scopes: ReadonlyArray<string>) => {
  const socket = new WebSocket(`${origin.replace("http", "ws")}/rpc`, {
    headers: { cookie, origin },
  } as Bun.WebSocketOptions)
  const hello = Promise.withResolvers<void>()
  const exit = Promise.withResolvers<RpcExit>()
  socket.addEventListener("open", () =>
    socket.send(
      JSON.stringify({
        _tag: "Request",
        id: "1",
        tag: "realtime.subscribe",
        payload: { scopes },
        headers: [],
      }),
    ),
  )
  socket.addEventListener("message", (message) => {
    const data = JSON.parse(String(message.data)) as
      | { _tag: "Chunk"; values: ReadonlyArray<{ _tag: string }> }
      | { _tag: "Exit"; exit: RpcExit }
      | { _tag: "Pong" }
    if (data._tag === "Chunk") {
      if (data.values.some((value) => value._tag === "Hello")) hello.resolve()
      socket.send(JSON.stringify({ _tag: "Ack", requestId: "1" }))
    } else if (data._tag === "Exit") {
      exit.resolve(data.exit)
    }
  })
  socket.addEventListener("close", (event) =>
    hello.reject(new Error(`socket closed before hello: ${event.code}`)),
  )
  await hello.promise
  return { exit: exit.promise, close: () => socket.close() }
}

describe("realtime over /rpc", () => {
  test("a subscriber who loses access to a subscribed project has the subscription ended", async () => {
    const member = await subscribe(memberCookie, ["workspace", "project:LIVE"])
    const owner = await subscribe(ownerCookie, ["workspace", "project:LIVE"])
    try {
      const restricted = await fetch(`${origin}/api/projects/${projectId}`, {
        method: "PATCH",
        headers: { cookie: ownerCookie, origin, "content-type": "application/json" },
        body: JSON.stringify({ visibility: "restricted" }),
      })
      expect(restricted.status).toBe(200)

      const exit = await member.exit
      expect(exit._tag).toBe("Failure")
      expect(exit.cause?.[0]?.error?._tag).toBe("Unauthorized")
      // The owner still reads the project: their subscription stays open. Staying open has no
      // signal to await, so a short real wait stands in for "not ended".
      const ownerEnded = await Promise.race([owner.exit, Bun.sleep(200).then(() => "open")])
      expect(ownerEnded).toBe("open")
    } finally {
      member.close()
      owner.close()
    }
  })
})
