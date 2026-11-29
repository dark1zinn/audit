import { afterAll, beforeAll, expect, test } from "bun:test"
import { IdentityReads } from "@audit/application/identity/ports"
import { defaultWorkspaceSettings } from "@audit/domain/identity/schema"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { setupWorkspace } from "@audit/testkit/fixtures"
import { Effect } from "effect"

let database: TestDatabase

beforeAll(async () => {
  database = await makeTestDatabase()
  await setupWorkspace(database)
  const vapid = { publicKey: "public", sealed: { iv: "x", data: "secret" } }
  await database.superuser`update workspace set settings = settings
    || ${database.superuser.json({ vapid, sessionDays: 9999, membersCanInvite: true } as never)}`
}, 60_000)

afterAll(() => database.drop())

test("the identity port reads only the declared settings, typed, never the VAPID keys", async () => {
  const { record, settings } = await database.runtime.runPromise(
    Effect.gen(function* () {
      const reads = yield* IdentityReads
      return {
        record: yield* reads.findWorkspace(),
        settings: yield* reads.findWorkspaceSettings(),
      }
    }),
  )
  for (const read of [record?.settings, settings]) {
    expect(Object.keys(read ?? {}).toSorted()).toEqual(
      Object.keys(defaultWorkspaceSettings).toSorted(),
    )
    // An out-of-range stored value reads as its default; a valid one is kept.
    expect(read).toMatchObject({
      sessionDays: defaultWorkspaceSettings.sessionDays,
      membersCanInvite: true,
    })
  }
})
