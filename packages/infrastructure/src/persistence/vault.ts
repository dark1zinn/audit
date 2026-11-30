/**
 * Vault import records (`vault_imports`): the job's progress, report and failure.
 */
import { VaultImportStore, type VaultImportRow } from "@audit/application/vault/ports"
import { vaultImports } from "@audit/db/schema"
import type { VaultImportFailure, VaultImportReport } from "@audit/domain/docs/vault"
import type { VaultImportId } from "@audit/domain/docs/vault"
import type { DocId, EntityId, UserId } from "@audit/domain/ids"
import { eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"

export const VaultImportStoreLive = Layer.effect(
  VaultImportStore,
  Effect.gen(function* () {
    const db = yield* Db
    return VaultImportStore.of({
      insert: (row) =>
        db
          .insert(vaultImports)
          .values({ ...row, status: "queued", phase: "queued" })
          .pipe(Effect.asVoid, Effect.orDie),

      find: (id) =>
        db
          .select()
          .from(vaultImports)
          .where(eq(vaultImports.id, id))
          .pipe(
            Effect.map(([row]): VaultImportRow | undefined =>
              row === undefined
                ? undefined
                : {
                    ...row,
                    id: row.id as VaultImportId,
                    createdBy: row.createdBy as UserId,
                    parentId: row.parentId as EntityId,
                    rootDocId: row.rootDocId as DocId | null,
                    report: row.report as VaultImportReport | null,
                    failure: row.failure as VaultImportFailure | null,
                  },
            ),
            Effect.orDie,
          ),

      update: (id, patch) =>
        db
          .update(vaultImports)
          .set({
            ...patch,
            ...(patch.report === undefined
              ? {}
              : { report: patch.report as Record<string, unknown> | null }),
          })
          .where(eq(vaultImports.id, id))
          .pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)
