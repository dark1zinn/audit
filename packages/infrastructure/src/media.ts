/**
 * Uploaded-content processing: MIME sniffing (file-type), SHA-256 and WebP thumbnails (Bun.Image).
 * Content arrives as a `Blob` (usually a file staged on disk) and is read as a stream or a prefix,
 * never whole, except to decode an image of bounded size for its thumbnail.
 */
import { MediaProcessor } from "@audit/application/files/ports"
import { Effect, Layer } from "effect"
import { fileTypeFromBlob } from "file-type"

/** Images above this many pixels get no thumbnail (decoding them costs too much memory). */
const THUMBNAIL_MAX_PIXELS = 40_000_000
/** Image files above this size get no thumbnail: decoding reads the whole file into memory. */
const THUMBNAIL_MAX_BYTES = 64 * 1024 * 1024
const THUMBNAIL_SIZE = 512
const THUMBNAIL_MIMES: Record<string, true> = {
  "image/png": true,
  "image/jpeg": true,
  "image/webp": true,
  "image/gif": true,
  "image/bmp": true,
}

/** The type a file is served as: sniffed from its first bytes, else plain text or opaque binary. */
const sniffMime = async (content: Blob): Promise<string> => {
  const detected = await fileTypeFromBlob(content)
  if (detected !== undefined) return detected.mime
  const sample = await content.slice(0, 8192).bytes()
  if (sample.includes(0)) return "application/octet-stream"
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample)
    return "text/plain; charset=utf-8"
  } catch {
    return "application/octet-stream"
  }
}

const sha256Hex = async (content: Blob): Promise<string> => {
  const hasher = new Bun.CryptoHasher("sha256")
  for await (const chunk of content.stream()) hasher.update(chunk)
  return hasher.digest("hex")
}

/**
 * A WebP thumbnail of an image, or `null` when there is none: unsupported formats, undecodable
 * data and images over the size or pixel cap all just go without one.
 */
const makeThumbnail = async (content: Blob, mime: string): Promise<Uint8Array | null> => {
  if (THUMBNAIL_MIMES[mime] !== true || content.size > THUMBNAIL_MAX_BYTES) return null
  try {
    return await new Bun.Image(content, { maxPixels: THUMBNAIL_MAX_PIXELS })
      .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 80 })
      .bytes()
  } catch {
    return null
  }
}

export const mediaProcessorLayer = Layer.succeed(MediaProcessor, {
  sha256Hex: (content) => Effect.promise(() => sha256Hex(content)),
  thumbnail: (content, mime) => Effect.promise(() => makeThumbnail(content, mime)),
  sniffMime: (content) => Effect.promise(() => sniffMime(content)),
})
