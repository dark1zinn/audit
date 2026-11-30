/** Handlers for the `admin` API group. */
import * as adminCommands from "@audit/application/admin/commands"
import * as adminQueries from "@audit/application/admin/queries"
import * as maintenance from "@audit/application/admin/maintenance"
import * as adminSignup from "@audit/application/admin/signup"
import { Effect, Schema } from "effect"
import pkg from "../../../../package.json" with { type: "json" }
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

const serverVersion = Schema.decodeUnknownSync(Schema.Struct({ version: Schema.String }))(pkg)

export const adminHandlers: GroupHandlers<"admin", ServerServices> = {
  overview: () =>
    adminQueries.overview.pipe(
      Effect.map((overview) => ({
        ...overview,
        version: serverVersion.version,
        gitSha: process.env.GIT_SHA ?? null,
      })),
    ),
  accessItem: ({ params }) => adminQueries.accessItem(params.entityId),
  accessPerson: ({ params }) => adminQueries.accessPerson(params.userId),
  updateSecurity: ({ payload }) =>
    adminCommands.updateSecurity.execute(payload).pipe(Effect.asVoid),
  updateBranding: ({ payload }) =>
    adminCommands.updateBranding.execute(payload).pipe(Effect.asVoid),
  updateRetention: ({ payload }) =>
    adminCommands.updateRetention.execute(payload).pipe(Effect.asVoid),
  updateEditor: ({ payload }) => adminCommands.updateEditor.execute(payload).pipe(Effect.asVoid),
  emailStatus: () => adminQueries.emailStatus,
  runOrphanCleanup: () => adminCommands.runOrphanCleanup.execute({}),
  maintenance: () => maintenance.maintenanceStatus,
  rebalanceBoards: () => maintenance.requestRebalanceBoards.execute({}),
  compactDocs: () => maintenance.requestDocCompaction.execute({}),
  reembed: () => maintenance.requestReembed.execute({}),
  emailTest: ({ payload }) => adminCommands.sendEmailTest.execute(payload).pipe(Effect.asVoid),
  storage: () => adminQueries.storage,
  pendingSignups: () => adminSignup.pendingSignups,
  approveSignup: ({ params }) => adminSignup.approveSignup.execute({ id: params.id }),
  rejectSignup: ({ params }) => adminSignup.rejectSignup.execute({ id: params.id }),
}
