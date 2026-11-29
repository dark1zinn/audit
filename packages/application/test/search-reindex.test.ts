import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { reindex } from "@audit/application/admin/operator"
import { createChannel, postMessage } from "@audit/application/chat/commands"
import { createDoc } from "@audit/application/docs/commands"
import { createProject } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { SearchStore } from "@audit/application/search/ports"
import { reindexSearchInBatches } from "@audit/application/search/reindex"
import { Transactions } from "@audit/application/shared/transactions"
import { createTask } from "@audit/application/tasks/commands"
import { TrailStore } from "@audit/application/trail"
import { CurrentActor } from "@audit/domain/actor"
import type { BoardId, EntityId, ProjectId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { type Person, runAs, setupWorkspace, system } from "@audit/testkit/fixtures"
import { Effect } from "effect"

let database: TestDatabase
let owner: Person

const body = (text: string) => ({
  type: "doc" as const,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

/** One transaction as the reindex ran it: its search-text writes and trail actions. */
interface Frame {
  updates: number
  readonly trail: Array<string>
}

/**
 * Runs `effect` as the system with transactions, search-text writes and trail appends observed, and
 * returns its result and the outermost transactions it opened.
 */
const observed = async <A, E>(effect: Effect.Effect<A, E, TestServices | CurrentActor>) => {
  const frames: Array<Frame> = []
  const open: Array<Frame> = []
  const result = await database.runtime.runPromise(
    Effect.gen(function* () {
      const transactions = yield* Transactions
      const search = yield* SearchStore
      const trail = yield* TrailStore
      return yield* effect.pipe(
        Effect.provideService(
          Transactions,
          Transactions.of({
            withTransaction: (inner) =>
              Effect.suspend(() => {
                const frame: Frame = { updates: 0, trail: [] }
                if (open.length === 0) frames.push(frame)
                open.push(open[0] ?? frame)
                return transactions
                  .withTransaction(inner)
                  .pipe(Effect.ensuring(Effect.sync(() => open.pop())))
              }),
          }),
        ),
        Effect.provideService(
          SearchStore,
          SearchStore.of({
            ...search,
            updateSearchText: (id, text) =>
              Effect.suspend(() => {
                open[0]!.updates++
                return search.updateSearchText(id, text)
              }),
          }),
        ),
        Effect.provideService(
          TrailStore,
          TrailStore.of({
            ...trail,
            append: (row, key) =>
              Effect.suspend(() => {
                open[0]?.trail.push(row.action)
                return trail.append(row, key)
              }),
          }),
        ),
      )
    }).pipe(Effect.provideService(CurrentActor, system)),
  )
  return { result, frames }
}

/** Entity types whose search text the reindex rebuilds. */
const INDEXED = ["task", "project", "channel", "event", "message", "comment", "doc"]

const searchTexts = async () => {
  const rows = await database.superuser`
    select id, search_text from entities
    where type in ${database.superuser(INDEXED)} and search_text <> '' order by id`
  return rows.map((row: { id: string; search_text: string }) => [row.id, row.search_text])
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "REIX", name: "Reindex", visibility: "workspace" }))
  const boardId = (await runAs(
    database,
    owner.actor,
  )(defaultBoardId(project.id as ProjectId))) as BoardId
  for (const title of ["alpha", "bravo", "charlie"]) {
    await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title, description: body(`${title} details`) }))
  }
  const channel = await runAs(
    database,
    owner.actor,
  )(createChannel.execute({ name: "reindex-room", kind: "public", topic: "indexing" }))
  for (const text of ["first note", "second note", "third note"]) {
    await runAs(
      database,
      owner.actor,
    )(postMessage.execute({ channelId: channel.id, body: body(text) }))
  }
  await runAs(
    database,
    owner.actor,
  )(createDoc.execute({ parentId: project.id as EntityId, title: "Reindex doc" }))
}, 60_000)

afterAll(() => database.drop())

describe("search reindex", () => {
  test("writes search text outside the short transaction that records the reindex", async () => {
    const expected = await searchTexts()
    await database.superuser`
      update entities set search_text = '' where type in ${database.superuser(INDEXED)}`

    const { result, frames } = await observed(reindex)

    expect(await searchTexts()).toEqual(expected)
    const recording = frames.filter((frame) => frame.trail.includes("search.reindexed"))
    expect(recording).toEqual([{ updates: 0, trail: ["search.reindexed"] }])
    const written = frames.reduce((total, frame) => total + frame.updates, 0)
    expect(written).toBe(result.updated)
    expect(result.updated).toBeGreaterThanOrEqual(expected.length)
  })

  test("pages through every entity, one transaction per batch", async () => {
    const expected = await searchTexts()
    await database.superuser`
      update entities set search_text = '' where type in ${database.superuser(INDEXED)}`

    const { result, frames } = await observed(reindexSearchInBatches(2))

    expect(await searchTexts()).toEqual(expected)
    const batches = frames.filter((frame) => frame.trail.length === 0)
    expect(Math.max(...batches.map((frame) => frame.updates))).toBe(2)
    expect(batches.reduce((total, frame) => total + frame.updates, 0)).toBe(result.updated)
  })
})
