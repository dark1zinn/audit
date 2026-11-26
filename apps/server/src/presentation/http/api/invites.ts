/** Handlers for the `invites` API group. */
import * as identity from "@audit/application/identity/commands"
import * as identityQueries from "@audit/application/identity/queries"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const invitesHandlers: GroupHandlers<"invites", ServerServices> = {
  list: () => identityQueries.listInvites,
  create: ({ payload }) => identity.createInvite.execute(payload),
  revoke: ({ params }) => identity.revokeInvite.execute(params.inviteId),
}
