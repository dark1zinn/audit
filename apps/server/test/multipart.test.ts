import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sweepStaging } from "../src/presentation/http/body.ts"
import { stageMultipart } from "../src/presentation/http/multipart.ts"

const BOUNDARY = "----splitboundary"
let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "audit-multipart-"))
})

afterAll(() => rm(dir, { recursive: true, force: true }))

const encoder = new TextEncoder()

const formBytes = (file: Uint8Array) =>
  new Uint8Array([
    ...encoder.encode(
      `preamble\r\n--${BOUNDARY}\r\ncontent-disposition: form-data; name="note"\r\n\r\nhello\r\n` +
        `--${BOUNDARY}\r\ncontent-disposition: form-data; name="file"; filename="a.bin"\r\n` +
        "content-type: application/octet-stream\r\n\r\n",
    ),
    ...file,
    ...encoder.encode(`\r\n--${BOUNDARY}--\r\nepilogue`),
  ])

/** A request whose body arrives `size` bytes at a time, counting the chunks read. */
const requestOf = (bytes: Uint8Array, size: number) => {
  const counter = { pulled: 0 }
  let offset = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close()
      counter.pulled++
      controller.enqueue(bytes.slice(offset, offset + size))
      offset += size
    },
  })
  const request = new Request("http://localhost/upload", {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
    body,
  })
  return { request, counter }
}

test("fields and the file survive a boundary split across every chunk edge", async () => {
  // Bytes that look like the start of the delimiter inside the file must stay file content.
  const file = new Uint8Array([...encoder.encode(`\r\n--${BOUNDARY.slice(0, 5)}x`), 0, 1, 2, 255])
  for (const size of [1, 2, 3, 7, 64]) {
    const { request } = requestOf(formBytes(file), size)
    const staged = await stageMultipart(request, { maxBytes: 1024 * 1024, dir })
    if (typeof staged === "string") throw new Error(`staging failed: ${staged}`)
    expect(staged.fields.get("note")).toBe("hello")
    expect(staged.file?.name).toBe("a.bin")
    expect(new Uint8Array(await Bun.file(staged.file!.path).arrayBuffer())).toEqual(file)
    await staged.discard()
  }
  expect(await readdir(dir)).toEqual([])
})

test("a body over the limit stops being read as soon as it passes it, leaving nothing", async () => {
  const file = new Uint8Array(1024 * 1024)
  const { request, counter } = requestOf(formBytes(file), 1024)
  expect(await stageMultipart(request, { maxBytes: 64 * 1024, dir })).toBe("too-large")
  // 64 KiB is 64 chunks; the stream may pull a couple ahead, far short of the whole 1 MiB.
  expect(counter.pulled).toBeLessThan(80)
  expect(await readdir(dir)).toEqual([])
})

test("a body cut off before the closing boundary is malformed and leaves nothing", async () => {
  const bytes = formBytes(new Uint8Array(4096))
  const { request } = requestOf(bytes.subarray(0, bytes.length - 20), 512)
  expect(await stageMultipart(request, { maxBytes: 1024 * 1024, dir })).toBe("malformed")
  expect(await readdir(dir)).toEqual([])
})

test("staging a large file keeps memory flat", async () => {
  const chunk = new Uint8Array(1024 * 1024)
  const size = 192 * chunk.length
  let sent = -1
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === -1) {
        controller.enqueue(
          encoder.encode(
            `--${BOUNDARY}\r\ncontent-disposition: form-data; name="file"; filename="big"\r\n\r\n`,
          ),
        )
        sent = 0
      } else if (sent < size) {
        controller.enqueue(chunk.slice())
        sent += chunk.length
      } else {
        controller.enqueue(encoder.encode(`\r\n--${BOUNDARY}--\r\n`))
        controller.close()
      }
    },
  })
  const request = new Request("http://localhost/upload", {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
    body,
  })
  Bun.gc(true)
  const before = process.memoryUsage().rss
  const staged = await stageMultipart(request, { maxBytes: 1024 * 1024 * 1024, dir })
  Bun.gc(true)
  const grown = process.memoryUsage().rss - before
  if (typeof staged === "string") throw new Error(`staging failed: ${staged}`)
  expect(Bun.file(staged.file!.path).size).toBe(size)
  await staged.discard()
  expect(grown).toBeLessThan(48 * 1024 * 1024)
}, 30_000)

test("the startup sweep removes stale staged files and keeps fresh ones", async () => {
  const sweepDir = await mkdtemp(join(tmpdir(), "audit-staging-"))
  try {
    const stale = join(sweepDir, "stale")
    const fresh = join(sweepDir, "fresh")
    await Bun.write(stale, "left by a crash")
    await Bun.write(fresh, "an upload in progress")
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000)
    await utimes(stale, dayAgo, dayAgo)
    expect(await sweepStaging(sweepDir, 60 * 60 * 1000)).toBe(1)
    expect(await readdir(sweepDir)).toEqual(["fresh"])
  } finally {
    await rm(sweepDir, { recursive: true, force: true })
  }
  // A missing staging directory (first start) is not an error.
  expect(await sweepStaging(join(tmpdir(), `absent-${Bun.randomUUIDv7()}`), 0)).toBe(0)
})
