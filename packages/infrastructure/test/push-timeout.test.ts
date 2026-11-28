import { expect, test } from "bun:test"
import { PUSH_TIMEOUT_MS, postPushWithin } from "@audit/infrastructure/push/web-push"

test("a push endpoint that never answers is abandoned after the timeout", async () => {
  const { promise: hanging, resolve } = Promise.withResolvers<Response>()
  const endpoint = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => hanging })
  try {
    const started = performance.now()
    const outcome = await postPushWithin(100)(
      `http://127.0.0.1:${endpoint.port}/push`,
      {
        method: "POST",
        body: new Uint8Array([1]),
      },
      "127.0.0.1",
    ).then(
      () => "answered",
      (error: unknown) => (error instanceof Error ? error.name : "failed"),
    )
    expect(outcome).toBe("TimeoutError")
    expect(performance.now() - started).toBeLessThan(2_000)
    expect(PUSH_TIMEOUT_MS).toBeLessThanOrEqual(30_000)
  } finally {
    resolve(new Response(null, { status: 201 }))
    endpoint.stop(true)
  }
})
