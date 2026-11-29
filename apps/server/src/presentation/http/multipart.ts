/**
 * Streaming `multipart/form-data` for uploads. The `file` part is written to a temporary file as
 * it arrives, so memory stays flat whatever the upload's size, and the byte limit counts the bytes
 * actually received (a chunked body has no `Content-Length`), stopping the read as soon as it is
 * passed. Text fields are kept in memory, a few bytes each.
 */
import { randomUUID } from "node:crypto"
import { type FileHandle, mkdir, open, rm } from "node:fs/promises"
import { join } from "node:path"

export interface StagedFile {
  /** The client's file name, as sent. */
  readonly name: string
  /** Where the bytes were staged; removed by `discard`. */
  readonly path: string
}

export interface StagedForm {
  readonly fields: ReadonlyMap<string, string>
  /** The part named `file`; absent when the form had none. */
  readonly file: StagedFile | undefined
  /** Removes the staged file. Call it once the upload was handled, whatever the outcome. */
  readonly discard: () => Promise<void>
}

export type StageResult = StagedForm | "too-large" | "malformed"

/** Text fields are ids and the like; a form needing more is not one of ours. */
const MAX_FIELD_BYTES = 4096
const MAX_FIELDS = 16
const MAX_HEADER_BYTES = 8192
const HEADER_END = Buffer.from("\r\n\r\n")

const boundaryOf = (contentType: string): string | undefined => {
  if (!/^multipart\/form-data\s*;/i.test(contentType)) return undefined
  const match = /;\s*boundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))/i.exec(contentType)
  return match?.[1] ?? match?.[2]
}

const dispositionParam = (headers: string, param: "name" | "filename"): string | undefined => {
  const disposition = /^content-disposition:\s*form-data(.*)$/im.exec(headers)?.[1]
  if (disposition === undefined) return undefined
  return new RegExp(`;\\s*${param}="([^"]*)"`, "i").exec(disposition)?.[1]
}

type Part =
  | { readonly kind: "file"; readonly name: string; readonly handle: FileHandle }
  | { readonly kind: "field"; readonly name: string; readonly chunks: Buffer[]; size: number }
  | { readonly kind: "skip" }

/**
 * Reads a multipart request body of at most `maxBytes` (as declared and as received), staging the
 * `file` part under `dir`. `too-large` and `malformed` leave nothing behind.
 */
export const stageMultipart = async (
  request: Request,
  options: { readonly maxBytes: number; readonly dir: string },
): Promise<StageResult> => {
  const boundary = boundaryOf(request.headers.get("content-type") ?? "")
  if (boundary === undefined || request.body === null) return "malformed"
  const declared = Number(request.headers.get("content-length") ?? Number.NaN)
  if (declared > options.maxBytes) return "too-large"

  await mkdir(options.dir, { recursive: true, mode: 0o700 })
  const path = join(options.dir, randomUUID())
  const reader = request.body.getReader()
  const delimiter = Buffer.from(`\r\n--${boundary}`)
  const fields = new Map<string, string>()
  let file: StagedFile | undefined
  let part: Part | undefined
  // A leading CRLF lets the opening boundary match the same delimiter as the others.
  let buffer: Buffer = Buffer.from("\r\n")
  let received = 0
  let state: "preamble" | "delimiter" | "headers" | "body" = "preamble"

  const abandon = async (result: "too-large" | "malformed"): Promise<StageResult> => {
    await reader.cancel().catch(() => undefined)
    if (part?.kind === "file") await part.handle.close().catch(() => undefined)
    await rm(path, { force: true })
    return result
  }

  /** Appends body bytes to the current part; false when the part outgrows what it may hold. */
  const consume = async (bytes: Buffer): Promise<boolean> => {
    if (part === undefined || bytes.length === 0) return true
    if (part.kind === "file") await part.handle.write(bytes)
    else if (part.kind === "field") {
      part.size += bytes.length
      if (part.size > MAX_FIELD_BYTES) return false
      part.chunks.push(Buffer.from(bytes))
    }
    return true
  }

  const finishPart = async (): Promise<void> => {
    if (part?.kind === "file") {
      await part.handle.close()
      file = { name: part.name, path }
    } else if (part?.kind === "field") {
      fields.set(part.name, Buffer.concat(part.chunks).toString("utf8"))
    }
    part = undefined
  }

  const startPart = async (headers: string): Promise<boolean> => {
    const name = dispositionParam(headers, "name")
    if (name === undefined) return false
    const filename = dispositionParam(headers, "filename")
    if (filename === undefined) {
      if (fields.size >= MAX_FIELDS) return false
      part = { kind: "field", name, chunks: [], size: 0 }
    } else if (name === "file" && file === undefined) {
      part = { kind: "file", name: filename, handle: await open(path, "wx", 0o600) }
    } else {
      part = { kind: "skip" }
    }
    return true
  }

  try {
    while (true) {
      // Parse what the buffer holds; `break` asks for more bytes.
      let complete = false
      while (true) {
        if (state === "preamble" || state === "body") {
          const index = buffer.indexOf(delimiter)
          // Keep a tail that may be the start of a delimiter split across chunks.
          const end = index === -1 ? Math.max(0, buffer.length - delimiter.length + 1) : index
          if (state === "body" && !(await consume(buffer.subarray(0, end)))) {
            return await abandon("malformed")
          }
          buffer = buffer.subarray(index === -1 ? end : index + delimiter.length)
          if (index === -1) break
          if (state === "body") await finishPart()
          state = "delimiter"
        } else if (state === "delimiter") {
          if (buffer.length < 2) break
          const next = buffer.toString("latin1", 0, 2)
          if (next === "--") {
            complete = true
            break
          }
          if (next !== "\r\n") return await abandon("malformed")
          buffer = buffer.subarray(2)
          state = "headers"
        } else {
          const index = buffer.indexOf(HEADER_END)
          if (index === -1) {
            if (buffer.length > MAX_HEADER_BYTES) return await abandon("malformed")
            break
          }
          if (!(await startPart(buffer.toString("utf8", 0, index)))) {
            return await abandon("malformed")
          }
          buffer = buffer.subarray(index + HEADER_END.length)
          state = "body"
        }
      }
      if (complete) break
      const { done, value } = await reader.read()
      if (done) return await abandon("malformed")
      received += value.byteLength
      if (received > options.maxBytes) return await abandon("too-large")
      buffer = buffer.length === 0 ? Buffer.from(value) : Buffer.concat([buffer, value])
    }
  } catch {
    // The client went away mid-upload, or the disk refused the write.
    return await abandon("malformed")
  }
  // Whatever follows the closing delimiter (an epilogue) is ignored.
  await reader.cancel().catch(() => undefined)
  return { fields, file, discard: () => rm(path, { force: true }) }
}
