/**
 * Rewrites a board's column and task position keys into short, evenly spaced keys. Keys grow when
 * items are repeatedly placed between the same neighbours; this keeps them under the length limit.
 * Relative order never changes.
 */
import { CurrentActor } from "@audit/domain/actor"
import { Forbidden } from "@audit/domain/errors"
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

const Rebalanced = Schema.Struct({ columns: Schema.Number, tasks: Schema.Number })

/**
 * Locks the board's positions, then assigns fresh keys to every column and to every live task of
 * `boardId`, in current order. Runs inside the caller's transaction; the lock makes concurrent task
 * creations and moves wait, so the order read here is the committed one.
 */
const rewritePositions = (boardId: BoardId) =>
  Effect.gen(function* () {
    const store = yield* ProjectStore
    const projectId = yield* store.lockBoardPositions(boardId)
    if (projectId === undefined) return undefined

    const columns = yield* store.listColumnPositions(boardId)
    const columnKeys = initialKeys(columns.length)
    yield* store.rewriteColumnPositions(
      boardId,
      columns.map((column, index) => ({ id: column.id, position: columnKeys[index]! })),
    )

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
    return { projectId, columns: columns.length, tasks: items.length }
  })

/** Rebalances one board in one transaction; the job runs it as the system actor. */
export const rebalanceBoard = Command.make("board.rebalance", {
  input: Schema.Struct({ boardId: BoardId }),
  output: Rebalanced,
  authorize: () =>
    Effect.gen(function* () {
      const actor = yield* CurrentActor
      if (actor._tag !== "system") {
        return yield* new Forbidden({
          action: "board.rebalance",
          message: "Only background jobs can do this",
        })
      }
    }),
  run: ({ boardId }) =>
    Effect.gen(function* () {
      const result = yield* rewritePositions(boardId)
      if (result === undefined) return { columns: 0, tasks: 0 }
      const counts = { columns: result.columns, tasks: result.tasks }
      yield* record({
        action: "board.rebalanced",
        entityId: boardId,
        entityType: "board",
        projectId: result.projectId,
        details: counts,
      })
      return counts
    }),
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
      for (const id of all) yield* rewritePositions(id)
      const result = { count: all.length }
      yield* record({ action: "board.rebalanced_all", details: result })
      return result
    }),
})
