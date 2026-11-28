import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { DocsStore } from "@audit/application/docs/ports"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

/*
 * The doc jobs scan every doc on each run, so their filters must be answerable from an index. With
 * a workspace of small, review-free docs analysed, the transaction's own index statistics show
 * whether the store's real query reached the index.
 */

let database: TestDatabase

beforeAll(async () => {
  database = await makeTestDatabase()
  await database.superuser`
    with created as (
      insert into entities (id, type, title, parent_id)
      select gen_random_uuid(), 'doc', 'Doc ' || n, ${WORKSPACE_SPACE_ID}
      from generate_series(1, 2000) n
      returning id)
    insert into docs (id, position, ydoc) select id, 'a', '\\x00'::bytea from created`
  await database.superuser`analyze docs`
  await database.superuser`analyze entities`
}, 30_000)

afterAll(() => database.drop())

/** Scans of `index` made by `query`, counted in the transaction it runs in. */
const indexScans = (
  index: string,
  query: (store: typeof DocsStore.Service) => Effect.Effect<unknown>,
) =>
  database.runtime.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const store = yield* DocsStore
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* query(store)
          const rows = yield* sql<{ scans: number }>`
            select coalesce(pg_stat_get_xact_numscans(to_regclass(${index})), 0)::int as scans`
          return rows[0]?.scans ?? 0
        }),
      )
    }).pipe(Effect.orDie),
  )

describe("doc job queries", () => {
  test("compaction finds oversized docs through an index", async () => {
    expect(
      await indexScans("docs_ydoc_bytes_idx", (store) => store.listCompactionCandidates(64 * 1024)),
    ).toBeGreaterThan(0)
  })

  test("the review-due query reads only docs with a review interval through an index", async () => {
    expect(
      await indexScans("docs_review_idx", (store) => store.listReviewDue(new Date())),
    ).toBeGreaterThan(0)
  })
})
