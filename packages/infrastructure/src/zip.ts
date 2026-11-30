/**
 * The zip codec behind `VaultArchive` (PKWARE APPNOTE, stored and deflate only, no ZIP64).
 * Reading only touches slices of the `Blob`: the end of the zip for the central directory, then
 * each entry's local header and data. Inflation is capped at the entry's declared size, so a
 * declared size that lies fails as `corrupt` instead of filling memory. Writing emits each entry
 * as it arrives, then the central directory.
 */
import {
  VaultArchive,
  VaultArchiveError,
  type VaultArchiveErrorReason,
  type ZipEntry,
  type ZipFile,
} from "@audit/application/vault/ports"
import { Effect, Layer, Stream } from "effect"
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib"

const LOCAL_HEADER_SIGNATURE = 0x04034b50
const CENTRAL_HEADER_SIGNATURE = 0x02014b50
const END_SIGNATURE = 0x06054b50
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50

const LOCAL_HEADER_SIZE = 30
const CENTRAL_HEADER_SIZE = 46
const END_SIZE = 22
const ZIP64_LOCATOR_SIZE = 20
/** The end record plus the longest comment it can carry. */
const END_SEARCH_SIZE = END_SIZE + 0xffff

const FLAG_ENCRYPTED = 0x0001
const FLAG_UTF8 = 0x0800
const METHOD_STORED = 0
const METHOD_DEFLATE = 8
/** Version 2.0: deflate, folders. */
const VERSION = 20
/** "Made by" Unix, so readers take the mode from the external attributes. */
const VERSION_MADE_BY = (3 << 8) | VERSION
const MODE_TYPE_MASK = 0o170000
const MODE_SYMLINK = 0o120000
const MODE_FILE = 0o100644
/** 1980-01-01 00:00, the DOS epoch: written zips do not depend on the clock. */
const DOS_TIME = 0
const DOS_DATE = (1 << 5) | 1

/** Values from 0xFFFF/0xFFFFFFFF up mean "see the ZIP64 record", which is not supported. */
const MAX_16 = 0xffff
const MAX_32 = 0xffffffff

const fail = (reason: VaultArchiveErrorReason, entry = "") =>
  Effect.fail(new VaultArchiveError({ reason, entry }))

/** Bytes `start` to `end` of the zip; shorter when the zip ends first. */
const slice = (zip: Blob, start: number, end: number) =>
  Effect.promise(() =>
    zip
      .slice(start, end)
      .arrayBuffer()
      .then((buffer) => new Uint8Array(buffer)),
  )

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

/** Code page 437 above 0x7F: the encoding of names written without the UTF-8 flag. */
const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0"

const decodeCp437 = (bytes: Uint8Array): string => {
  let name = ""
  for (const byte of bytes)
    name += byte < 0x80 ? String.fromCharCode(byte) : CP437_HIGH[byte - 0x80]
  return name
}

const utf8 = new TextDecoder("utf-8")
const utf8Encoder = new TextEncoder()

const findEnd = (tail: DataView): number => {
  for (let at = tail.byteLength - END_SIZE; at >= 0; at--) {
    if (tail.getUint32(at, true) === END_SIGNATURE) return at
  }
  return -1
}

const list = (zip: Blob, options: { readonly maxEntries: number }) =>
  Effect.gen(function* () {
    const tailStart = Math.max(0, zip.size - END_SEARCH_SIZE)
    const tailBytes = yield* slice(zip, tailStart, zip.size)
    const tail = view(tailBytes)
    const endAt = findEnd(tail)
    if (endAt < 0) return yield* fail("not_a_zip")
    const disk = tail.getUint16(endAt + 4, true)
    const directoryDisk = tail.getUint16(endAt + 6, true)
    const diskEntries = tail.getUint16(endAt + 8, true)
    const total = tail.getUint16(endAt + 10, true)
    const directorySize = tail.getUint32(endAt + 12, true)
    const directoryOffset = tail.getUint32(endAt + 16, true)
    const zip64Locator =
      endAt >= ZIP64_LOCATOR_SIZE &&
      tail.getUint32(endAt - ZIP64_LOCATOR_SIZE, true) === ZIP64_LOCATOR_SIGNATURE
    if (
      zip64Locator ||
      total === MAX_16 ||
      diskEntries === MAX_16 ||
      directorySize === MAX_32 ||
      directoryOffset === MAX_32
    ) {
      return yield* fail("unsupported")
    }
    // Split archives are not supported either.
    if (disk !== 0 || directoryDisk !== 0 || diskEntries !== total)
      return yield* fail("unsupported")
    if (total > options.maxEntries) return yield* fail("too_many_entries")
    const endPosition = tailStart + endAt
    if (directoryOffset + directorySize > endPosition) return yield* fail("not_a_zip")

    const directoryBytes = yield* slice(zip, directoryOffset, directoryOffset + directorySize)
    const directory = view(directoryBytes)
    const entries: Array<ZipEntry> = []
    let at = 0
    for (let index = 0; index < total; index++) {
      if (at + CENTRAL_HEADER_SIZE > directorySize) return yield* fail("not_a_zip")
      if (directory.getUint32(at, true) !== CENTRAL_HEADER_SIGNATURE)
        return yield* fail("not_a_zip")
      const flags = directory.getUint16(at + 8, true)
      const method = directory.getUint16(at + 10, true)
      const checksum = directory.getUint32(at + 16, true)
      const compressedSize = directory.getUint32(at + 20, true)
      const size = directory.getUint32(at + 24, true)
      const nameLength = directory.getUint16(at + 28, true)
      const extraLength = directory.getUint16(at + 30, true)
      const commentLength = directory.getUint16(at + 32, true)
      const attributes = directory.getUint32(at + 38, true)
      const offset = directory.getUint32(at + 42, true)
      const nameStart = at + CENTRAL_HEADER_SIZE
      const next = nameStart + nameLength + extraLength + commentLength
      if (next > directorySize) return yield* fail("not_a_zip")
      const nameBytes = directoryBytes.subarray(nameStart, nameStart + nameLength)
      const name = (flags & FLAG_UTF8) !== 0 ? utf8.decode(nameBytes) : decodeCp437(nameBytes)
      if (compressedSize === MAX_32 || size === MAX_32 || offset === MAX_32) {
        return yield* fail("unsupported", name)
      }
      const mode = attributes >>> 16
      entries.push({
        name,
        directory: name.endsWith("/"),
        symlink: (mode & MODE_TYPE_MASK) === MODE_SYMLINK,
        encrypted: (flags & FLAG_ENCRYPTED) !== 0,
        method,
        size,
        compressedSize,
        offset,
        crc32: checksum,
      })
      at = next
    }
    return entries as ReadonlyArray<ZipEntry>
  })

const inflate = (data: Uint8Array, size: number): Uint8Array | null => {
  try {
    return inflateRawSync(data, { maxOutputLength: Math.max(size, 1) })
  } catch {
    return null
  }
}

const read = (zip: Blob, entry: ZipEntry) =>
  Effect.gen(function* () {
    if (entry.encrypted || (entry.method !== METHOD_STORED && entry.method !== METHOD_DEFLATE)) {
      return yield* fail("unsupported", entry.name)
    }
    const headerBytes = yield* slice(zip, entry.offset, entry.offset + LOCAL_HEADER_SIZE)
    if (headerBytes.byteLength < LOCAL_HEADER_SIZE) return yield* fail("corrupt", entry.name)
    const header = view(headerBytes)
    if (header.getUint32(0, true) !== LOCAL_HEADER_SIGNATURE)
      return yield* fail("corrupt", entry.name)
    const dataStart =
      entry.offset + LOCAL_HEADER_SIZE + header.getUint16(26, true) + header.getUint16(28, true)
    const dataEnd = dataStart + entry.compressedSize
    if (dataEnd > zip.size) return yield* fail("corrupt", entry.name)
    const data = yield* slice(zip, dataStart, dataEnd)
    if (entry.method === METHOD_STORED && entry.compressedSize !== entry.size) {
      return yield* fail("corrupt", entry.name)
    }
    const output = entry.method === METHOD_STORED ? data : inflate(data, entry.size)
    if (output === null || output.byteLength !== entry.size || crc32(output) !== entry.crc32) {
      return yield* fail("corrupt", entry.name)
    }
    return output
  })

interface CentralRecord {
  readonly name: Uint8Array
  readonly method: number
  readonly checksum: number
  readonly compressedSize: number
  readonly size: number
  readonly offset: number
}

const localHeader = (record: CentralRecord): Uint8Array => {
  const bytes = new Uint8Array(LOCAL_HEADER_SIZE + record.name.byteLength)
  const header = view(bytes)
  header.setUint32(0, LOCAL_HEADER_SIGNATURE, true)
  header.setUint16(4, VERSION, true)
  header.setUint16(6, FLAG_UTF8, true)
  header.setUint16(8, record.method, true)
  header.setUint16(10, DOS_TIME, true)
  header.setUint16(12, DOS_DATE, true)
  header.setUint32(14, record.checksum, true)
  header.setUint32(18, record.compressedSize, true)
  header.setUint32(22, record.size, true)
  header.setUint16(26, record.name.byteLength, true)
  header.setUint16(28, 0, true)
  bytes.set(record.name, LOCAL_HEADER_SIZE)
  return bytes
}

const centralDirectory = (records: ReadonlyArray<CentralRecord>, start: number): Uint8Array => {
  let directorySize = 0
  for (const record of records) directorySize += CENTRAL_HEADER_SIZE + record.name.byteLength
  if (start + directorySize + END_SIZE > MAX_32) throw new Error("zip over 4 GiB")
  const bytes = new Uint8Array(directorySize + END_SIZE)
  const directory = view(bytes)
  let at = 0
  for (const record of records) {
    directory.setUint32(at, CENTRAL_HEADER_SIGNATURE, true)
    directory.setUint16(at + 4, VERSION_MADE_BY, true)
    directory.setUint16(at + 6, VERSION, true)
    directory.setUint16(at + 8, FLAG_UTF8, true)
    directory.setUint16(at + 10, record.method, true)
    directory.setUint16(at + 12, DOS_TIME, true)
    directory.setUint16(at + 14, DOS_DATE, true)
    directory.setUint32(at + 16, record.checksum, true)
    directory.setUint32(at + 20, record.compressedSize, true)
    directory.setUint32(at + 24, record.size, true)
    directory.setUint16(at + 28, record.name.byteLength, true)
    // Extra, comment, disk, internal attributes: 0.
    directory.setUint32(at + 38, (MODE_FILE << 16) >>> 0, true)
    directory.setUint32(at + 42, record.offset, true)
    bytes.set(record.name, at + CENTRAL_HEADER_SIZE)
    at += CENTRAL_HEADER_SIZE + record.name.byteLength
  }
  directory.setUint32(at, END_SIGNATURE, true)
  directory.setUint16(at + 8, records.length, true)
  directory.setUint16(at + 10, records.length, true)
  directory.setUint32(at + 12, directorySize, true)
  directory.setUint32(at + 16, start, true)
  return bytes
}

const write = <E, R>(files: Stream.Stream<ZipFile, E, R>): Stream.Stream<Uint8Array, E, R> =>
  Stream.suspend(() => {
    const records: Array<CentralRecord> = []
    let offset = 0
    const entry = (file: ZipFile) =>
      Effect.gen(function* () {
        const content =
          file.content instanceof Uint8Array
            ? file.content
            : new Uint8Array(yield* Effect.promise(() => (file.content as Blob).arrayBuffer()))
        const name = utf8Encoder.encode(file.path)
        if (name.byteLength > MAX_16)
          return yield* Effect.die(new Error(`zip name too long: ${file.path}`))
        if (records.length + 1 >= MAX_16)
          return yield* Effect.die(new Error("zip over 65,534 entries"))
        const data = file.compress ? deflateRawSync(content) : content
        const record: CentralRecord = {
          name,
          method: file.compress ? METHOD_DEFLATE : METHOD_STORED,
          checksum: crc32(content),
          compressedSize: data.byteLength,
          size: content.byteLength,
          offset,
        }
        const header = localHeader(record)
        const next = offset + header.byteLength + data.byteLength
        if (next >= MAX_32) return yield* Effect.die(new Error("zip over 4 GiB"))
        records.push(record)
        offset = next
        return [header, data] as const
      })
    return files.pipe(
      Stream.mapEffect(entry),
      Stream.flattenIterable,
      Stream.concat(Stream.fromEffect(Effect.sync(() => centralDirectory(records, offset)))),
    )
  })

export const vaultArchiveLayer = Layer.succeed(VaultArchive, { list, read, write })
