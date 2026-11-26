/**
 * Ports for uploaded bytes: the MIME type comes from the content, never the client; the digest and
 * thumbnail are derived from the same bytes.
 */
import { Context, type Effect } from "effect"

export interface MediaProcessorShape {
  /** Hex SHA-256 of the bytes. */
  readonly sha256Hex: (bytes: Uint8Array) => Effect.Effect<string>
  /**
   * A WebP thumbnail of an image, or `null` when there is none: unsupported formats, undecodable
   * data and oversized images all go without one.
   */
  readonly thumbnail: (bytes: Uint8Array, mime: string) => Effect.Effect<Uint8Array | null>
  /** The type a file is served as: sniffed from its bytes, else plain text or opaque binary. */
  readonly sniffMime: (bytes: Uint8Array) => Effect.Effect<string>
}

export class MediaProcessor extends Context.Service<MediaProcessor, MediaProcessorShape>()(
  "@audit/application/MediaProcessor",
) {}
