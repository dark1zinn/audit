/**
 * Transactions that lose a deadlock or a serialization check are run again, a bounded number of
 * times, and then answer `Conflict`; a retried command publishes its events and writes its trail
 * entry once.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as Command from "@audit/application/command"
import { EventBus } from "@audit/application/shared/event-bus"
import { Transactions } from "@audit/application/shared/transactions"
import { emit } from "@audit/application/trail"
import type { DomainEvent } from "@audit/domain/events"
import type { UserId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { runAs, setupWorkspace, system } from "@audit/testkit/fixtures"
import { Cause, Deferred, Effect, Exit, Schema, Stream } from "effect"
import { SqlClient } from "effect/sql"

let database: TestDatabase

beforeAll(async () => {
  database = await makeTestDatabase()
  await setupWorkspace(database)
  await database.superuser`create table retry_probe (id int primary key, n int not null)`
  await database.superuser`insert into retry_probe values (1, 0), (2, 0)`
  await database.superuser`grant select, update on retry_probe to audit_app`
}, 60_000)

afterAll(() => database?.drop())

/** A statement as adapters run it: database errors become defects. */
const statement = (text: string) =>
  Effect.flatMap(Effect.service(SqlClient.SqlClient), (sql) => sql.unsafe(text)).pipe(Effect.orDie)

/** Fails with a serialization failure (SQLSTATE 40001), as a SERIALIZABLE conflict would. */
const serializationFailure = statement(
  "do $$ begin raise exception 'could not serialize access' using errcode = '40001'; end $$",
)

const inTransaction = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.flatMap(Effect.service(Transactions), (transactions) =>
    transactions.withTransaction(effect),
  )

describe("transaction retries", () => {
  test("the loser of a deadlock is run again and both transactions commit", async () => {
    let runs = 0
    const program = Effect.gen(function* () {
      const bothLocked = yield* Deferred.make<void>()
      let locked = 0
      // Each locks one row, waits until the other holds its row, then takes the other's row.
      const crossing = (first: number, second: number) =>
        inTransaction(
          Effect.gen(function* () {
            runs += 1
            yield* statement(`update retry_probe set n = n + 1 where id = ${first}`)
            locked += 1
            if (locked === 2) yield* Deferred.succeed(bothLocked, undefined)
            yield* Deferred.await(bothLocked)
            yield* statement(`update retry_probe set n = n + 1 where id = ${second}`)
          }),
        )
      return yield* Effect.all([crossing(1, 2), crossing(2, 1)], { concurrency: 2 }).pipe(
        Effect.exit,
      )
    })
    const exit = await database.runtime.runPromise(program)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(runs).toBe(3)
    const rows = await database.superuser`select n from retry_probe order by id`
    expect(rows.map((row: { n: number }) => row.n)).toEqual([2, 2])
  }, 20_000)

  test("a transaction that keeps colliding answers Conflict after three runs", async () => {
    let runs = 0
    const exit = await database.runtime.runPromise(
      inTransaction(
        Effect.suspend(() => {
          runs += 1
          return serializationFailure
        }),
      ).pipe(Effect.exit),
    )
    expect(runs).toBe(3)
    expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toMatchObject({
      _tag: "Conflict",
      message: "The change collided with another; try again",
    })
  })

  test("other failures are not retried", async () => {
    let runs = 0
    const exit = await database.runtime.runPromise(
      inTransaction(
        Effect.suspend(() => {
          runs += 1
          return statement("select 1 / 0")
        }),
      ).pipe(Effect.exit),
    )
    expect(runs).toBe(1)
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
  })

  test("a retried command publishes its events and records its entry once", async () => {
    let runs = 0
    const probe = Command.make("test.retry_probe", {
      input: Schema.Struct({}),
      output: Schema.Void,
      authorize: () => Effect.void,
      run: () =>
        Effect.gen(function* () {
          runs += 1
          yield* emit({
            _tag: "MembersChanged",
            entityId: null,
            projectId: null,
            actorId: null,
            version: null,
            userId: "00000000-0000-7000-8000-00000000000a" as UserId,
          })
          if (runs === 1) yield* serializationFailure
        }),
    })
    const published: Array<DomainEvent> = []
    await database.runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const bus = yield* Effect.service(EventBus)
          const events = yield* bus.subscribe
          // Published after the command's events: once it arrives, every earlier one has.
          const sentinel = yield* Deferred.make<void>()
          yield* events.pipe(
            Stream.runForEach((event) =>
              event._tag === "WorkspaceUpdated"
                ? Effect.asVoid(Deferred.succeed(sentinel, undefined))
                : Effect.sync(() => void published.push(event)),
            ),
            Effect.forkScoped,
          )
          yield* Effect.promise(() => runAs(database, system)(probe.execute({})))
          yield* bus.publish([
            {
              _tag: "WorkspaceUpdated",
              entityId: null,
              projectId: null,
              actorId: null,
              version: null,
            },
          ])
          yield* Deferred.await(sentinel)
        }),
      ),
    )
    expect(runs).toBe(2)
    expect(published.filter((event) => event._tag === "MembersChanged")).toHaveLength(1)
    const [entries] =
      await database.superuser`select count(*)::int as n from trail_events where action = 'test.retry_probe'`
    expect(entries.n).toBe(1)
  })
})
