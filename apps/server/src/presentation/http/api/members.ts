/** Handlers for the `members` API group. */
import * as identity from "@audit/application/identity/commands"
import * as identityQueries from "@audit/application/identity/queries"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const membersHandlers: GroupHandlers<"members", ServerServices> = {
  list: () => identityQueries.listMembers,
  changeRole: ({ payload }) => identity.changeRole.execute(payload),
  deactivate: ({ params }) => identity.deactivateMember.execute(params.userId),
  reactivate: ({ params }) => identity.reactivateMember.execute(params.userId),
  revokeSessions: ({ params }) => identity.revokeSessions.execute(params.userId),
  resetTwoFactor: ({ params }) => identity.resetTwoFactor.execute(params.userId),
  passwordResetLink: ({ params }) => identity.createPasswordResetLink.execute(params.userId),
}
