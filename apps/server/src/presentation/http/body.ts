import type { Context } from "hono"
import type { AppEnv } from "./env.ts"

/**
 * The largest JSON request body accepted. The biggest contract fields are 2,000,000-character
 * strings (doc import, calendar import); escaped as `\uXXXX` that is up to 12 MB.
 */
export const JSON_BODY_LIMIT = 16 * 1024 * 1024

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
