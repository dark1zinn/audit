import { afterAll, beforeAll, expect, test } from "bun:test"
import { deliverJobs } from "@audit/application/notifications/notify"
import { jobDefinitions } from "@audit/application/jobs"
import { Jobs } from "@audit/application/shared/jobs"
import { databaseLayer } from "@audit/infrastructure/database"
import { pgBossLayer } from "@audit/infrastructure/jobs"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { Deferred, Effect, Layer } from "effect"

const deliveryQueues = jobDefinitions.filter((job) => job.name.startsWith("notification.deliver"))

let database: TestDatabase

beforeAll(async () => {
  database = await makeTestDatabase()
})

afterAll(async () => {
  await database.drop()
})

test("a stalled push delivery does not hold email back", async () => {
  const url = database.config.databaseUrl
  const jobsLayer = pgBossLayer({
    url,
    setupUrl: url,
    jobs: deliveryQueues,
  }).pipe(Layer.provide(databaseLayer({ url, maxConnections: 2 })))

  const program = Effect.gen(function* () {
    const jobs = yield* Jobs
    const releasePush = yield* Deferred.make<void>()
    const emailSent = yield* Deferred.make<void>()
    // One worker per delivery queue, one job at a time, as the server registers them.
    for (const job of deliveryQueues) {
      yield* jobs.work(
        job,
        () =>
          job.name === deliverJobs.push.name
            ? Deferred.await(releasePush)
            : Deferred.succeed(emailSent, void 0),
        { pollingIntervalSeconds: 0.5 },
      )
    }
    yield* jobs.enqueue(deliverJobs.push, { notificationId: "slow", channel: "push" })
    yield* Effect.sleep("1500 millis")
    yield* jobs.enqueue(deliverJobs.email, { notificationId: "fast", channel: "email" })
    const delivered = yield* Deferred.await(emailSent).pipe(
      Effect.as(true),
      Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed(false) }),
    )
    yield* Deferred.succeed(releasePush, void 0)
    return delivered
  })

  const delivered = await Effect.runPromise(program.pipe(Effect.provide(jobsLayer), Effect.scoped))
  expect(delivered).toBe(true)
}, 60_000)
