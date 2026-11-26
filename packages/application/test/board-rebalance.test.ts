import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createProject, moveColumn } from "@audit/application/projects/commands"
import { ProjectStore } from "@audit/application/projects/ports"
import { defaultBoardId } from "@audit/application/projects/read"
import { rebalanceBoard } from "@audit/application/projects/rebalance"
import { createTask } from "@audit/application/tasks/commands"
import { CurrentActor } from "@audit/domain/actor"
import type { BoardId, ColumnId, ProjectId } from "@audit/domain/ids"
import { keyBetween } from "@audit/domain/ordering"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { type Person, runAs, setupWorkspace, system } from "@audit/testkit/fixtures"
import { Effect, Exit } from "effect"

let database: TestDatabase
let owner: Person
let projects = 0

const rebalance = (boardId: BoardId) => rebalanceBoard.execute({ boardId })

/** A new board with three tasks in its first column, created in order. */
const boardWithTasks = async () => {
  projects++
  const key = `RB${String.fromCharCode(64 + projects)}`
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key, name: "Rebalance", visibility: "workspace" }))
  const boardId = (await runAs(
    database,
    owner.actor,
  )(defaultBoardId(project.id as ProjectId))) as BoardId
  const ids: Array<string> = []
  for (const title of ["one", "two", "three"]) {
    const task = await runAs(database, owner.actor)(createTask.execute({ boardId, title }))
    ids.push(task.id)
  }
  return { boardId, ids }
}

const taskOrder = async (boardId: string) => {
  const rows = await database.superuser`
    select id from tasks where board_id = ${boardId} order by position collate "C"`
  return rows.map((row: { id: string }) => row.id)
}

const positions = async (boardId: string) => {
  const columns = await database.superuser`
    select id, position from board_columns where board_id = ${boardId} order by id`
  const tasks = await database.superuser`
    select id, position from tasks where board_id = ${boardId} order by id`
  return { columns: [...columns], tasks: [...tasks] }
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
}, 60_000)

afterAll(() => database.drop())

describe("board rebalance", () => {
  test("keeps the order and records the rebalance in the trail", async () => {
    const { boardId, ids } = await boardWithTasks()

    await runAs(database, system)(rebalance(boardId))

    expect(await taskOrder(boardId)).toEqual(ids)
    const trail = await database.superuser`
      select entity_type from trail_events
      where action = 'board.rebalanced' and entity_id = ${boardId}`
    expect(trail.map((row: { entity_type: string }) => row.entity_type)).toEqual(["board"])
  })

  test("rebalances a board whose columns were reordered", async () => {
    const { boardId, ids } = await boardWithTasks()
    const columnOrder = async () => {
      const rows = await database.superuser`
        select id from board_columns where board_id = ${boardId} order by position collate "C"`
      return rows.map((row: { id: string }) => row.id)
    }
    // The last column moves to the front, so its fresh key is still held by the old first column.
    const before = await columnOrder()
    const last = before.at(-1)!
    await runAs(
      database,
      owner.actor,
    )(moveColumn.execute({ columnId: last as ColumnId, afterColumnId: null }))
    const moved = [last, ...before.slice(0, -1)]
    expect(await columnOrder()).toEqual(moved)

    await runAs(database, system)(rebalance(boardId))

    expect(await columnOrder()).toEqual(moved)
    expect(await taskOrder(boardId)).toEqual(ids)
  })

  test("a rebalance that fails midway leaves every position unchanged", async () => {
    const { boardId } = await boardWithTasks()
    // Grown keys, as repeated placements leave them; appending one character keeps the order.
    await database.superuser`
      update board_columns set position = position || 'V' where board_id = ${boardId}`
    await database.superuser`update tasks set position = position || 'V' where board_id = ${boardId}`
    const before = await positions(boardId)

    let writes = 0
    const exit = await database.runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ProjectStore
        const failing = ProjectStore.of({
          ...store,
          updateTaskPosition: (taskId, position) =>
            ++writes === 2
              ? Effect.die("crash during rebalance")
              : store.updateTaskPosition(taskId, position),
        })
        return yield* rebalance(boardId).pipe(Effect.provideService(ProjectStore, failing))
      }).pipe(Effect.provideService(CurrentActor, system), Effect.exit),
    )

    expect(Exit.isFailure(exit)).toBe(true)
    expect(await positions(boardId)).toEqual(before)
  })

  test("waits for a concurrent move and keeps its result", async () => {
    const { boardId, ids } = await boardWithTasks()
    const [first, , last] = ids
    const [front] = await database.superuser`
      select position from tasks where id = ${first}`

    // A concurrent move: lock the task like the move command does, then put it first.
    const mover = await database.superuser.reserve()
    let blocked = false
    try {
      await mover`begin`
      await mover`select id from entities where id = ${last} for update`
      await mover`update tasks set position = ${keyBetween(null, front.position)} where id = ${last}`

      const running = runAs(database, system)(rebalance(boardId))
      // The rebalance runs on another connection; poll Postgres until it waits on the mover's lock.
      for (let attempt = 0; attempt < 500 && !blocked; attempt++) {
        const [waiting] = await database.superuser`
          select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`
        blocked = waiting.n > 0
        if (!blocked) await Bun.sleep(10)
      }
      await mover`commit`
      await running
    } finally {
      mover.release()
    }

    expect(blocked).toBe(true)
    expect(await taskOrder(boardId)).toEqual([last, ...ids.slice(0, 2)])
  })
})
