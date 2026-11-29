import { describe, expect, test } from "bun:test"
import { makeSignInLockout } from "@audit/application/identity/signin-lockout"

const clock = () => {
  let now = 1_000_000
  return { now: () => now, advance: (ms: number) => (now += ms) }
}

const HOME = "203.0.113.7"
const ATTACKER = "198.51.100.9"

describe("makeSignInLockout", () => {
  test("allows five failures from one address, then locks that address with backoff", () => {
    const time = clock()
    const lockout = makeSignInLockout(time.now)
    for (let i = 0; i < 5; i++) lockout.recordFailure("Ada@Example.com", ATTACKER)
    expect(lockout.lockedFor("ada@example.com", ATTACKER)).toBeNull()

    lockout.recordFailure("ada@example.com", ATTACKER)
    expect(lockout.lockedFor("ada@example.com", ATTACKER)).toBe(30)

    time.advance(30_000)
    expect(lockout.lockedFor("ada@example.com", ATTACKER)).toBeNull()

    lockout.recordFailure("ada@example.com", ATTACKER)
    expect(lockout.lockedFor("ada@example.com", ATTACKER)).toBe(60)
  })

  test("failures from one address do not lock the account out from another", () => {
    const lockout = makeSignInLockout(clock().now)
    for (let i = 0; i < 20; i++) lockout.recordFailure("ada@example.com", ATTACKER)
    expect(lockout.lockedFor("ada@example.com", ATTACKER)).not.toBeNull()
    expect(lockout.lockedFor("ada@example.com", HOME)).toBeNull()
  })

  test("guessing spread over many addresses throttles the email for unknown addresses", () => {
    const lockout = makeSignInLockout(clock().now)
    for (let i = 0; i < 51; i++) lockout.recordFailure("ada@example.com", `10.0.${i}.1`)
    expect(lockout.lockedFor("ada@example.com", "10.9.9.9")).toBe(30)
    expect(lockout.lockedFor("bob@example.com", "10.9.9.9")).toBeNull()
  })

  test("the owner's own address stays open while the email is throttled", () => {
    const lockout = makeSignInLockout(clock().now)
    lockout.recordSuccess("ada@example.com", HOME)
    for (let i = 0; i < 80; i++) lockout.recordFailure("ada@example.com", `10.0.${i}.1`)
    expect(lockout.lockedFor("ada@example.com", "10.9.9.9")).not.toBeNull()
    expect(lockout.lockedFor("ada@example.com", HOME)).toBeNull()
  })

  test("backoff is capped", () => {
    const lockout = makeSignInLockout(clock().now)
    for (let i = 0; i < 30; i++) lockout.recordFailure("ada@example.com", ATTACKER)
    expect(lockout.lockedFor("ada@example.com", ATTACKER)).toBe(900)
  })

  test("a successful sign-in clears the count for that email and address only", () => {
    const lockout = makeSignInLockout(clock().now)
    for (let i = 0; i < 6; i++) lockout.recordFailure("ada@example.com", HOME)
    for (let i = 0; i < 6; i++) lockout.recordFailure("ada@example.com", ATTACKER)
    lockout.recordSuccess("ada@example.com", HOME)
    expect(lockout.lockedFor("ada@example.com", HOME)).toBeNull()
    expect(lockout.lockedFor("ada@example.com", ATTACKER)).not.toBeNull()
  })

  test("the count restarts after an hour without failures", () => {
    const time = clock()
    const lockout = makeSignInLockout(time.now)
    for (let i = 0; i < 6; i++) lockout.recordFailure("ada@example.com", ATTACKER)
    time.advance(61 * 60_000)
    lockout.recordFailure("ada@example.com", ATTACKER)
    expect(lockout.lockedFor("ada@example.com", ATTACKER)).toBeNull()
  })
})
