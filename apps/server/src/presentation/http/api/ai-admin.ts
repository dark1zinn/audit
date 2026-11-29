/** Handlers for the `aiAdmin` API group. */
import * as aiCommands from "@audit/application/ai/commands"
import * as aiQueries from "@audit/application/ai/queries"
import { Effect } from "effect"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const aiAdminHandlers: GroupHandlers<"aiAdmin", ServerServices> = {
  settings: () => aiQueries.aiSettings,
  updateSettings: ({ payload }) => aiCommands.updateSettings.execute(payload),
  providers: () => aiQueries.providerList,
  createProvider: ({ payload }) => aiCommands.createProvider.execute(payload),
  updateProvider: ({ params, payload }) =>
    aiCommands.updateProvider.execute({ providerId: params.providerId, patch: payload }),
  deleteProvider: ({ params }) =>
    aiCommands.deleteProvider.execute({ providerId: params.providerId }),
  testProvider: ({ params }) =>
    aiCommands.testProvider.execute({ providerId: params.providerId }).pipe(
      // A stored base URL that the SSRF policy now refuses is a failed test, not an error.
      Effect.catchTag("ValidationError", (error) =>
        Effect.succeed({ ok: false, message: error.message, latencyMs: 0 }),
      ),
    ),
  usage: ({ query }) => aiQueries.aiUsage(query.month),
}
