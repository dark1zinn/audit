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
    const row = yield* reads.findBoard(boardId)
    if (row === undefined || row.deletedAt !== null) {
      return yield* new NotFound({ entity: "board", id: boardId })
    }
    return row
  })

/** Columns of a board in position order, with counts of the live tasks the caller can read. */
export const boardColumnsWithCounts = (boardId: BoardId) =>
  Effect.gen(function* () {
    const reads = yield* ProjectReads
    const columns = yield* reads.listColumns(boardId)
    const counts = yield* reads.countTasksByColumn(yield* CurrentActor, boardId)
    const countByColumn = new Map(counts.map((row) => [row.columnId, row.count]))
    return columns.map((column): BoardColumn => ({
      ...column,
      taskCount: countByColumn.get(column.id) ?? 0,
    }))
  })

export const loadBoard = (boardId: BoardId) =>
  Effect.gen(function* () {
    const row = yield* boardRow(boardId)
    const columns = yield* boardColumnsWithCounts(boardId)
    return {
      id: row.id,
      projectId: row.projectId,
      name: row.name,
      position: row.position,
      restricted: row.restricted,
      version: row.version,
      columns,
    } satisfies Board
  })
