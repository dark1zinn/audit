import { writeTrail } from "@audit/application/trail"
import { chainTrail } from "@audit/application/trail-chain"
import { verifyTrail } from "@audit/application/trail-queries"
import { loadTrailKey } from "@audit/application/trail"
import { Secrets } from "@audit/application/shared/secrets"
import { makeSecrets } from "@audit/infrastructure/crypto"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { runAs, setupWorkspace, system } from "@audit/testkit/fixtures"
import { SqlClient } from "effect/sql"
import { Cause, Effect, Exit, Redacted } from "effect"
import { afterEach, describe, expect, test } from "bun:test"

/** A fresh database with a workspace and five trail entries, all chained; each test owns one. */
const created: TestDatabase[] = []
const seeded = async (): Promise<TestDatabase> => {
  const database = await makeTestDatabase()
  created.push(database)
  await setupWorkspace(database)
  await runAs(
    database,
    system,
  )(Effect.forEach([1, 2, 3, 4, 5], (n) => writeTrail({ action: `test.seed.${n}` })))
  await runAs(database, system)(chainTrail)
  return database
}

const verify = (database: TestDatabase, options: Parameters<typeof verifyTrail>[0] = {}) =>
  runAs(database, system)(verifyTrail(options))

// Each database holds its own pools; dropping them keeps the server under its connection limit.
afterEach(async () => {
  for (const database of created.splice(0)) await database.drop()
})

describe("trail integrity", () => {
  test("a forged row whose unkeyed chain was rebuilt is detected", async () => {
    const database = await seeded()
    expect((await verify(database)).ok).toBe(true)
    const [target] =
      await database.superuser`select chain_pos from trail_events order by chain_pos limit 1 offset 2`
    await database.superuser`alter table trail_events disable trigger trail_events_append_only`
    await database.superuser`update trail_events set action = 'forged' where chain_pos = ${target.chain_pos}`
    // An attacker with DB write access rebuilds the unkeyed SHA-256 chain from the forged row onward.
    const tail =
      await database.superuser`select chain_pos from trail_events where chain_pos >= ${target.chain_pos} order by chain_pos`
    for (const row of tail) {
      await database.superuser`update trail_events set prev_hash = (select hash from trail_events where chain_pos = ${row.chain_pos} - 1) where chain_pos = ${row.chain_pos}`
      await database.superuser`update trail_events t set hash = trail_event_hash(t) where chain_pos = ${row.chain_pos}`
    }
    await database.superuser`alter table trail_events enable trigger trail_events_append_only`
    expect((await verify(database)).ok).toBe(false)
  })

  test("a chained row cannot lose its hash", async () => {
    const database = await seeded()
    await database.superuser`alter table trail_events disable trigger trail_events_append_only`
    const attempt = database.superuser`update trail_events set hash = null where chain_pos = 3`
    await expect(attempt).rejects.toThrow(/trail_events_chain_hash_check/)
    await database.superuser`alter table trail_events enable trigger trail_events_append_only`
  })

  test("a forged row whose hash was nulled is detected", async () => {
    const database = await seeded()
    // An attacker with owner rights can drop the constraint; verification must still catch it.
    await database.superuser`alter table trail_events drop constraint if exists trail_events_chain_hash_check`
    await database.superuser`alter table trail_events disable trigger trail_events_append_only`
    await database.superuser`update trail_events set action = 'forged', hash = null where chain_pos = 3`
    await database.superuser`alter table trail_events enable trigger trail_events_append_only`
    const verdict = await verify(database)
    expect(verdict.ok).toBe(false)
  })

  test("tail truncation is detected against an expected head", async () => {
    const database = await seeded()
    const [last] =
      await database.superuser`select chain_pos, hash from trail_events order by chain_pos desc limit 1`
    await database.superuser`alter table trail_events disable trigger trail_events_append_only`
    await database.superuser`delete from trail_events where chain_pos = ${last.chain_pos}`
    await database.superuser`alter table trail_events enable trigger trail_events_append_only`
    expect((await verify(database)).ok).toBe(true)
    const withHead = await verify(database, {
      expectedHead: { chainPos: Number(last.chain_pos), hash: last.hash },
    })
    expect(withHead.ok).toBe(false)
    expect(withHead.expectedHeadFound).toBe(false)
  })

  test("the app login cannot delete trail rows directly", async () => {
    const database = await seeded()
    const attempt = database.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe("set role audit_app; delete from trail_events")
      }).pipe(Effect.exit),
    )
    expect(Exit.isFailure(await attempt)).toBe(true)
  })

  test("the app login cannot move legacy_through, but can still reseal the key", async () => {
    const database = await seeded()
    // The test runtime connects as the app login (audit_app).
    const asApp = (statement: string) =>
      database.runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe(statement)
        }).pipe(Effect.exit),
      )
    // Raising legacy_through would downgrade the keyed chain to SHA-256 anyone can rebuild.
    const raise = await asApp("update trail_key set legacy_through = 1000000")
    expect(Exit.isFailure(raise) ? Cause.pretty(raise.cause) : "").toContain("permission denied")
    const reseal = await asApp(
      "update trail_key set key_ciphertext = key_ciphertext, key_nonce = key_nonce",
    )
    expect(Exit.isSuccess(reseal)).toBe(true)
    const [row] = await database.superuser`select legacy_through::int as n from trail_key`
    expect(row.n).toBe(0)
    expect((await verify(database)).ok).toBe(true)
  })

  test("retention, run as the app login, deletes only rows past the cutoff", async () => {
    const database = await seeded()
    await database.superuser`alter table trail_events disable trigger trail_events_append_only`
    await database.superuser`update trail_events set at = now() - interval '40 days' where chain_pos <= 2`
    await database.superuser`alter table trail_events enable trigger trail_events_append_only`
    const purged = await database.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql.unsafe("set local role audit_app")
            return yield* sql<{ purged: string }>`select trail_purge(30) as purged`
          }),
        )
      }),
    )
    expect(Number(purged[0]?.purged)).toBe(2)
    const [remaining] = await database.superuser`select count(*)::int as n from trail_events`
    // setupWorkspace writes 2 entries and seeding 5 more: 7 in all, 2 of them purged.
    expect(remaining.n).toBe(5)
    // The chain still verifies: the first remaining row is the start of the trail.
    expect((await verify(database)).ok).toBe(true)
  })

  test("retention below the 30-day floor is refused for the app login", async () => {
    const database = await seeded()
    const attempt = database.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql.unsafe("set local role audit_app")
            return yield* sql`select trail_purge(1) as purged`
          }),
        )
      }).pipe(Effect.exit),
    )
    expect(Exit.isFailure(await attempt)).toBe(true)
  })

  test("a prefix removed outside retention is detected", async () => {
    const database = await seeded()
    await database.superuser`alter table trail_events disable trigger trail_events_append_only`
    await database.superuser`delete from trail_events where chain_pos <= 2`
    await database.superuser`alter table trail_events enable trigger trail_events_append_only`
    expect((await verify(database)).ok).toBe(false)
  })

  test("an anchor removed after a purge is detected", async () => {
    const database = await seeded()
    await database.superuser`alter table trail_events disable trigger trail_events_append_only`
    await database.superuser`update trail_events set at = now() - interval '40 days' where chain_pos <= 2`
    await database.superuser`alter table trail_events enable trigger trail_events_append_only`
    await database.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql.unsafe("set local role audit_app")
            return yield* sql`select trail_purge(30) as purged`
          }),
        )
      }),
    )
    expect((await verify(database)).ok).toBe(true)
    await database.superuser`delete from trail_anchor`
    expect((await verify(database)).ok).toBe(false)
  })

  test("concurrent writers chain densely, and verification passes", async () => {
    const database = await seeded()
    await runAs(
      database,
      system,
    )(
      Effect.forEach(
        Array.from({ length: 40 }, (_, n) => n),
        (n) => writeTrail({ action: `test.burst.${n}` }),
        { concurrency: 10 },
      ),
    )
    const verdict = await verify(database)
    expect(verdict.pending).toBe(40)
    expect(verdict.ok).toBe(true)
    expect(await runAs(database, system)(chainTrail)).toBe(40)
    const after = await verify(database)
    expect(after).toMatchObject({ ok: true, pending: 0, checked: 47 })
    const [gaps] = await database.superuser`
      select count(*)::int as n from trail_events
      where chain_pos is not null
        and chain_pos <> (select count(*) from trail_events e where e.chain_pos <= trail_events.chain_pos)`
    expect(gaps.n).toBe(0)
  })

  test("no trigger on the trail notifies: a NOTIFY would serialise every commit", async () => {
    const database = await seeded()
    const triggers = await database.superuser<{ name: string; body: string }[]>`
      select t.tgname as name, p.prosrc as body
      from pg_trigger t join pg_proc p on p.oid = t.tgfoid
      where t.tgrelid = 'trail_events'::regclass and not t.tgisinternal`
    expect(triggers.length).toBeGreaterThan(0)
    expect(triggers.filter((trigger) => /notify/i.test(trigger.body)).map((t) => t.name)).toEqual(
      [],
    )
  })

  test("entries left unchained past the grace period fail verification", async () => {
    const database = await makeTestDatabase()
    created.push(database)
    await setupWorkspace(database)
    await runAs(database, system)(writeTrail({ action: "test.pending" }))
    const fresh = await verify(database)
    // setupWorkspace leaves two entries unchained, next to the one written here.
    expect(fresh).toMatchObject({ ok: true, pending: 3, overdue: 0 })
    await database.superuser`alter table trail_events disable trigger trail_events_append_only`
    await database.superuser`update trail_events set at = now() - interval '5 minutes' where chain_pos is null`
    await database.superuser`alter table trail_events enable trigger trail_events_append_only`
    expect(await verify(database)).toMatchObject({ ok: false, overdue: 3 })
  })

  test("a secret that cannot open the trail key is reported by name", async () => {
    const database = await seeded()
    const wrongSecrets = makeSecrets(
      Redacted.make("a-different-secret-0123456789abcdef-0123456789"),
    )
    const exit = await database.runtime.runPromise(
      loadTrailKey.pipe(Effect.provideService(Secrets, wrongSecrets), Effect.exit),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain(
      "AUDIT_SECRET_KEY does not open the trail key",
    )
  })
})

describe("authenticated trail rows", () => {
  /** Runs `statement` as the app login (the test runtime connects as audit_app). */
  const asApp = (database: TestDatabase, statement: string) =>
    database.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return yield* sql.unsafe(statement)
      }).pipe(Effect.exit),
    )

  test("a row inserted directly into the trail is never chained and fails verification", async () => {
    const database = await seeded()
    const inserted = await asApp(
      database,
      "insert into trail_events (actor_type, action) values ('system', 'forged.direct')",
    )
    expect(Exit.isSuccess(inserted)).toBe(true)
    await runAs(database, system)(writeTrail({ action: "test.after" }))
    await runAs(database, system)(chainTrail)
    const rows =
      await database.superuser`select action, chain_pos from trail_events where action in ('forged.direct', 'test.after')`
    const byAction = Object.fromEntries(
      rows.map((row: { action: string; chain_pos: unknown }) => [row.action, row.chain_pos]),
    )
    expect(byAction["forged.direct"]).toBeNull()
    expect(byAction["test.after"]).not.toBeNull()
    expect(await verify(database)).toMatchObject({ ok: false, overdue: 1 })
  })

  test("the chain cannot be driven with a key of the caller's own", async () => {
    const database = await seeded()
    await runAs(database, system)(writeTrail({ action: "test.pending" }))
    const wrongKey = await asApp(database, "select trail_chain('not-the-trail-key', 100)")
    expect(Exit.isFailure(wrongKey) ? Cause.pretty(wrongKey.cause) : "").toContain(
      "trail key does not match the chain",
    )
    await runAs(database, system)(chainTrail)
    expect((await verify(database)).ok).toBe(true)
  })

  test("an insert can choose neither its seq nor its chain fields", async () => {
    const database = await seeded()
    const chosen = await asApp(
      database,
      "insert into trail_events (seq, actor_type, action) values (999999, 'system', 'forged.seq')",
    )
    expect(Exit.isFailure(chosen)).toBe(true)
    const overriding = await asApp(
      database,
      "insert into trail_events (seq, actor_type, action) overriding system value values (1, 'system', 'forged.old')",
    )
    expect(Exit.isFailure(overriding)).toBe(true)
    const prechained = await asApp(
      database,
      "insert into trail_events (actor_type, action, chain_pos, hash) values ('system', 'forged.chained', 1000, 'x')",
    )
    expect(Exit.isFailure(prechained) ? Cause.pretty(prechained.cause) : "").toContain(
      "inserted unchained",
    )
  })

  test("rows from before row MACs keep verifying", async () => {
    const database = await seeded()
    // As if the seeded rows predated the migration: no row MAC, below the row-MAC range.
    await database.superuser`alter table trail_events disable trigger trail_events_append_only`
    await database.superuser`update trail_events set row_mac = null`
    await database.superuser`alter table trail_events enable trigger trail_events_append_only`
    await database.superuser`update trail_key set row_mac_from = (select max(seq) + 1 from trail_events)`
    expect((await verify(database)).ok).toBe(true)
    await runAs(database, system)(writeTrail({ action: "test.after" }))
    await runAs(database, system)(chainTrail)
    expect((await verify(database)).ok).toBe(true)
  })
})
