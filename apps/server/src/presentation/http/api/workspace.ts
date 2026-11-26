/** Handlers for the `workspace` API group. */
import * as identity from "@audit/application/identity/commands"
import * as identityQueries from "@audit/application/identity/queries"
import { Effect } from "effect"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const workspaceHandlers: GroupHandlers<"workspace", ServerServices> = {
  get: () => identityQueries.getWorkspace,
  update: ({ payload }) =>
    identity.updateWorkspace.execute(payload).pipe(
      Effect.andThen(identityQueries.getWorkspace),
      Effect.catchTag("NotFound", (e) => Effect.die(e)),
    ),
}
