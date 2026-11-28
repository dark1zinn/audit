import { afterAll, beforeAll, expect, test } from "bun:test"
import { uploadFile } from "@audit/application/files/commands"
import { FileStore } from "@audit/application/files/ports"
import { createProject } from "@audit/application/projects/commands"
import { BlobStore } from "@audit/application/shared/blob-store"
import { Transactions } from "@audit/application/shared/transactions"
import type { EntityId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Effect, Exit } from "effect"

const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\n%fake body\n")

let database: TestDatabase
let owner: Person
let parentId: EntityId

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "PREP", name: "Prepare", visibility: "restricted" }))
  parentId = project.id as EntityId
}, 30_000)

afterAll(() => database.drop())

interface Observed {
  /** Blob writes, and whether a transaction was open when each happened. */
  readonly puts: Array<{ readonly key: string; readonly inTransaction: boolean }>
}

/** An upload with transactions and blob writes observed; `failInsert` makes the row insert die. */
const observedUpload = (name: string, observed: Observed, failInsert = false) =>
  Effect.gen(function* () {
    const transactions = yield* Transactions
    const blobs = yield* BlobStore
    const files = yield* FileStore
    let open = 0
    return yield* uploadFile.execute({ parentId, name, content: new Blob([PDF_BYTES]) }).pipe(
      Effect.provideService(Transactions, {
        withTransaction: (effect) =>
          Effect.sync(() => open++).pipe(
            Effect.andThen(transactions.withTransaction(effect)),
            Effect.ensuring(Effect.sync(() => open--)),
          ),
      }),
      Effect.provideService(BlobStore, {
        ...blobs,
        put: (key, body) =>
          Effect.sync(() => observed.puts.push({ key, inTransaction: open > 0 })).pipe(
            Effect.andThen(blobs.put(key, body)),
          ),
      }),
      Effect.provideService(FileStore, {
        ...files,
        insertFile: (file) => (failInsert ? Effect.die("insert failed") : files.insertFile(file)),
      }),
    )
  })

const blobExists = (key: string) =>
  database.runtime.runPromise(
    Effect.gen(function* () {
      const blobs = yield* BlobStore
      return (yield* blobs.get(key)) !== null
    }),
  )

test("an upload is hashed and stored before its transaction opens", async () => {
  const observed: Observed = { puts: [] }
  const ref = await runAs(database, owner.actor)(observedUpload("outside.pdf", observed))
  expect(observed.puts.map((put) => put.key)).toEqual([`originals/${ref.id}`])
  expect(observed.puts.every((put) => !put.inTransaction)).toBe(true)
})

test("an upload whose transaction fails removes the blob it stored", async () => {
  const observed: Observed = { puts: [] }
  const exit = await exitAs(database, owner.actor)(observedUpload("doomed.pdf", observed, true))
  expect(Exit.isFailure(exit)).toBe(true)
  expect(observed.puts).toHaveLength(1)
  expect(await blobExists(observed.puts[0]!.key)).toBe(false)
})
