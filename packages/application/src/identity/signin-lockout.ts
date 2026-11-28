/**
 * Sign-in lockout with exponential backoff, at two levels:
 * - per (email, client address): a handful of failures from one address locks that address out of
 *   that account, so a stranger guessing passwords cannot lock the owner out from elsewhere;
 * - per email across all addresses: a much looser cap that throttles guessing spread over many
 *   addresses. It does not apply to addresses that signed in to the account successfully before,
 *   so the owner keeps access from their own address while the account is under attack.
 * In memory, like the other limiters: one process serves the workspace.
 */
const PAIR_FREE_ATTEMPTS = 5
const EMAIL_FREE_ATTEMPTS = 50
const BASE_LOCK_MS = 30_000
const MAX_LOCK_MS = 15 * 60_000
const FORGET_AFTER_MS = 60 * 60_000
const KNOWN_ADDRESS_FOR_MS = 30 * 24 * 60 * 60_000
const MAX_TRACKED = 10_000

interface Entry {
  failures: number
  lastFailureAt: number
  lockedUntil: number
}

export interface SignInLockout {
  /** Seconds until this address may try this email again, or null when it may. */
  readonly lockedFor: (email: string, ip: string | undefined) => number | null
  readonly recordFailure: (email: string, ip: string | undefined) => void
  /** A correct sign-in: clears the address's count and remembers the address for the account. */
  readonly recordSuccess: (email: string, ip: string | undefined) => void
}

const normalize = (email: string) => email.trim().toLowerCase()
const addressOf = (ip: string | undefined) => ip ?? "unknown"
const pairKey = (email: string, ip: string | undefined) =>
  `${normalize(email)}\u0000${addressOf(ip)}`

export const makeSignInLockout = (now: () => number = Date.now): SignInLockout => {
  const pairs = new Map<string, Entry>()
  const emails = new Map<string, Entry>()
  /** Addresses that signed in successfully, per email, with the time of the last success. */
  const known = new Map<string, Map<string, number>>()

  const prune = (entries: Map<string, Entry>, at: number) => {
    if (entries.size <= MAX_TRACKED) return
    for (const [key, entry] of entries) {
      if (entry.lockedUntil <= at && at - entry.lastFailureAt > FORGET_AFTER_MS) {
        entries.delete(key)
      }
    }
  }

  const fail = (entries: Map<string, Entry>, key: string, freeAttempts: number, at: number) => {
    const previous = entries.get(key)
    const stale = previous === undefined || at - previous.lastFailureAt > FORGET_AFTER_MS
    const failures = stale ? 1 : previous.failures + 1
    const overLimit = failures - freeAttempts
    const lockMs = overLimit <= 0 ? 0 : Math.min(MAX_LOCK_MS, BASE_LOCK_MS * 2 ** (overLimit - 1))
    entries.set(key, { failures, lastFailureAt: at, lockedUntil: at + lockMs })
    prune(entries, at)
  }

  const remaining = (entry: Entry | undefined, at: number) =>
    entry === undefined || entry.lockedUntil <= at ? null : entry.lockedUntil - at

  const isKnown = (email: string, ip: string | undefined, at: number) => {
    const seenAt = known.get(email)?.get(addressOf(ip))
    return seenAt !== undefined && at - seenAt <= KNOWN_ADDRESS_FOR_MS
  }

  return {
    lockedFor(email, ip) {
      const at = now()
      const normalized = normalize(email)
      const pair = remaining(pairs.get(pairKey(email, ip)), at)
      const wide = isKnown(normalized, ip, at) ? null : remaining(emails.get(normalized), at)
      const longest = Math.max(pair ?? 0, wide ?? 0)
      return longest === 0 ? null : Math.ceil(longest / 1000)
    },
    recordFailure(email, ip) {
      const at = now()
      fail(pairs, pairKey(email, ip), PAIR_FREE_ATTEMPTS, at)
      fail(emails, normalize(email), EMAIL_FREE_ATTEMPTS, at)
    },
    recordSuccess(email, ip) {
      const at = now()
      const normalized = normalize(email)
      pairs.delete(pairKey(email, ip))
      const addresses = known.get(normalized) ?? new Map<string, number>()
      addresses.set(addressOf(ip), at)
      known.set(normalized, addresses)
      if (known.size > MAX_TRACKED) {
        for (const [key, seen] of known) {
          for (const [address, seenAt] of seen) {
            if (at - seenAt > KNOWN_ADDRESS_FOR_MS) seen.delete(address)
          }
          if (seen.size === 0) known.delete(key)
        }
      }
    },
  }
}
