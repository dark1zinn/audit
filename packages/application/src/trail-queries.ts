import { CurrentActor } from "@audit/domain/actor"
import type {
  TrailFilter,
  TrailHead,
  TrailPage,
  TrailVerification,
} from "@audit/domain/trail/schema"
import { Effect } from "effect"
import { Authz } from "./authz.ts"
import { TrailStore } from "./trail.ts"
import { loadTrailKey } from "./trail-key.ts"

const DEFAULT_LIMIT = 50

/**
 * Newest first, filtered; admins and owners only. Rows about things the caller cannot see (other
 * people's DMs, private channels they are not in, personal calendars) are left out.
 */
export const listTrail = (filter: TrailFilter) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireCapability("trail.read")
    const viewer = yield* CurrentActor
    const store = yield* TrailStore
    const limit = filter.limit ?? DEFAULT_LIMIT
    const rows = yield* store.listEvents(viewer, { ...filter, limit: limit + 1 })
    const page = rows.slice(0, limit)
    return {
      events: page,
      nextBefore: rows.length > limit ? (page.at(-1)?.seq ?? null) : null,
    } satisfies TrailPage
  })

/**
 * Re-checks the chain: each chained row sits at the next chain position, links to the previous row
 * and carries the hash its generation requires (legacy SHA-256 up to trail_key.legacy_through, keyed
 * HMAC after). The first remaining row is trusted as the start (retention purges remove older rows).
 * With `expectedHead`, the chain must still contain that entry, so a truncated or rewritten tail is
 * detected. Entries not yet chained are counted; an entry left unchained past the grace period means
 * the chainer is not running, which fails the check. Only the owner and the operator CLI get the
 * counts, broken position and head (see `TrailVerification`); other readers get the verdict.
 */
export const verifyTrail = (options: { readonly expectedHead?: TrailHead } = {}) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireCapability("trail.read")
    const store = yield* TrailStore
    const key = yield* loadTrailKey
    const row = yield* store.checkChain(key)
    const current = yield* store.chainHead()
    let expectedHeadFound: boolean | null = null
    if (options.expectedHead !== undefined) {
      expectedHeadFound = yield* store.containsEntry(options.expectedHead)
    }
    const counted = yield* store.countUnchained()
    const first = yield* store.chainStart()
    const anchored = yield* store.anchor()
    // The chain begins where the latest purge left it; with no purge, the first entry is position 1.
    const startValid =
      first === undefined ||
      (anchored === undefined
        ? first.chainPos === 1 && first.prevHash === null
        : first.chainPos === anchored.keptPos && first.prevHash === anchored.keptPrevHash)
    const firstBrokenPos = startValid ? row.firstBrokenPos : (first?.chainPos ?? null)
    const overdue = counted.overdue
    const ok = firstBrokenPos === null && expectedHeadFound !== false && overdue === 0
    const viewer = yield* CurrentActor
    const seesWholeTrail =
      viewer._tag === "system" || (viewer._tag === "user" && viewer.role === "owner")
    if (!seesWholeTrail) {
      return {
        ok,
        checked: null,
        pending: null,
        overdue: null,
        firstBrokenPos: null,
        head: null,
        expectedHeadFound,
      } satisfies TrailVerification
    }
    return {
      ok,
      checked: row.checked,
      pending: counted.pending,
      overdue,
      firstBrokenPos,
      head: current ?? null,
      expectedHeadFound,
    } satisfies TrailVerification
  })
