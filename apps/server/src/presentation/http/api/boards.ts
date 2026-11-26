/** Handlers for the `boards` API group. */
import * as projectCommands from "@audit/application/projects/commands"
import * as projectQueries from "@audit/application/projects/queries"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const boardsHandlers: GroupHandlers<"boards", ServerServices> = {
  list: ({ params }) => projectQueries.projectBoards(params.projectId),
  create: ({ params, payload }) =>
    projectCommands.createBoard.execute({ projectId: params.projectId, ...payload }),
  get: ({ params }) => projectQueries.boardFor(params.boardId),
  rename: ({ params, payload }) =>
    projectCommands.renameBoard.execute({ boardId: params.boardId, ...payload }),
  delete: ({ params }) => projectCommands.deleteBoard.execute({ boardId: params.boardId }),
  setRestricted: ({ params, payload }) =>
    projectCommands.setBoardRestricted.execute({ boardId: params.boardId, ...payload }),
  grant: ({ params, payload }) =>
    projectCommands.grantBoardAccess.execute({ boardId: params.boardId, ...payload }),
  revoke: ({ params, payload }) =>
    projectCommands.revokeBoardAccess.execute({ boardId: params.boardId, ...payload }),
  createColumn: ({ params, payload }) =>
    projectCommands.createColumn.execute({ boardId: params.boardId, ...payload }),
  updateColumn: ({ params, payload }) =>
    projectCommands.updateColumn.execute({ columnId: params.columnId, ...payload }),
  moveColumn: ({ params, payload }) =>
    projectCommands.moveColumn.execute({ columnId: params.columnId, ...payload }),
  deleteColumn: ({ params, payload }) =>
    projectCommands.deleteColumn.execute({ columnId: params.columnId, ...payload }),
  labels: ({ params }) => projectQueries.projectLabels(params.projectId),
  createLabel: ({ params, payload }) =>
    projectCommands.createLabel.execute({ projectId: params.projectId, ...payload }),
  updateLabel: ({ params, payload }) =>
    projectCommands.updateLabel.execute({ labelId: params.labelId, ...payload }),
  deleteLabel: ({ params }) => projectCommands.deleteLabel.execute({ labelId: params.labelId }),
}
