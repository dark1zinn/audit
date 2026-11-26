/** Handlers for the `teams` API group. */
import * as identity from "@audit/application/identity/commands"
import * as identityQueries from "@audit/application/identity/queries"
import { Effect } from "effect"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

const teamById = (teamId: string) =>
  Effect.map(identityQueries.listTeams, (teams) => teams.find((t) => t.id === teamId)!)

export const teamsHandlers: GroupHandlers<"teams", ServerServices> = {
  list: () => identityQueries.listTeams,
  create: ({ payload }) => identity.createTeam.execute(payload).pipe(Effect.flatMap(teamById)),
  update: ({ payload }) =>
    identity.updateTeam.execute(payload).pipe(Effect.andThen(teamById(payload.teamId))),
  members: ({ params }) => identityQueries.listTeamMembers(params.teamId),
  setMember: ({ payload }) => identity.setTeamMember.execute(payload),
  removeMember: ({ payload }) => identity.removeTeamMember.execute(payload),
}
