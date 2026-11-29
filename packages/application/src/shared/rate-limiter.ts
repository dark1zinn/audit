import type { RateLimited } from "@audit/domain/errors"
import { Context, type Effect } from "effect"

export interface RateLimiterShape {
  /** Counts one attempt by `key` in `bucket`; fails once the bucket's allowance is used up. */
  readonly check: (bucket: string, key: string) => Effect.Effect<void, RateLimited>
}

/** Rate limits for unauthenticated endpoints (invite joins, sign-up requests). */
export class RateLimiter extends Context.Service<RateLimiter, RateLimiterShape>()(
  "@audit/application/RateLimiter",
) {}
