/**
 * Token usage per model call: the budget guard's sum and the monthly report's aggregates.
 */
import { AiUsageStore, type UsageRange } from "@audit/application/ai/ports"
import { aiProviders, aiUsage, user } from "@audit/db/schema"
import { and, count, eq, gte, lt, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../../database.ts"

const inRange = (range: UsageRange) =>
  and(gte(aiUsage.createdAt, range.start), lt(aiUsage.createdAt, range.end))

const toGroup = (row: {
  readonly key: string | null
  readonly label: string | null
  readonly calls: number
  readonly inputTokens: number
  readonly outputTokens: number
}) => ({
  key: row.key,
  label: row.label,
  calls: Number(row.calls),
  inputTokens: Number(row.inputTokens),
  outputTokens: Number(row.outputTokens),
})

export const AiUsageStoreLive = Layer.effect(
  AiUsageStore,
  Effect.gen(function* () {
    const db = yield* Db
    return AiUsageStore.of({
      lockUsage: (userId) =>
        db
          .execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ai_usage:${userId}`}, 0))`)
          .pipe(Effect.asVoid, Effect.orDie),
      tokensUsedSince: (userId, start) =>
        db
          .select({
            used: sql<number>`coalesce(sum(${aiUsage.inputTokens} + ${aiUsage.outputTokens}), 0)::int`,
          })
          .from(aiUsage)
          .where(and(eq(aiUsage.userId, userId), gte(aiUsage.createdAt, start)))
          .pipe(
            Effect.map(([row]) => Number(row?.used ?? 0)),
            Effect.orDie,
          ),
      insertUsage: (entry) =>
        db
          .insert(aiUsage)
          .values({
            userId: entry.userId,
            providerId: entry.providerId,
            feature: entry.feature,
            model: entry.model,
            inputTokens: entry.inputTokens,
            outputTokens: entry.outputTokens,
          })
          .returning({ id: aiUsage.id })
          .pipe(
            Effect.flatMap(([row]) =>
              row === undefined
                ? Effect.die("ai_usage insert returned no row")
                : Effect.succeed(row.id),
            ),
            Effect.orDie,
          ),
      settleUsage: (usageId, tokens) =>
        db
          .update(aiUsage)
          .set({ inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens })
          .where(eq(aiUsage.id, usageId))
          .pipe(Effect.asVoid, Effect.orDie),
      usageTotals: (range) =>
        db
          .select({
            calls: count(),
            inputTokens: sql<number>`coalesce(sum(${aiUsage.inputTokens}), 0)::int`,
            outputTokens: sql<number>`coalesce(sum(${aiUsage.outputTokens}), 0)::int`,
          })
          .from(aiUsage)
          .where(inRange(range))
          .pipe(
            Effect.map(([row]) => ({
              calls: Number(row?.calls ?? 0),
              inputTokens: Number(row?.inputTokens ?? 0),
              outputTokens: Number(row?.outputTokens ?? 0),
            })),
            Effect.orDie,
          ),
      usageByFeature: (range) =>
        db
          .select({
            key: aiUsage.feature,
            calls: count(),
            inputTokens: sql<number>`coalesce(sum(${aiUsage.inputTokens}), 0)::int`,
            outputTokens: sql<number>`coalesce(sum(${aiUsage.outputTokens}), 0)::int`,
          })
          .from(aiUsage)
          .where(inRange(range))
          .groupBy(aiUsage.feature)
          .pipe(
            Effect.map((rows) => rows.map((row) => toGroup({ ...row, label: row.key }))),
            Effect.orDie,
          ),
      usageByPerson: (range) =>
        db
          .select({
            key: aiUsage.userId,
            label: user.name,
            calls: count(),
            inputTokens: sql<number>`coalesce(sum(${aiUsage.inputTokens}), 0)::int`,
            outputTokens: sql<number>`coalesce(sum(${aiUsage.outputTokens}), 0)::int`,
          })
          .from(aiUsage)
          .leftJoin(user, eq(user.id, aiUsage.userId))
          .where(inRange(range))
          .groupBy(aiUsage.userId, user.name)
          .pipe(
            Effect.map((rows) => rows.map(toGroup)),
            Effect.orDie,
          ),
      usageByProvider: (range) =>
        db
          .select({
            key: aiUsage.providerId,
            label: aiProviders.name,
            calls: count(),
            inputTokens: sql<number>`coalesce(sum(${aiUsage.inputTokens}), 0)::int`,
            outputTokens: sql<number>`coalesce(sum(${aiUsage.outputTokens}), 0)::int`,
          })
          .from(aiUsage)
          .leftJoin(aiProviders, eq(aiProviders.id, aiUsage.providerId))
          .where(inRange(range))
          .groupBy(aiUsage.providerId, aiProviders.name)
          .pipe(
            Effect.map((rows) => rows.map(toGroup)),
            Effect.orDie,
          ),
    })
  }),
)
