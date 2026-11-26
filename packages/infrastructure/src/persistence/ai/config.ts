/**
 * The AI settings singleton and provider accounts.
 */
import { AiConfigStore, type ProviderRecord } from "@audit/application/ai/ports"
import { aiProviders, aiSettings } from "@audit/db/schema"
import type { AiFeatureFlags } from "@audit/domain/ai/schema"
import type { AiProviderId } from "@audit/domain/ids"
import type { WorkspaceRole } from "@audit/domain/roles"
import { asc, eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../../database.ts"

const toRecord = (row: typeof aiProviders.$inferSelect): ProviderRecord => ({
  ...row,
  id: row.id as AiProviderId,
})

export const AiConfigStoreLive = Layer.effect(
  AiConfigStore,
  Effect.gen(function* () {
    const db = yield* Db
    return AiConfigStore.of({
      findSettings: db
        .select()
        .from(aiSettings)
        .where(eq(aiSettings.id, 1))
        .pipe(
          Effect.map(([row]) =>
            row === undefined
              ? undefined
              : {
                  enabled: row.enabled,
                  defaultProviderId: row.defaultProviderId as AiProviderId | null,
                  embeddingProviderId: row.embeddingProviderId as AiProviderId | null,
                  allowedRoles: row.allowedRoles as Array<WorkspaceRole>,
                  monthlyTokenBudget: row.monthlyTokenBudget,
                  conversationRetentionDays: row.conversationRetentionDays,
                  features: row.features as Partial<AiFeatureFlags>,
                },
          ),
          Effect.orDie,
        ),
      saveSettings: (input) => {
        const values = {
          enabled: input.enabled,
          defaultProviderId: input.defaultProviderId,
          embeddingProviderId: input.embeddingProviderId,
          allowedRoles: [...input.allowedRoles],
          monthlyTokenBudget: input.monthlyTokenBudget,
          conversationRetentionDays: input.conversationRetentionDays,
          features: { ...input.features },
        }
        return db
          .insert(aiSettings)
          .values({ id: 1, ...values })
          .onConflictDoUpdate({
            target: aiSettings.id,
            set: { ...values, updatedAt: new Date() },
          })
          .pipe(Effect.asVoid, Effect.orDie)
      },
      findProvider: (providerId) =>
        db
          .select()
          .from(aiProviders)
          .where(eq(aiProviders.id, providerId))
          .pipe(
            Effect.map(([row]) => (row === undefined ? undefined : toRecord(row))),
            Effect.orDie,
          ),
      listProviders: db
        .select()
        .from(aiProviders)
        .orderBy(asc(aiProviders.name))
        .pipe(
          Effect.map((rows) => rows.map(toRecord)),
          Effect.orDie,
        ),
      insertProvider: (provider) =>
        db
          .insert(aiProviders)
          .values(provider)
          .returning()
          .pipe(
            Effect.orDie,
            Effect.flatMap(([row]) =>
              row === undefined ? Effect.die("insert returned no row") : Effect.succeed(row),
            ),
            Effect.map(toRecord),
          ),
      updateProvider: (providerId, changes) =>
        db
          .update(aiProviders)
          .set({ ...changes, updatedAt: new Date() })
          .where(eq(aiProviders.id, providerId))
          .returning()
          .pipe(
            Effect.map(([row]) => (row === undefined ? undefined : toRecord(row))),
            Effect.orDie,
          ),
      deleteProvider: (providerId) =>
        db
          .delete(aiProviders)
          .where(eq(aiProviders.id, providerId))
          .pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)
