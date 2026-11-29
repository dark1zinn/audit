/** Handlers for the `setup` API group. */
import * as identityQueries from "@audit/application/identity/queries"
import { completeSetupWithToken } from "@audit/application/identity/setup"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const setupHandlers: GroupHandlers<"setup", ServerServices> = {
  status: () => identityQueries.setupStatus,
  complete: ({ payload }) => completeSetupWithToken(payload),
}
