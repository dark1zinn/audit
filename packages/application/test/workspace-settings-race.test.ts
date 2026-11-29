/**
 * Workspace settings writes merge only the keys they change, in SQL, so a write that overlaps
 * another settings save, the first-use VAPID generation or `secrets rotate` keeps both changes.
 *
 * Each case holds a concurrent change uncommitted on the workspace row, starts the save, waits
 * until the save is blocked on that row lock, then commits the concurrent change.
 */
import { updateBranding, updateRetention, updateSecurity } from "@audit/application/admin/commands"
import { updateWorkspace } from "@audit/application/identity/commands"
import { Transactions } from "@audit/application/shared/transactions"
import { defaultWorkspaceSettings } from "@audit/domain/identity/schema"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Effect } from "effect"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"

let database: TestDatabase
let owner: Person

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
}, 60_000)

afterAll(() => database.drop())

const storedSettings = async (): Promise<Record<string, unknown>> => {
  const [row] = await database.superuser`select settings from workspace where id = 1`
  return row.settings
}

/** Resolves once another backend of this database waits on a row lock. */
const blockedOnLock = async (): Promise<void> => {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const [row] = await database.superuser`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`
    if (row.n > 0) return
    // Postgres exposes the wait only through this view; there is no event to await.
    await Bun.sleep(10)
  }
  throw new Error("the save never waited on the workspace row")
}

/**
 * Runs `hold` until it signals that its change is written (uncommitted), runs `save` until it is
 * blocked on the row lock, then lets `hold` commit and waits for both.
 */
const interleave = async (
  hold: (written: () => void, commit: Promise<void>) => Promise<unknown>,
  save: () => Promise<unknown>,
): Promise<void> => {
  const { promise: committed, resolve: commit } = Promise.withResolvers<void>()
  const { promise: isWritten, resolve: written } = Promise.withResolvers<void>()
  const holder = hold(written, committed)
  await isWritten
  const saved = save()
  await blockedOnLock()
  commit()
  await holder
  await saved
}

/** A VAPID key change (first-use generation or rotation) held open on the workspace row. */
const vapidChange =
  (value: unknown) =>
  (written: () => void, commit: Promise<void>): Promise<unknown> =>
    database.superuser.begin(async (tx) => {
      await tx`
        update workspace set settings = jsonb_set(settings, '{vapid}', ${JSON.stringify(value)}::text::jsonb)
        where id = 1`
      written()
      await commit
    })

const saves = {
  "admin security": () =>
    runAs(
      database,
      owner.actor,
    )(
      updateSecurity.execute({
        signupPolicy: { mode: "closed", domains: [] },
        breachedPasswordCheck: true,
      }),
    ),
  "admin branding": () =>
    runAs(
      database,
      owner.actor,
    )(
      updateBranding.execute({
        name: "Test workspace",
        accentColor: "#123456",
        defaultTheme: "dark",
      }),
    ),
  "admin retention": () =>
    runAs(
      database,
      owner.actor,
    )(updateRetention.execute({ trailRetentionDays: 400, softDeleteRetentionDays: 40 })),
  "workspace settings": () =>
    runAs(
      database,
      owner.actor,
    )(updateWorkspace.execute({ settings: { ...defaultWorkspaceSettings, sessionDays: 21 } })),
} as const

const expected: Record<keyof typeof saves, Record<string, unknown>> = {
  "admin security": { breachedPasswordCheck: true },
  "admin branding": { accentColor: "#123456", defaultTheme: "dark" },
  "admin retention": { trailRetentionDays: 400, softDeleteRetentionDays: 40 },
  "workspace settings": { sessionDays: 21 },
}

describe("workspace settings writes", () => {
  for (const name of Object.keys(saves) as Array<keyof typeof saves>) {
    test(`${name}: a save overlapping a VAPID key change keeps both`, async () => {
      const vapid = { publicKey: `pub-${name}`, sealed: { ciphertext: "c", nonce: "n" } }
      await interleave(vapidChange(vapid), saves[name])
      const settings = await storedSettings()
      expect(settings["vapid"]).toEqual(vapid)
      expect(settings).toMatchObject(expected[name])
    })
  }

  test("two overlapping saves of different keys keep both", async () => {
    await interleave(
      (written, commit) =>
        runAs(
          database,
          owner.actor,
        )(
          Effect.gen(function* () {
            const transactions = yield* Transactions
            yield* transactions.withTransaction(
              Effect.gen(function* () {
                yield* updateRetention.execute({
                  trailRetentionDays: 500,
                  softDeleteRetentionDays: 50,
                })
                written()
                yield* Effect.promise(() => commit)
              }),
            )
          }),
        ),
      () =>
        runAs(
          database,
          owner.actor,
        )(
          updateSecurity.execute({
            signupPolicy: { mode: "closed", domains: [] },
            breachedPasswordCheck: false,
          }),
        ),
    )
    expect(await storedSettings()).toMatchObject({
      trailRetentionDays: 500,
      softDeleteRetentionDays: 50,
      breachedPasswordCheck: false,
    })
  })

  test("a workspace save keeps the VAPID key out of its trail entry", async () => {
    const before = await storedSettings()
    expect(before["vapid"]).toBeDefined()
    await runAs(
      database,
      owner.actor,
    )(updateWorkspace.execute({ settings: { ...defaultWorkspaceSettings, sessionDays: 22 } }))
    const [row] = await database.superuser`
      select diff from trail_events where action = 'workspace.updated' order by seq desc limit 1`
    expect(JSON.stringify(row.diff)).not.toContain("vapid")
    expect((await storedSettings())["vapid"]).toEqual(before["vapid"])
  })
})
