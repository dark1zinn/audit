/** Token accounting: what each call used, the monthly budget guard, and the admin report. */
import { Forbidden, RateLimited } from "@audit/domain/errors"
import type { AiUsageReport, AiUsageRow, AiSettings } from "@audit/domain/ai/schema"
import type { AiProviderId, UserId } from "@audit/domain/ids"
import { Effect, Exit } from "effect"
import { Transactions } from "../shared/transactions.ts"
import { type AiUsageFeature, AiUsageStore, type UsageEntry } from "./ports.ts"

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
 * workspace's monthly token budget. No budget set means unlimited. Inside a transaction it holds
 * the person's usage lock until the transaction ends.
 */
export const checkBudget = (userId: UserId, settings: AiSettings) =>
  Effect.gen(function* () {
    yield* checkRate(userId)
    if (settings.monthlyTokenBudget === null) return
    const { start } = monthRange(currentMonth())
    const store = yield* AiUsageStore
    yield* store.lockUsage(userId)
    const used = yield* store.tokensUsedSince(userId, start)
    if (used >= settings.monthlyTokenBudget) {
      return yield* new Forbidden({
        action: "ai.use",
        message: "AI monthly budget reached for this month",
      })
    }
  })

/** Records a call that is not billed to a person's budget (embeddings). */
export const recordUsage = (entry: UsageEntry) =>
  Effect.gen(function* () {
    const store = yield* AiUsageStore
    yield* store.insertUsage(entry)
  })

/** One provider call billed to a person. */
export interface UsageCall {
  readonly userId: UserId
  readonly providerId: AiProviderId
  readonly feature: AiUsageFeature
  readonly model: string
  readonly settings: AiSettings
}

export interface Tokens {
  readonly inputTokens: number
  readonly outputTokens: number
}

/** A rough token count for text not yet sent: about four characters per token. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4)

/**
 * Checks the budget and reserves the call's estimated input tokens, in one transaction under the
 * person's usage lock: concurrent calls each see the others' reservations, so together they cannot
 * start past the budget. Returns the usage row that `settleUsage` later corrects.
 */
export const reserveUsage = (call: UsageCall, estimate: number) =>
  Effect.gen(function* () {
    const transactions = yield* Transactions
    const store = yield* AiUsageStore
    return yield* transactions.withTransaction(
      Effect.gen(function* () {
        yield* checkBudget(call.userId, call.settings)
        return yield* store.insertUsage({
          userId: call.userId,
          providerId: call.providerId,
          feature: call.feature,
          model: call.model,
          inputTokens: estimate,
          outputTokens: 0,
        })
      }),
    )
  })

/** Replaces a reservation with the tokens the call used. */
export const settleUsage = (usageId: string, tokens: Tokens) =>
  Effect.gen(function* () {
    const store = yield* AiUsageStore
    yield* store.settleUsage(usageId, tokens)
  })

/** The token counts a provider reported, zero where it reported none. */
export const reportedTokens = (usage: {
  readonly inputTokens: { readonly total?: number | undefined }
  readonly outputTokens: { readonly total?: number | undefined }
}): Tokens => ({
  inputTokens: usage.inputTokens.total ?? 0,
  outputTokens: usage.outputTokens.total ?? 0,
})

/**
 * Runs one non-streaming provider call under a reservation of `prompt`'s estimated tokens. The
 * reported usage replaces the reservation when the call succeeds; a failed or interrupted call
 * keeps the reservation, so it still counts against the budget.
 */
export const meteredCall = <A, E, R>(
  call: UsageCall,
  prompt: string,
  run: Effect.Effect<A, E, R>,
  usageOf: (result: A) => Tokens,
) =>
  Effect.gen(function* () {
    const usageId = yield* reserveUsage(call, estimateTokens(prompt))
    return yield* run.pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) ? settleUsage(usageId, usageOf(exit.value)) : Effect.void,
      ),
    )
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
