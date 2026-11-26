/** Token accounting: what each call used, the monthly budget guard, and the admin report. */
import { Forbidden, RateLimited } from "@audit/domain/errors"
import type { AiUsageReport, AiUsageRow, AiSettings } from "@audit/domain/ai/schema"
import type { UserId } from "@audit/domain/ids"
import { Effect } from "effect"
import { AiUsageStore, type UsageEntry } from "./ports.ts"

/** `[start, end)` of a `YYYY-MM` month in UTC. */
export const monthRange = (month: string) => {
  const [year, monthIndex] = month.split("-").map(Number)
  return {
    start: new Date(Date.UTC(year ?? 1970, (monthIndex ?? 1) - 1, 1)),
    end: new Date(Date.UTC(year ?? 1970, monthIndex ?? 1, 1)),
  }
}

export const currentMonth = (now: Date = new Date()): string =>
  `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`

const AI_CALLS_PER_MINUTE = 60
const RATE_WINDOW_MS = 60_000
const rateWindows = new Map<UserId, { count: number; resetAt: number }>()

/** Caps provider calls per person per minute. In process memory, and applies with or without a budget. */
const checkRate = (userId: UserId) =>
  Effect.suspend(() => {
    const now = Date.now()
    const current = rateWindows.get(userId)
    if (current === undefined || current.resetAt <= now) {
      if (rateWindows.size > 10_000) {
        for (const [id, window] of rateWindows) if (window.resetAt <= now) rateWindows.delete(id)
      }
      rateWindows.set(userId, { count: 1, resetAt: now + RATE_WINDOW_MS })
      return Effect.void
    }
    current.count += 1
    if (current.count <= AI_CALLS_PER_MINUTE) return Effect.void
    return Effect.fail(
      new RateLimited({ retryAfterSeconds: Math.ceil((current.resetAt - now) / 1000) }),
    )
  })

/**
 * Fails before any provider call when the person is calling too fast, or has spent the
 * workspace's monthly token budget. No budget set means unlimited.
 */
export const checkBudget = (userId: UserId, settings: AiSettings) =>
  Effect.gen(function* () {
    yield* checkRate(userId)
    if (settings.monthlyTokenBudget === null) return
    const { start } = monthRange(currentMonth())
    const store = yield* AiUsageStore
    const used = yield* store.tokensUsedSince(userId, start)
    if (used >= settings.monthlyTokenBudget) {
      return yield* new Forbidden({
        action: "ai.use",
        message: "AI monthly budget reached for this month",
      })
    }
  })

export const recordUsage = (entry: UsageEntry) =>
  Effect.gen(function* () {
    const store = yield* AiUsageStore
    yield* store.insertUsage(entry)
  })

/** Usage for one month: totals plus breakdowns by feature, person and provider. */
export const usageReport = (month: string) =>
  Effect.gen(function* () {
    const store = yield* AiUsageStore
    const range = monthRange(month)
    const totals = yield* store.usageTotals(range)
    const byFeature = yield* store.usageByFeature(range)
    const byPerson = yield* store.usageByPerson(range)
    const byProvider = yield* store.usageByProvider(range)

    return {
      month,
      totals: { key: "total", label: "total", ...totals } satisfies AiUsageRow,
      byFeature: byFeature.map((row) => ({
        key: row.key ?? "",
        label: row.key ?? "",
        calls: row.calls,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
      })),
      byPerson: byPerson.map((row) => ({
        key: row.key ?? "system",
        label: row.label ?? "System",
        calls: row.calls,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
      })),
      byProvider: byProvider.map((row) => ({
        key: row.key ?? "none",
        label: row.label ?? "Removed provider",
        calls: row.calls,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
      })),
    } satisfies AiUsageReport
  })
