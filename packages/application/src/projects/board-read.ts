/** Board loading shared by commands and queries. Authorization is the caller's job. */
import { CurrentActor } from "@audit/domain/actor"
import { NotFound } from "@audit/domain/errors"
import type { BoardId } from "@audit/domain/ids"
import type { Board, BoardColumn } from "@audit/domain/projects/schema"
import { Effect } from "effect"
import { ProjectReads } from "./ports.ts"

/** A board row including soft-deleted boards is never returned; deleted boards are NotFound. */
export const boardRow = (boardId: BoardId) =>
  Effect.gen(function* () {
    const reads = yield* ProjectReads
    const [row] = yield* reads.listBoards([boardId])
    if (row === undefined || row.deletedAt !== null) {
      return yield* new NotFound({ entity: "board", id: boardId })
    }
    return row
  })

/**
 * Columns of these boards in position order, with counts of the live tasks the caller can read,
 * keyed by board.
 */
const columnsWithCounts = (boardIds: ReadonlyArray<BoardId>) =>
  Effect.gen(function* () {
    const reads = yield* ProjectReads
    const columns = yield* reads.listColumnsOf(boardIds)
    const counts = yield* reads.countTasksByColumn(yield* CurrentActor, boardIds)
    const countByColumn = new Map(counts.map((row) => [row.columnId, row.count]))
    const byBoard = new Map<BoardId, BoardColumn[]>()
    for (const column of columns) {
      const list = byBoard.get(column.boardId) ?? []
      list.push({ ...column, taskCount: countByColumn.get(column.id) ?? 0 })
      byBoard.set(column.boardId, list)
    }
    return byBoard
  })

/** Columns of a board in position order, with counts of the live tasks the caller can read. */
export const boardColumnsWithCounts = (boardId: BoardId) =>
  columnsWithCounts([boardId]).pipe(Effect.map((byBoard) => byBoard.get(boardId) ?? []))

/**
 * These boards with their columns, in the order given; three queries whatever their number. A
 * missing or soft-deleted board fails with NotFound.
 */
export const loadBoards = (boardIds: ReadonlyArray<BoardId>) =>
  Effect.gen(function* () {
    if (boardIds.length === 0) return []
    const reads = yield* ProjectReads
    const rows = new Map((yield* reads.listBoards(boardIds)).map((row) => [row.id, row]))
    const columns = yield* columnsWithCounts(boardIds)
    return yield* Effect.forEach(boardIds, (boardId) => {
      const row = rows.get(boardId)
      if (row === undefined || row.deletedAt !== null) {
        return Effect.fail(new NotFound({ entity: "board", id: boardId }))
      }
      return Effect.succeed({
        id: row.id,
        projectId: row.projectId,
        name: row.name,
        position: row.position,
        restricted: row.restricted,
        version: row.version,
        columns: columns.get(boardId) ?? [],
      } satisfies Board)
    })
  })

export const loadBoard = (boardId: BoardId) =>
  loadBoards([boardId]).pipe(Effect.map((boards) => boards[0]!))
