import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { defineJob, Jobs } from "@audit/application/shared/jobs"
import { APP_ROLE, databaseLayer } from "@audit/infrastructure/database"
import { pgBossLayer } from "@audit/infrastructure/jobs"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { Effect, Layer, ManagedRuntime, Schema } from "effect"
import { SqlClient } from "effect/sql"

const pingJob = defineJob("test.ping", Schema.Struct({ n: Schema.Number }))

let database: TestDatabase
let runtime: ManagedRuntime.ManagedRuntime<Jobs | SqlClient.SqlClient, never>

beforeAll(async () => {
  database = await makeTestDatabase()
  const db = databaseLayer({ url: database.config.databaseUrl, role: APP_ROLE, maxConnections: 4 })
  runtime = ManagedRuntime.make(
    pgBossLayer({
      url: database.config.databaseUrl,
      setupUrl: database.config.databaseMigratorUrl,
      jobs: [pingJob],
    }).pipe(Layer.provideMerge(db), Layer.orDie),
  )
  await runtime.runPromise(Effect.void)
}, 60_000)

afterAll(async () => {
  await runtime?.dispose()
  await database?.drop()
})

const enqueue = (n: number, singletonKey: string) =>
  runtime.runPromise(
    Effect.gen(function* () {
      const jobs = yield* Jobs
      yield* jobs.enqueue(pingJob, { n }, { singletonKey, startAfter: 3600 })
    }),
  )

const waiting = async (singletonKey: string) => {
  const [row] = await database.superuser`
    select count(*)::int as n from pgboss.job
    where name = ${pingJob.name} and singleton_key = ${singletonKey}`
  return row.n as number
}

describe("pg-boss jobs", () => {
  test("a singleton key queues one job while one is waiting", async () => {
    await enqueue(1, "series-a:10")
    await enqueue(2, "series-a:10")
    await Promise.all([enqueue(3, "series-a:10"), enqueue(4, "series-a:10")])
    expect(await waiting("series-a:10")).toBe(1)
    await enqueue(5, "series-b:10")
    expect(await waiting("series-b:10")).toBe(1)
  })

  test("a keyed job enqueued in a rolled-back transaction leaves the key free", async () => {
    await runtime
      .runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const jobs = yield* Jobs
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* jobs.enqueue(pingJob, { n: 1 }, { singletonKey: "rolled-back" })
              return yield* Effect.fail("rollback")
            }),
          )
        }),
      )
      .catch(() => undefined)
    expect(await waiting("rolled-back")).toBe(0)
    await enqueue(2, "rolled-back")
    expect(await waiting("rolled-back")).toBe(1)
  })
})
