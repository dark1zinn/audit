/** Handlers for the `tasks` API group. */
import * as taskCommands from "@audit/application/tasks/commands"
import * as taskQueries from "@audit/application/tasks/queries"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const tasksHandlers: GroupHandlers<"tasks", ServerServices> = {
  board: ({ params, query }) => taskQueries.boardView(params.boardId, query),
  boardColumn: ({ params, query }) =>
    taskQueries.boardColumnTasks(params.boardId, params.columnId, query),
  list: ({ params, query }) => taskQueries.listTasks(params.projectId, query),
  calendar: ({ params, query }) => taskQueries.calendarItems(params.projectId, query),
  mine: () => taskQueries.myTasks(),
  get: ({ params }) => taskQueries.taskDetail(params.taskId),
  byNumber: ({ params }) => taskQueries.taskByNumber(params.projectId, params.number),
  subtasks: ({ params }) => taskQueries.subtasksOf(params.taskId),
  create: ({ params, payload }) =>
    taskCommands.createTask.execute({ boardId: params.boardId, ...payload }),
  update: ({ params, payload }) =>
    taskCommands.updateTask.execute({ taskId: params.taskId, ...payload }),
  move: ({ params, payload }) =>
    taskCommands.moveTask.execute({ taskId: params.taskId, ...payload }),
  delete: ({ params, payload }) =>
    taskCommands.deleteTask.execute({ taskId: params.taskId, ...payload }),
  bulkMove: ({ payload }) => taskCommands.bulkMoveTasks.execute(payload),
  bulkAssign: ({ payload }) => taskCommands.bulkAssignTasks.execute(payload),
  bulkLabel: ({ payload }) => taskCommands.bulkLabelTasks.execute(payload),
  bulkDelete: ({ payload }) => taskCommands.bulkDeleteTasks.execute(payload),
  link: ({ params, payload }) =>
    taskCommands.linkTask.execute({ taskId: params.taskId, ...payload }),
  unlink: ({ params, payload }) =>
    taskCommands.unlinkTask.execute({ taskId: params.taskId, ...payload }),
  watch: ({ params }) => taskCommands.watchTaskCommand.execute({ taskId: params.taskId }),
  unwatch: ({ params }) => taskCommands.unwatchTask.execute({ taskId: params.taskId }),
  createComment: ({ params, payload }) =>
    taskCommands.createComment.execute({ taskId: params.taskId, ...payload }),
  updateComment: ({ params, payload }) =>
    taskCommands.updateComment.execute({ commentId: params.commentId, ...payload }),
  deleteComment: ({ params }) =>
    taskCommands.deleteComment.execute({ commentId: params.commentId }),
  savedFilters: ({ params }) => taskQueries.savedFiltersOf(params.projectId),
  createSavedFilter: ({ params, payload }) =>
    taskCommands.createSavedFilter.execute({ projectId: params.projectId, ...payload }),
  deleteSavedFilter: ({ params }) =>
    taskCommands.deleteSavedFilter.execute({ filterId: params.filterId }),
}
