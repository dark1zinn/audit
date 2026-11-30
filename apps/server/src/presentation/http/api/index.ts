/** Every `AuditApi` handler, by group, for `mountApi`. */
import { setupHandlers } from "./setup.ts"
import { joinHandlers } from "./join.ts"
import { meHandlers } from "./me.ts"
import { workspaceHandlers } from "./workspace.ts"
import { membersHandlers } from "./members.ts"
import { invitesHandlers } from "./invites.ts"
import { teamsHandlers } from "./teams.ts"
import { trailHandlers } from "./trail.ts"
import { calendarHandlers } from "./calendar.ts"
import { projectsHandlers } from "./projects.ts"
import { boardsHandlers } from "./boards.ts"
import { tasksHandlers } from "./tasks.ts"
import { notificationsHandlers } from "./notifications.ts"
import { chatHandlers } from "./chat.ts"
import { docsHandlers } from "./docs.ts"
import { entitiesHandlers } from "./entities.ts"
import { peopleHandlers } from "./people.ts"
import { adminHandlers } from "./admin.ts"
import { aiAdminHandlers } from "./ai-admin.ts"
import { aiHandlers } from "./ai.ts"
import { signupHandlers } from "./signup.ts"
import { searchHandlers } from "./search.ts"
import { tagsHandlers } from "./tags.ts"
import { graphHandlers } from "./graph.ts"
import type { ApiHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const apiHandlers: ApiHandlers<ServerServices> = {
  setup: setupHandlers,
  join: joinHandlers,
  me: meHandlers,
  workspace: workspaceHandlers,
  members: membersHandlers,
  invites: invitesHandlers,
  teams: teamsHandlers,
  trail: trailHandlers,
  calendar: calendarHandlers,
  projects: projectsHandlers,
  boards: boardsHandlers,
  tasks: tasksHandlers,
  notifications: notificationsHandlers,
  chat: chatHandlers,
  docs: docsHandlers,
  entities: entitiesHandlers,
  people: peopleHandlers,
  admin: adminHandlers,
  aiAdmin: aiAdminHandlers,
  ai: aiHandlers,
  signup: signupHandlers,
  search: searchHandlers,
  tags: tagsHandlers,
  graph: graphHandlers,
}
