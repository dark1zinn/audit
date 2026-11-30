/** Handlers for the `me` API group. */
import * as identity from "@audit/application/identity/commands"
import * as identityQueries from "@audit/application/identity/queries"
import { Effect } from "effect"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const meHandlers: GroupHandlers<"me", ServerServices> = {
  get: () => identityQueries.getMe.pipe(Effect.orDie),
  updateProfile: ({ payload }) =>
    identity.updateProfile.execute(payload).pipe(
      Effect.andThen(identityQueries.getMe),
      Effect.catchTags({
        Forbidden: (e) => Effect.die(e),
        NotFound: (e) => Effect.die(e),
        Unauthorized: (e) => Effect.die(e),
      }),
    ),
  updateEditor: ({ payload }) =>
    identity.updateEditorPrefs.execute(payload).pipe(
      Effect.andThen(identityQueries.getMe),
      Effect.catchTags({
        Forbidden: (e) => Effect.die(e),
        NotFound: (e) => Effect.die(e),
        Unauthorized: (e) => Effect.die(e),
      }),
    ),
}
