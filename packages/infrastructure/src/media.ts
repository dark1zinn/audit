/**
 * Uploaded-byte processing: MIME sniffing (file-type), SHA-256 and WebP thumbnails (Bun.Image).
 */
import { MediaProcessor } from "@audit/application/files/ports"
import { Effect, Layer } from "effect"
import { fileTypeFromBuffer } from "file-type"

/** Images above this many pixels get no thumbnail (decoding them costs too much memory). */
const THUMBNAIL_MAX_PIXELS = 40_000_000
const THUMBNAIL_SIZE = 512
const THUMBNAIL_MIMES: Record<string, true> = {
  "image/png": true,
  "image/jpeg": true,
  "image/webp": true,
  "image/gif": true,
  "image/bmp": true,
}

/** The type a file is served as: sniffed from its bytes, else plain text or opaque binary. */
const sniffMime = async (bytes: Uint8Array): Promise<string> => {
  const detected = await fileTypeFromBuffer(bytes)
  if (detected !== undefined) return detected.mime
  const sample = bytes.subarray(0, 8192)
  if (sample.includes(0)) return "application/octet-stream"
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample)
    return "text/plain; charset=utf-8"
  } catch {
    return "application/octet-stream"
  }
}

const sha256Hex = (bytes: Uint8Array): string =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

/**
 * A WebP thumbnail of an image, or `null` when there is none: unsupported formats, undecodable
 * data and images over the pixel cap all just go without one.
 */
const makeThumbnail = async (bytes: Uint8Array, mime: string): Promise<Uint8Array | null> => {
  if (THUMBNAIL_MIMES[mime] !== true) return null
  try {
    return await new Bun.Image(bytes, { maxPixels: THUMBNAIL_MAX_PIXELS })
      .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 80 })
      .bytes()
  } catch {
    return null
  }
}

export const mediaProcessorLayer = Layer.succeed(MediaProcessor, {
  sha256Hex: (bytes) => Effect.sync(() => sha256Hex(bytes)),
  thumbnail: (bytes, mime) => Effect.promise(() => makeThumbnail(bytes, mime)),
  sniffMime: (bytes) => Effect.promise(() => sniffMime(bytes)),
})
