import { describe, expect, test } from "bun:test"
import { VaultArchive, type ZipEntry, type ZipFile } from "@audit/application/vault/ports"
import { vaultArchiveLayer } from "@audit/infrastructure/zip"
import { Effect, Stream } from "effect"
import { crc32, deflateRawSync } from "node:zlib"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const archive = await Effect.runPromise(
  Effect.service(VaultArchive).pipe(Effect.provide(vaultArchiveLayer)),
)

const zipOf = async (files: ReadonlyArray<ZipFile>): Promise<Uint8Array> => {
  const chunks = await Effect.runPromise(
    Stream.runCollect(archive.write(Stream.fromIterable(files))),
  )
  return new Uint8Array(await new Blob(chunks).arrayBuffer())
}

const list = (zip: Uint8Array, maxEntries = 100) =>
  Effect.runPromise(archive.list(new Blob([zip]), { maxEntries }))

const listError = (zip: Uint8Array, maxEntries = 100) =>
  Effect.runPromise(Effect.flip(archive.list(new Blob([zip]), { maxEntries })))

const read = (zip: Uint8Array, entry: ZipEntry) =>
  Effect.runPromise(archive.read(new Blob([zip]), entry))

const readError = (zip: Uint8Array, entry: ZipEntry) =>
  Effect.runPromise(Effect.flip(archive.read(new Blob([zip]), entry)))

const text = (value: string) => new TextEncoder().encode(value)

/** Bytes that do not compress, from a fixed seed. */
const noise = (length: number): Uint8Array => {
  const bytes = new Uint8Array(length)
  let state = 0x12345678
  for (let index = 0; index < length; index++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    bytes[index] = state >>> 24
  }
  return bytes
}

interface RawEntry {
  readonly name: Uint8Array
  readonly data: Uint8Array
  readonly size?: number
  readonly method?: number
  readonly flags?: number
  readonly mode?: number
  readonly localExtra?: Uint8Array
  readonly centralExtra?: Uint8Array
}

/** A zip built by hand, independent of the codec's writer. */
const handZip = (
  entries: ReadonlyArray<RawEntry>,
  options: { readonly comment?: Uint8Array; readonly declaredCount?: number } = {},
): Uint8Array => {
  const parts: Array<Uint8Array> = []
  const central: Array<Uint8Array> = []
  let offset = 0
  for (const entry of entries) {
    const localExtra = entry.localExtra ?? new Uint8Array()
    const centralExtra = entry.centralExtra ?? new Uint8Array()
    const size = entry.size ?? entry.data.byteLength
    const checksum = crc32(entry.data)
    const method = entry.method ?? 0
    const compressed = method === 8 ? deflateRawSync(entry.data) : entry.data
    const local = new Uint8Array(30 + entry.name.byteLength + localExtra.byteLength)
    const l = new DataView(local.buffer)
    l.setUint32(0, 0x04034b50, true)
    l.setUint16(4, 20, true)
    l.setUint16(6, entry.flags ?? 0, true)
    l.setUint16(8, method, true)
    l.setUint32(14, checksum, true)
    l.setUint32(18, compressed.byteLength, true)
    l.setUint32(22, size, true)
    l.setUint16(26, entry.name.byteLength, true)
    l.setUint16(28, localExtra.byteLength, true)
    local.set(entry.name, 30)
    local.set(localExtra, 30 + entry.name.byteLength)
    const header = new Uint8Array(46 + entry.name.byteLength + centralExtra.byteLength)
    const c = new DataView(header.buffer)
    c.setUint32(0, 0x02014b50, true)
    c.setUint16(4, (3 << 8) | 20, true)
    c.setUint16(6, 20, true)
    c.setUint16(8, entry.flags ?? 0, true)
    c.setUint16(10, method, true)
    c.setUint32(16, checksum, true)
    c.setUint32(20, compressed.byteLength, true)
    c.setUint32(24, size, true)
    c.setUint16(28, entry.name.byteLength, true)
    c.setUint16(30, centralExtra.byteLength, true)
    c.setUint32(38, ((entry.mode ?? 0o100644) << 16) >>> 0, true)
    c.setUint32(42, offset, true)
    header.set(entry.name, 46)
    header.set(centralExtra, 46 + entry.name.byteLength)
    parts.push(local, compressed)
    central.push(header)
    offset += local.byteLength + compressed.byteLength
  }
  const directorySize = central.reduce((sum, header) => sum + header.byteLength, 0)
  const comment = options.comment ?? new Uint8Array()
  const end = new Uint8Array(22 + comment.byteLength)
  const e = new DataView(end.buffer)
  const count = options.declaredCount ?? entries.length
  e.setUint32(0, 0x06054b50, true)
  e.setUint16(8, count, true)
  e.setUint16(10, count, true)
  e.setUint32(12, directorySize, true)
  e.setUint32(16, offset, true)
  e.setUint16(20, comment.byteLength, true)
  end.set(comment, 22)
  return new Uint8Array(Buffer.concat([...parts, ...central, end]))
}

describe("write, list and read", () => {
  test("round trips names, empty files, stored and deflated data", async () => {
    const big = noise(3 * 1024 * 1024)
    const files: ReadonlyArray<ZipFile> = [
      { path: "Notes/Café déjà vu.md", content: text("# Olá\n\nção ".repeat(500)), compress: true },
      { path: "Emoji 🎉/party 🥳.md", content: new Blob([text("🎉 party")]), compress: true },
      { path: "empty.md", content: new Uint8Array(), compress: true },
      { path: "empty.bin", content: new Uint8Array(), compress: false },
      { path: "media/big.bin", content: new Blob([big]), compress: false },
      { path: "media/big-deflated.bin", content: big, compress: true },
    ]
    const zip = await zipOf(files)
    const entries = await list(zip)
    expect(entries.map((entry) => entry.name)).toEqual(files.map((file) => file.path))
    expect(entries.map((entry) => entry.method)).toEqual([8, 8, 8, 0, 0, 8])
    for (const [index, entry] of entries.entries()) {
      expect(entry).toMatchObject({ directory: false, symlink: false, encrypted: false })
      const file = files[index]!
      const expected =
        file.content instanceof Blob
          ? new Uint8Array(await file.content.arrayBuffer())
          : file.content
      expect(entry.size).toBe(expected.byteLength)
      expect(await read(zip, entry)).toEqual(expected)
    }
    expect(entries[0]!.compressedSize).toBeLessThan(entries[0]!.size)
  })

  test("an empty stream writes an empty zip", async () => {
    expect(await list(await zipOf([]))).toEqual([])
  })
})

describe("reading zips from other writers", () => {
  test("reads a hand-built zip: CP437 names, a folder, local extra fields and a comment", async () => {
    const zip = handZip(
      [
        {
          name: Uint8Array.from([...text("caf"), 0x82, ...text(".md")]),
          data: text("plain"),
          method: 0,
        },
        { name: text("folder/"), data: new Uint8Array(), mode: 0o040755 },
        {
          name: text("folder/notes.md"),
          data: text("deflated ".repeat(100)),
          method: 8,
          localExtra: new Uint8Array(13),
          centralExtra: new Uint8Array(4),
        },
      ],
      { comment: text("made by hand") },
    )
    const entries = await list(zip)
    expect(entries.map((entry) => [entry.name, entry.directory])).toEqual([
      ["café.md", false],
      ["folder/", true],
      ["folder/notes.md", false],
    ])
    expect(new TextDecoder().decode(await read(zip, entries[0]!))).toBe("plain")
    expect(new TextDecoder().decode(await read(zip, entries[2]!))).toBe("deflated ".repeat(100))
  })

  test.skipIf(Bun.which("zip") === null)("reads a zip made by the zip command", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zip-test-"))
    try {
      await writeFile(join(directory, "a.md"), "alpha ".repeat(1000))
      await writeFile(join(directory, "b.bin"), noise(10_000))
      const result = Bun.spawnSync(["zip", "-q", "-r", "out.zip", "a.md", "b.bin"], {
        cwd: directory,
      })
      expect(result.exitCode).toBe(0)
      const zip = await Bun.file(join(directory, "out.zip")).bytes()
      const entries = await list(zip)
      expect(entries.map((entry) => entry.name)).toEqual(["a.md", "b.bin"])
      expect(new TextDecoder().decode(await read(zip, entries[0]!))).toBe("alpha ".repeat(1000))
      expect(await read(zip, entries[1]!)).toEqual(noise(10_000))
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("detects symlinks from the Unix mode", async () => {
    const zip = handZip([
      { name: text("link"), data: text("target.md"), mode: 0o120777 },
      { name: text("file"), data: text("x"), mode: 0o100644 },
    ])
    expect((await list(zip)).map((entry) => entry.symlink)).toEqual([true, false])
  })
})

describe("refusing bad zips", () => {
  test("a zip bomb fails as corrupt", async () => {
    const zip = handZip([
      { name: text("bomb.md"), data: new Uint8Array(100 * 1024 * 1024), method: 8, size: 1024 },
    ])
    const [entry] = await list(zip)
    expect(entry!.size).toBe(1024)
    expect((await readError(zip, entry!)).reason).toBe("corrupt")
  })

  test("data shorter than declared fails as corrupt", async () => {
    const zip = handZip([{ name: text("short.md"), data: text("short"), method: 8, size: 1024 }])
    const [entry] = await list(zip)
    expect((await readError(zip, entry!)).reason).toBe("corrupt")
  })

  test("a wrong CRC-32 fails as corrupt", async () => {
    const zip = await zipOf([
      { path: "a.md", content: text("hello"), compress: true },
      { path: "b.bin", content: text("hello"), compress: false },
    ])
    for (const entry of await list(zip)) {
      expect((await readError(zip, { ...entry, crc32: (entry.crc32 ^ 1) >>> 0 })).reason).toBe(
        "corrupt",
      )
    }
  })

  test("an entry past the end of the zip fails as corrupt", async () => {
    const zip = await zipOf([{ path: "a.md", content: text("hello"), compress: false }])
    const [entry] = await list(zip)
    expect((await readError(zip, { ...entry!, offset: zip.byteLength - 10 })).reason).toBe(
      "corrupt",
    )
    expect((await readError(zip, { ...entry!, compressedSize: zip.byteLength })).reason).toBe(
      "corrupt",
    )
  })

  test("truncated or garbage data is not a zip", async () => {
    const zip = await zipOf([{ path: "a.md", content: noise(5000), compress: false }])
    expect((await listError(zip.subarray(0, zip.byteLength / 2))).reason).toBe("not_a_zip")
    expect((await listError(zip.subarray(0, zip.byteLength - 1))).reason).toBe("not_a_zip")
    expect((await listError(text("not a zip at all ".repeat(100)))).reason).toBe("not_a_zip")
    expect((await listError(new Uint8Array())).reason).toBe("not_a_zip")
  })

  test("a directory outside the zip or running past its end is not a zip", async () => {
    const zip = handZip([{ name: text("a.md"), data: text("hello") }])
    const outside = zip.slice()
    const end = new DataView(outside.buffer, outside.byteLength - 22)
    end.setUint32(16, outside.byteLength, true)
    expect((await listError(outside)).reason).toBe("not_a_zip")
    expect(
      (await listError(handZip([{ name: text("a.md"), data: text("x") }], { declaredCount: 2 })))
        .reason,
    ).toBe("not_a_zip")
  })

  test("more entries than allowed fail before the directory is read", async () => {
    const zip = await zipOf([
      { path: "a.md", content: text("a"), compress: false },
      { path: "b.md", content: text("b"), compress: false },
    ])
    expect((await listError(zip, 1)).reason).toBe("too_many_entries")
    // A declared count over the limit wins even when the directory it points to is garbage.
    const lying = handZip([{ name: text("a.md"), data: text("x") }], { declaredCount: 60_000 })
    new DataView(lying.buffer, lying.byteLength - 22).setUint32(16, 0x7fffffff, true)
    expect((await listError(lying, 10)).reason).toBe("too_many_entries")
  })

  test("ZIP64 is unsupported", async () => {
    const zip = handZip([{ name: text("a.md"), data: text("x") }])
    const marked = zip.slice()
    new DataView(marked.buffer, marked.byteLength - 22).setUint32(12, 0xffffffff, true)
    expect((await listError(marked)).reason).toBe("unsupported")
    const sized = handZip([{ name: text("a.md"), data: text("x"), size: 0xffffffff }])
    expect(await listError(sized)).toMatchObject({ reason: "unsupported", entry: "a.md" })
  })

  test("encrypted entries and other methods are unsupported on read", async () => {
    const zip = handZip([
      { name: text("secret.md"), data: text("x"), flags: 0x0001 },
      { name: text("lzma.md"), data: text("x"), method: 14 },
    ])
    const [secret, lzma] = await list(zip)
    expect(secret!.encrypted).toBe(true)
    expect(await readError(zip, secret!)).toMatchObject({
      reason: "unsupported",
      entry: "secret.md",
    })
    expect((await readError(zip, lzma!)).reason).toBe("unsupported")
  })
})
