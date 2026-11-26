import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { AuthSessionLookup } from "@audit/application/identity/ports"
import { Sessions, sessionsLayer } from "@audit/application/identity/sessions"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { type Person, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Effect, Exit, Layer } from "effect"

const DAY_MS = 86_400_000

let database: TestDatabase
let owner: Person

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  await database.superuser`
    update workspace set settings = coalesce(settings, '{}'::jsonb) || '{"idleDays": 1}'::jsonb`
}, 60_000)

afterAll(() => database.drop())

/** Stands in for Better Auth, which reads the session without extending it. */
const fakeLookup = (updatedAt: Date) =>
  Layer.succeed(AuthSessionLookup, {
    lookup: () =>
      Effect.succeed({ sessionId: crypto.randomUUID(), userId: owner.userId, updatedAt }),
  })

const resolveWith = (lookup: Layer.Layer<AuthSessionLookup>, mode: "refresh" | "no-refresh") =>
  database.runtime.runPromiseExit(
    Effect.gen(function* () {
      const sessions = yield* Sessions
      return mode === "refresh"
        ? yield* sessions.resolve(new Headers())
        : yield* sessions.resolveWithoutRefresh(new Headers())
    }).pipe(Effect.provide(sessionsLayer.pipe(Layer.provide(lookup)))),
  )

describe("session lookups", () => {
  test("a background recheck does not extend an idle session", async () => {
    const exit = await resolveWith(fakeLookup(new Date(Date.now() - 2 * DAY_MS)), "no-refresh")
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: "Unauthorized",
        message: "The session expired after inactivity",
      })
    }
  })

  test("a background recheck keeps a recently used session", async () => {
    const exit = await resolveWith(fakeLookup(new Date(Date.now() - 60_000)), "no-refresh")
    expect(Exit.isSuccess(exit)).toBe(true)
  })

  test("an ordinary lookup does not revive an idle session", async () => {
    const exit = await resolveWith(fakeLookup(new Date(Date.now() - 2 * DAY_MS)), "refresh")
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: "Unauthorized",
        message: "The session expired after inactivity",
      })
    }
  })
})
