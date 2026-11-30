import { readdir, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { MAX_UPLOAD_LIMIT_MB } from "@audit/domain/identity/schema"
import { VAULT_MAX_ZIP_BYTES } from "@audit/domain/docs/vault"
import type { Context } from "hono"
import type { AppEnv } from "./env.ts"

/** Where uploads are staged, under the data directory (on disk, not a tmpfs). */
export const stagingDir = (dataDir: string): string => join(dataDir, "upload-staging")

/**
 * Removes staged uploads left behind by a crash or a kill mid-upload: anything not written to for
 * `olderThanMs`. An upload in progress keeps writing, so it is never that old.
 */
export const sweepStaging = async (dir: string, olderThanMs: number): Promise<number> => {
  const names = await readdir(dir).catch(() => [] as string[])
  const cutoff = Date.now() - olderThanMs
  let removed = 0
  for (const name of names) {
    const path = join(dir, name)
    const info = await stat(path).catch(() => undefined)
    if (info === undefined || info.mtimeMs >= cutoff) continue
    await rm(path, { force: true, recursive: true })
    removed += 1
  }
  return removed
}

/**
 * The largest JSON request body accepted. The biggest contract fields are 2,000,000-character
 * strings (doc import, calendar import); escaped as `\uXXXX` that is up to 12 MB.
 */
export const JSON_BODY_LIMIT = 16 * 1024 * 1024

/** Allowance for multipart framing on top of an uploaded file. */
export const MULTIPART_OVERHEAD_BYTES = 1024 * 1024

/**
 * The server-wide request body cap (Bun's `maxRequestBodySize`): the largest upload any workspace
 * setting allows, or a vault `.zip`. Each route enforces its own, usually smaller, limit while it
 * streams the body.
 */
export const MAX_REQUEST_BODY_BYTES = Math.max(
  JSON_BODY_LIMIT,
  MAX_UPLOAD_LIMIT_MB * 1024 * 1024 + MULTIPART_OVERHEAD_BYTES,
  VAULT_MAX_ZIP_BYTES + MULTIPART_OVERHEAD_BYTES,
)

/**
 * Reads the request body, giving up as soon as it grows past `maxBytes`. The count is of bytes
 * actually received, so a chunked body or a `Content-Length` that understates it cannot get past.
 */
export const readLimited = async (
  c: Context<AppEnv>,
  maxBytes: number,
): Promise<Uint8Array | "too-large"> => {
  const body = c.req.raw.body
  if (body === null) return new Uint8Array()
  const reader = body.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      return "too-large"
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}
