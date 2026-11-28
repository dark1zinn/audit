/**
 * Operator commands (`audit backup` and the like) can run with this build before the server applies
 * its migrations. Trail writes must work against a database without row MACs, and once the database
 * is migrated those rows verify and new rows carry their MAC.
 */
import { afterAll, expect, test } from "bun:test"
import { cp, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chainTrail } from "@audit/application/trail-chain"
import { Secrets } from "@audit/application/shared/secrets"
import { loadTrailKey, TrailStore, writeTrail } from "@audit/application/trail"
import { CurrentActor } from "@audit/domain/actor"
import { makeSecrets } from "@audit/infrastructure/crypto"
import {
  databaseLayer,
  Db,
  migrateDatabase,
  migrationsFolder,
} from "@audit/infrastructure/database"
import { TrailStoreLive } from "@audit/infrastructure/persistence/trail"
import { SQL } from "bun"
import { Effect, Layer, ManagedRuntime, Redacted } from "effect"
import { migrate } from "drizzle-orm/effect-postgres/migrator"

const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://audit:audit@127.0.0.1:5432/audit"
const name = `audit_test_${Bun.randomUUIDv7().replaceAll("-", "")}`
const admin = new SQL(adminUrl)
const cleanup: Array<() => Promise<unknown>> = []

afterAll(async () => {
  for (const step of cleanup.toReversed()) await step()
  await admin.close()
})

test("trail rows written before the row-MAC migration verify after it", async () => {
  // Every migration up to, not including, the one that adds row MACs.
  const migrations = (await readdir(migrationsFolder)).toSorted()
  const rowMacMigration = migrations.find((entry) => entry.endsWith("_trail_row_mac"))
  expect(rowMacMigration).toBeDefined()
  const previous = await mkdtemp(join(tmpdir(), "audit-previous-migrations-"))
  cleanup.push(() => rm(previous, { recursive: true, force: true }))
  for (const entry of migrations.slice(0, migrations.indexOf(rowMacMigration!))) {
    await cp(join(migrationsFolder, entry), join(previous, entry), { recursive: true })
  }

  await admin.unsafe(`create database ${name}`)
  cleanup.push(() => admin.unsafe(`drop database if exists ${name} with (force)`))
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  const databaseUrl = Redacted.make(url.toString())
  await Effect.runPromise(
    Effect.flatMap(Effect.service(Db), (db) => migrate(db, { migrationsFolder: previous })).pipe(
      Effect.provide(databaseLayer({ url: databaseUrl, maxConnections: 1 })),
    ),
  )

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      TrailStoreLive,
      Layer.succeed(
        Secrets,
        makeSecrets(Redacted.make("upgrade-secret-0123456789abcdef-0123456789")),
      ),
    ).pipe(Layer.provideMerge(databaseLayer({ url: databaseUrl, maxConnections: 2 }))),
  )
  cleanup.push(() => runtime.dispose())
  const asOperator = <A, E>(effect: Effect.Effect<A, E, TrailStore | Secrets | CurrentActor>) =>
    runtime.runPromise(
      effect.pipe(Effect.provideService(CurrentActor, { _tag: "system", reason: "cli" })),
    )

  // `audit backup` before the server migrated.
  await asOperator(writeTrail({ action: "test.before_upgrade" }))

  await Effect.runPromise(migrateDatabase(databaseUrl))
  await asOperator(writeTrail({ action: "test.after_upgrade" }))
  await asOperator(chainTrail)

  const verified = await asOperator(
    Effect.gen(function* () {
      const store = yield* TrailStore
      const key = yield* loadTrailKey
      return { chain: yield* store.checkChain(key), unchained: yield* store.countUnchained(key) }
    }),
  )
  expect(verified.chain).toEqual({ checked: 2, firstBrokenPos: null })
  expect(verified.unchained).toEqual({ pending: 0, overdue: 0 })
  const direct = new SQL(url.toString())
  const rows = await direct`
    select action, row_mac is not null as authenticated from trail_events order by seq`
  await direct.close()
  expect(
    rows.map((row: { action: string; authenticated: boolean }) => [row.action, row.authenticated]),
  ).toEqual([
    ["test.before_upgrade", false],
    ["test.after_upgrade", true],
  ])
})
