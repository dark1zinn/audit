import type { BoardColumnPage, BoardView } from "@audit/domain/tasks/schema"

/**
 * Appends a further page to one column of a cached board view. A card already in the view, in any
 * column (placed there by a move, an update or a realtime event after the first page loaded), is
 * not added again; the column's `taskCount` already counts it, so counts are left alone.
 */
export const appendColumnPage = (
  view: BoardView,
  columnId: string,
  page: BoardColumnPage,
): BoardView => {
  const shown = new Set(view.columns.flatMap((column) => column.tasks.map((task) => task.id)))
  const added = page.tasks.filter((task) => !shown.has(task.id))
  return {
    ...view,
    columns: view.columns.map((column) =>
      column.id !== columnId
        ? column
        : {
            ...column,
            tasks: [...column.tasks, ...added].toSorted((a, b) =>
              a.position < b.position ? -1 : a.position > b.position ? 1 : 0,
            ),
            nextCursor: page.nextCursor,
          },
    ),
  }
}
