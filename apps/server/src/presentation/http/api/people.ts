/** Handlers for the `people` API group. */
import * as peopleCommands from "@audit/application/people/commands"
import { Effect } from "effect"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const peopleHandlers: GroupHandlers<"people", ServerServices> = {
  transferOwnership: ({ params }) =>
    peopleCommands.transferOwnership.execute({ userId: params.userId }),
  deleteMember: ({ params }) => peopleCommands.deleteMember.execute(params.userId),
  // A GET never carries an Idempotency-Key, so the key-reuse ValidationError cannot happen.
  exportMine: () =>
    peopleCommands.exportMine
      .execute(undefined)
      .pipe(Effect.catchTags({ NotFound: Effect.die, ValidationError: Effect.die })),
}
