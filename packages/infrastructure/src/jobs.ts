/**
 * Background jobs on pg-boss. Enqueuing joins the caller's transaction, so a job exists only if the
 * command that created it commits.
 */
import {
  type EnqueueOptions,
  type JobData,
  type JobDefinition,
  Jobs,
} from "@audit/application/shared/jobs"
import { Cause, type Context, Effect, Layer, Redacted, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { type Db as BossDb, PgBoss, type SendOptions } from "pg-boss"
import { APP_ROLE } from "./database.ts"

const encode = <J extends JobDefinition>(job: J, data: JobData<J>): object =>
  Schema.encodeUnknownSync(job.schema as Schema.Codec<unknown, unknown>)(data) as object

/** pg-boss SQL routed through the Effect SqlClient of the given fiber context (and its transaction). */
const transactionDb = (sql: SqlClient.SqlClient, context: Context.Context<never>): BossDb => ({
  executeSql: (text, values) =>
    Effect.runPromiseWith(context)(
      sql
        .unsafe<Record<string, unknown>>(text, values as ReadonlyArray<unknown>)
        .pipe(Effect.map((rows) => ({ rows: [...rows] }))),
    ),
})

/**
 * pg-boss keeps its schema in this database. The owner login (`setupUrl`) creates the schema,
 * the queues and the grants to `audit_app`; the runtime pool then starts as the app login (`url`).
 */
export const pgBossLayer = (options: {
  readonly url: Redacted.Redacted
  readonly setupUrl: Redacted.Redacted
  readonly jobs: ReadonlyArray<JobDefinition>
}) =>
  Layer.effect(
    Jobs,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const boss = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const setup = new PgBoss({
            connectionString: Redacted.value(options.setupUrl),
            schema: "pgboss",
            max: 2,
          })
          setup.on("error", (error) => console.error("pg-boss", error))
          await setup.start()
          try {
            const db = setup.getDb()
            await db.executeSql(`GRANT USAGE ON SCHEMA pgboss TO ${APP_ROLE}`)
            await db.executeSql(
              `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO ${APP_ROLE}`,
            )
            await db.executeSql(
              `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO ${APP_ROLE}`,
            )
            await db.executeSql(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO ${APP_ROLE}`)
            for (const job of options.jobs) {
              if ((await setup.getQueue(job.name)) === null) await setup.createQueue(job.name, {})
            }
          } finally {
            await setup.stop({ graceful: true, timeout: 30_000, close: true })
          }
          const boss = new PgBoss({
            connectionString: Redacted.value(options.url),
            schema: "pgboss",
            max: 4,
          })
          boss.on("error", (error) => console.error("pg-boss", error))
          await boss.start()
          return boss
        }),
        (boss) => Effect.promise(() => boss.stop({ graceful: true, timeout: 30_000, close: true })),
      )

      const send = <J extends JobDefinition>(
        job: J,
        data: JobData<J>,
        enqueueOptions: EnqueueOptions | undefined,
      ) =>
        Effect.gen(function* () {
          // The caller's fiber context carries its transaction connection, if any.
          const context = yield* Effect.context<never>()
          const sendOptions: SendOptions = { db: transactionDb(sql, context) }
          if (enqueueOptions?.startAfter !== undefined)
            sendOptions.startAfter = enqueueOptions.startAfter
          if (enqueueOptions?.singletonKey !== undefined)
            sendOptions.singletonKey = enqueueOptions.singletonKey
          if (enqueueOptions?.singletonSeconds !== undefined) {
            sendOptions.singletonSeconds = enqueueOptions.singletonSeconds
          }
          yield* Effect.promise(() => boss.send(job.name, encode(job, data), sendOptions))
        })

      return Jobs.of({
        enqueue: (job, data, enqueueOptions) => {
          const key = enqueueOptions?.singletonKey
          if (key === undefined || enqueueOptions?.singletonSeconds !== undefined)
            return send(job, data, enqueueOptions)
          // pg-boss enforces a key alone only on queues created with a policy, and ours are
          // standard queues: a job still waiting under the key is looked for here instead, under a
          // transaction lock on the key so concurrent callers queue one job between them.
          return sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`select pg_advisory_xact_lock(hashtext(${job.name}), hashtext(${key}))`
                const waiting = yield* sql`
                  select 1 from pgboss.job
                  where name = ${job.name} and singleton_key = ${key} and state < 'active'
                  limit 1`
                if (waiting.length === 0) yield* send(job, data, enqueueOptions)
              }),
            )
            .pipe(Effect.orDie)
        },
        work: <J extends JobDefinition, R>(
          job: J,
          handler: (data: JobData<J>) => Effect.Effect<void, unknown, R>,
          workOptions?: { readonly batchSize?: number; readonly pollingIntervalSeconds?: number },
        ) =>
          Effect.gen(function* () {
            const context = yield* Effect.context<R>()
            const decode = Schema.decodeUnknownEffect(
              job.schema as Schema.Codec<JobData<J>, unknown>,
            )
            yield* Effect.promise(() =>
              boss.work(
                job.name,
                {
                  batchSize: workOptions?.batchSize ?? 1,
                  pollingIntervalSeconds: workOptions?.pollingIntervalSeconds ?? 2,
                },
                async (batch) => {
                  for (const item of batch) {
                    const exit = await Effect.runPromiseExitWith(context)(
                      decode(item.data).pipe(
                        Effect.flatMap(handler),
                        Effect.withSpan(`job ${job.name}`),
                      ),
                    )
                    // Throwing marks the job failed; pg-boss retries it per the queue policy.
                    if (exit._tag === "Failure") throw new Error(Cause.pretty(exit.cause))
                  }
                },
              ),
            )
          }),
        schedule: (job, cron, data) =>
          Effect.promise(() => boss.schedule(job.name, cron, encode(job, data), { tz: "UTC" })),
      })
    }),
  )

export interface RecordedJob {
  readonly name: string
  readonly data: unknown
  readonly options: EnqueueOptions | undefined
}

export interface RecordingJobs {
  readonly enqueued: RecordedJob[]
  readonly layer: Layer.Layer<Jobs>
}

/** In-memory jobs for tests: records what was enqueued, never runs it. */
export const recordingJobs = (): RecordingJobs => {
  const enqueued: RecordedJob[] = []
  const layer = Layer.succeed(
    Jobs,
    Jobs.of({
      enqueue: (job, data, options) =>
        Effect.sync(() => void enqueued.push({ name: job.name, data, options })),
      work: () => Effect.void,
      schedule: () => Effect.void,
    }),
  )
  return { enqueued, layer }
}
