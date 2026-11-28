import { afterAll, beforeAll, expect, test } from "bun:test"
import { createProject } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { SCAN_BUDGET, search } from "@audit/application/search/queries"
import { SearchReads } from "@audit/application/search/ports"
import { createTask } from "@audit/application/tasks/commands"
import { CurrentActor } from "@audit/domain/actor"
import type { BoardId, ProjectId } from "@audit/domain/ids"
import type { SearchHit, SearchQuery } from "@audit/domain/search/schema"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Effect } from "effect"

const HIDDEN_COUNT = 5000

let database: TestDatabase
let owner: Person
let reader: Person

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  reader = await addPerson(database, owner, "budget reader", "member")

  const hidden = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "SECRET", name: "Secret", visibility: "restricted" }))
  // Hidden matches in bulk, newer than the visible ones so they rank first.
  await database.superuser`
    insert into entities (type, project_id, parent_id, title, created_by, updated_at, search)
    select 'doc', ${hidden.id}, ${hidden.id}, 'quokka secret ' || g, ${owner.userId},
      now() + interval '1 day', to_tsvector(audit_search_config(), 'quokka secret ' || g)
    from generate_series(1, ${HIDDEN_COUNT}) g`

  const open = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "PUBLIC", name: "Public", visibility: "workspace" }))
  const board = (await runAs(
    database,
    owner.actor,
  )(defaultBoardId(open.id as ProjectId))) as BoardId
  for (const title of ["quokka open one", "quokka open two", "quokka open three", "quokke"]) {
    await runAs(database, owner.actor)(createTask.execute({ boardId: board, title }))
  }
}, 120_000)

afterAll(() => database.drop())

/** Runs one search as the reader, counting the candidate rows it reads. */
const searchCounting = (query: SearchQuery) =>
  database.runtime.runPromise(
    Effect.gen(function* () {
      const reads = yield* SearchReads
      let scanned = 0
      const counting = SearchReads.of({
        ...reads,
        listWindow: (viewer, request) =>
          reads
            .listWindow(viewer, request)
            .pipe(Effect.tap((rows) => Effect.sync(() => (scanned += rows.length)))),
      })
      const page = yield* search(query).pipe(Effect.provideService(SearchReads, counting))
      return { page, scanned }
    }).pipe(Effect.provideService(CurrentActor, reader.actor)),
  )

test("a search reads a bounded number of candidates however many matches are hidden", async () => {
  const hits: SearchHit[] = []
  let cursor: string | null = null
  for (let pages = 0; pages < 20; pages++) {
    const { page, scanned } = await searchCounting({
      q: "quokka",
      limit: 2,
      ...(cursor === null ? {} : { cursor }),
    })
    // The first page may add a similar-title scan when the word scan found nothing visible.
    expect(scanned).toBeLessThanOrEqual(pages === 0 ? 2 * SCAN_BUDGET : SCAN_BUDGET)
    hits.push(...page.hits)
    cursor = page.nextCursor
    if (cursor === null) break
  }
  expect(cursor).toBeNull()
  // Paging through still yields exactly the visible matches, each once.
  expect(hits.map((hit) => hit.title).sort()).toEqual([
    "quokka open one",
    "quokka open three",
    "quokka open two",
    "quokke",
  ])
}, 120_000)

test("a first page with no visible word match within the budget falls back to similar titles", async () => {
  const { page } = await searchCounting({ q: "quokka", limit: 10 })
  expect(page.hits.length).toBeGreaterThan(0)
  expect(page.hits.every((hit) => !hit.title.includes("secret"))).toBe(true)
}, 120_000)
