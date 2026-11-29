/**
 * File bytes behind one interface: a local volume or an S3-compatible store.
 */
import { Context, type Effect, Schema } from "effect"

export class BlobStoreError extends Schema.TaggedError<BlobStoreError>()("BlobStoreError", {
  operation: Schema.String,
  key: Schema.String,
  message: Schema.String,
}) {}

export interface BlobStoreShape {
  readonly put: (key: string, body: Blob | Uint8Array) => Effect.Effect<void, BlobStoreError>
  /** A Blob that streams lazily from the store, or `null` when the key does not exist. */
  readonly get: (key: string) => Effect.Effect<Blob | null, BlobStoreError>
  readonly delete: (key: string) => Effect.Effect<void, BlobStoreError>
}

export class BlobStore extends Context.Service<BlobStore, BlobStoreShape>()(
  "@audit/application/BlobStore",
) {}
