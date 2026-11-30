/**
 * Vault routes, plain HTTP because they carry files: `POST /api/vault/import?parentId=` takes a
 * vault `.zip` (multipart part `file`) and answers the queued import, which
 * `GET /api/vault/imports/:importId` (typed API) then follows; `POST /api/vault/export` streams a
 * folder, project or the workspace as a vault `.zip`.
 */
import { authorizeVaultImport, startVaultImport } from "@audit/application/vault/import"
import { exportVault, prepareVaultExport, vaultZip } from "@audit/application/vault/export"
import { MarkdownMode } from "@audit/domain/docs/schema"
import { VAULT_MAX_ZIP_BYTES } from "@audit/domain/docs/vault"
import { ValidationError } from "@audit/domain/errors"
import { EntityId } from "@audit/domain/ids"
import { Effect, type ManagedRuntime, Schema, Stream } from "effect"
import type { Context, Hono } from "hono"
import { MULTIPART_OVERHEAD_BYTES } from "../body.ts"
import type { AppEnv } from "../env.ts"
import type { ServerServices } from "../services.ts"
import { json, route, stageForm, stagedFile } from "./files.ts"

const importVault = (c: Context<AppEnv>) =>
  Effect.gen(function* () {
    const parentId = c.req.query("parentId")
    if (!Schema.is(EntityId)(parentId)) {
      return yield* new ValidationError({
        message: "Missing or invalid parentId",
        field: "parentId",
      })
    }
    // Before the body is read: a refused import never streams its bytes.
    yield* authorizeVaultImport(parentId)
    const form = yield* stageForm(
      c,
      VAULT_MAX_ZIP_BYTES + MULTIPART_OVERHEAD_BYTES,
      "The vault is larger than the 1 GB import limit",
    )
    const file = yield* stagedFile(form)
    return json(yield* startVaultImport.execute({ parentId, ...file }), 202)
  }).pipe(Effect.scoped)

const exportVaultZip = (c: Context<AppEnv>) =>
  Effect.gen(function* () {
    const rootRaw = c.req.query("rootId")
    const modeRaw = c.req.query("mode") ?? "portable"
    if (
      (rootRaw !== undefined && !Schema.is(EntityId)(rootRaw)) ||
      !Schema.is(MarkdownMode)(modeRaw)
    ) {
      return yield* new ValidationError({ message: "Invalid rootId or mode", field: "rootId" })
    }
    const vault = yield* prepareVaultExport(rootRaw, modeRaw)
    yield* exportVault.execute({
      rootId: rootRaw ?? null,
      mode: modeRaw,
      docs: vault.docs,
      files: vault.files,
    })
    const body = yield* Stream.toReadableStreamEffect(yield* vaultZip(vault))
    const fallback = vault.filename.replace(/[^\x20-\x7e]|["\\]/g, "_")
    return new Response(body, {
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(vault.filename)}`,
        "cache-control": "no-store",
      },
    })
  })

export const vaultRoutes = (
  app: Hono<AppEnv>,
  runtime: ManagedRuntime.ManagedRuntime<ServerServices, unknown>,
): void => {
  app.post("/api/vault/import", (c) =>
    route(runtime, c, "http POST /api/vault/import", importVault(c)),
  )
  // A POST, like the workspace export: a cross-site GET navigation cannot start an export.
  app.post("/api/vault/export", (c) =>
    route(runtime, c, "http POST /api/vault/export", exportVaultZip(c)),
  )
}
