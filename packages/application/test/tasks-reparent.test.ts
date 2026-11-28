import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createProject } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { createTask, updateTask } from "@audit/application/tasks/commands"
import type { BoardId, ProjectId, TaskId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let boardId: BoardId

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "REP", name: "Reparent", visibility: "workspace" }))
  boardId = (await runAs(database, owner.actor)(defaultBoardId(project.id as ProjectId)))!
}, 60_000)

afterAll(() => database.drop())

const task = async (title: string, parentId: TaskId | null = null) =>
  (await runAs(database, owner.actor)(createTask.execute({ boardId, title, parentId })))
    .id as TaskId

/** Backends of this database waiting on a lock. */
const lockWaiters = async () => {
  const [{ waiting }] = await database.superuser`
    select count(*)::int as waiting from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock'`
  return waiting as number
}

/** Polls `done`: a lock wait in another backend has no event to await. */
const until = async (done: () => Promise<boolean>) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await done()) return
    await Bun.sleep(30)
  }
}

/** True when following `parent_id` up from `id` comes back to an entity already seen. */
const inCycle = async (id: string) => {
  const [{ cyclic }] = await database.superuser`
    with recursive up as (
      select e.id, e.parent_id from entities e where e.id = ${id}
      union all
      select p.id, p.parent_id from up join entities p on p.id = up.parent_id
    ) cycle id set is_cycle using visited
    select coalesce(bool_or(is_cycle), false) as cyclic from up`
  return cyclic as boolean
}

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? Cause.findErrorOption(exit.cause).pipe(
        Option.map((error) =>
          typeof error === "object" && error !== null && "_tag" in error
            ? String(error._tag)
            : "unknown",
        ),
        Option.getOrElse(() => "defect"),
      )
    : "success"

describe("concurrent reparents", () => {
  test("two moves that would close a loop: one wins, the other is refused", async () => {
    const b = await task("B")
    const c = await task("C", b)
    const a = await task("A")
    const d = await task("D", a)

    // Holds D so the first move stops after its cycle check, while re-pathing A's subtree.
    const released = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const blocker = database.superuser.begin(async (tx) => {
      await tx`select 1 from entities where id = ${d} for update`
      held.resolve()
      await released.promise
    })
    await held.promise

    const first = exitAs(database, owner.actor)(updateTask.execute({ taskId: a, parentId: c }))
    await until(async () => (await lockWaiters()) >= 1)
    let secondDone = false
    const second = exitAs(
      database,
      owner.actor,
    )(updateTask.execute({ taskId: b, parentId: a })).finally(() => (secondDone = true))
    await until(async () => secondDone || (await lockWaiters()) >= 2)
    released.resolve()
    await blocker

    const outcomes = [failureTag(await first), failureTag(await second)].toSorted()
    expect(outcomes).toEqual(["ValidationError", "success"])
    expect(await inCycle(a)).toBe(false)
  })
})

describe("the entities parent trigger", () => {
  test("refuses a parent change that would make an entity its own ancestor", async () => {
    const top = await task("Top")
    const middle = await task("Middle", top)
    const bottom = await task("Bottom", middle)
    const attempt = database.superuser.begin(async (tx) => {
      await tx`set local statement_timeout = '5s'`
      await tx`update entities set parent_id = ${bottom} where id = ${top}`
    })
    await expect(attempt).rejects.toThrow("cannot be its own ancestor")
    expect(await inCycle(top)).toBe(false)
  })
})

describe("lock order", () => {
  test("creating a task while the project is being updated waits instead of deadlocking", async () => {
    const [{ project_id: projectId }] = await database.superuser`
      select project_id from boards where id = ${boardId}`
    // Takes the project's locks in project.update's order: its entity row, then its project row.
    const entityHeld = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const updater = database.superuser.begin(async (tx) => {
      await tx`set local deadlock_timeout = '100ms'`
      await tx`select 1 from entities where id = ${projectId} for update`
      entityHeld.resolve()
      await proceed.promise
      await tx`update projects set name = name where id = ${projectId}`
    })
    await entityHeld.promise

    const created = exitAs(database, owner.actor)(createTask.execute({ boardId, title: "Racer" }))
    await until(async () => (await lockWaiters()) >= 1)
    proceed.resolve()

    await updater
    expect(failureTag(await created)).toBe("success")
  })
})
