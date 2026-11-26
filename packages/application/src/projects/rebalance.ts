/**
 * Rewrites a board's column and task position keys into short, evenly spaced keys. Keys grow when
 * items are repeatedly placed between the same neighbours; this keeps them under the length limit.
 * Relative order never changes.
 */
import { BoardId, type ColumnId, type TaskId } from "@audit/domain/ids"
import { initialKeys } from "@audit/domain/ordering"
import { defineJob } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { record } from "../trail.ts"
import { ProjectStore } from "./ports.ts"

export const boardRebalance = defineJob("board.rebalance", Schema.Struct({ boardId: BoardId }))

/** Rebalances every board. Enqueued on demand from the admin maintenance page. */
export const boardsRebalanceJob = defineJob("boards.rebalance", Schema.Struct({}))

/** Assigns fresh keys to every column and to every live task of `boardId`, in current order. */
export const rebalanceBoard = (boardId: BoardId) =>
  Effect.gen(function* () {
    const store = yield* ProjectStore
    const columns = yield* store.listColumnPositions(boardId)
    const columnKeys = initialKeys(columns.length)
    for (const [index, column] of columns.entries()) {
      yield* store.updateColumnPosition(column.id, columnKeys[index]!)
    }

    const items = yield* store.listBoardTasks(boardId)
    const byColumn = new Map<ColumnId, TaskId[]>()
    for (const item of items) {
      const group = byColumn.get(item.columnId) ?? []
      group.push(item.id)
      byColumn.set(item.columnId, group)
    }
    for (const ids of byColumn.values()) {
      const keys = initialKeys(ids.length)
      for (const [index, id] of ids.entries()) {
        yield* store.updateTaskPosition(id, keys[index]!)
      }
    }
  })

/** Rebalances every board in one pass; the job runs it as the system actor. */
export const rebalanceAllBoards = Command.make("boards.rebalance", {
  input: Schema.Struct({}),
  output: Schema.Struct({ count: Schema.Number }),
  authorize: () =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireCapability("workspace.settings")
    }),
  run: () =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const all = yield* store.listAllBoardIds()
      for (const id of all) yield* rebalanceBoard(id)
      const result = { count: all.length }
      yield* record({ action: "board.rebalanced_all", details: result })
      return result
    }),
})
