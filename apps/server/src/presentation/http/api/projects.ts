/** Handlers for the `projects` API group. */
import * as projectCommands from "@audit/application/projects/commands"
import * as projectQueries from "@audit/application/projects/queries"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const projectsHandlers: GroupHandlers<"projects", ServerServices> = {
  list: () => projectQueries.sidebarProjects(),
  adminList: () => projectQueries.adminProjects(),
  create: ({ payload }) => projectCommands.createProject.execute(payload),
  get: ({ params }) => projectQueries.projectDetailFor(params.projectId),
  update: ({ params, payload }) =>
    projectCommands.updateProject.execute({ projectId: params.projectId, ...payload }),
  archive: ({ params }) => projectCommands.archiveProject.execute({ projectId: params.projectId }),
  unarchive: ({ params }) =>
    projectCommands.unarchiveProject.execute({ projectId: params.projectId }),
  delete: ({ params, payload }) =>
    projectCommands.deleteProject.execute({ projectId: params.projectId, ...payload }),
  restore: ({ params }) => projectCommands.restoreProject.execute({ projectId: params.projectId }),
  access: ({ params }) => projectQueries.projectAccess(params.projectId),
  grant: ({ params, payload }) =>
    projectCommands.grantProjectAccess.execute({ projectId: params.projectId, ...payload }),
  revoke: ({ params, payload }) =>
    projectCommands.revokeProjectAccess.execute({ projectId: params.projectId, ...payload }),
  setRestricted: ({ params, payload }) =>
    projectCommands.setProjectRestricted.execute({ projectId: params.projectId, ...payload }),
}
