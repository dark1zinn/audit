import { Context } from "effect"

export interface RequestMetaShape {
  readonly ip?: string
  readonly userAgent?: string
  readonly requestId?: string
}

/** Where the current request came from; recorded with every audit entry. Empty for jobs. */
export const RequestMeta = Context.Reference<RequestMetaShape>("@audit/application/RequestMeta", {
  defaultValue: () => ({}),
})

export interface RequestIdempotencyKeyShape {
  /** The request's key the first time it is called, then `undefined`. */
  readonly take: () => string | undefined
}

/**
 * The `Idempotency-Key` the client sent with the current request. The first top-level command the
 * request runs takes it, so a handler that runs several commands binds the key to one of them.
 */
export const RequestIdempotencyKey = Context.Reference<RequestIdempotencyKeyShape>(
  "@audit/application/RequestIdempotencyKey",
  { defaultValue: () => ({ take: () => undefined }) },
)

/** A key slot holding `key` until the first command takes it. */
export const requestIdempotencyKey = (key: string): RequestIdempotencyKeyShape => {
  let pending: string | undefined = key
  return {
    take: () => {
      const taken = pending
      pending = undefined
      return taken
    },
  }
}
