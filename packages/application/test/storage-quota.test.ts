import { afterAll, beforeAll, expect, test } from "bun:test"
import { uploadLogo } from "@audit/application/admin/commands"
import { uploadFile } from "@audit/application/files/commands"
import { createProject } from "@audit/application/projects/commands"
import type { EntityId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Exit } from "effect"

const GIGABYTE = 1024 * 1024 * 1024
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\n%fake body\n")
/** A 1×1 transparent PNG. */
const PNG = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
)

let database: TestDatabase
let owner: Person
let parentId: EntityId
/** An uploaded file whose recorded size is inflated to fill the quota. */
let ballastId: string

/** Leaves room in the 1 GB quota for `free` more bytes. */
const leaveFree = async (free: number) => {
  await database.superuser`
    update files set size = ${GIGABYTE - free} - (select coalesce(sum(size), 0) from files where id <> ${ballastId}) where id = ${ballastId}`
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "QUOTA", name: "Quota", visibility: "restricted" }))
  parentId = project.id as EntityId
  await database.superuser`
    update workspace set settings = coalesce(settings, '{}'::jsonb) || '{"storageQuotaGb": 1}'::jsonb`
  const ballast = await runAs(
    database,
    owner.actor,
  )(uploadFile.execute({ parentId, name: "ballast.pdf", content: new Blob([PDF_BYTES]) }))
  ballastId = ballast.id
}, 30_000)

afterAll(() => database.drop())

test("parallel uploads that each fit cannot together pass the storage quota", async () => {
  await leaveFree(PDF_BYTES.byteLength + PDF_BYTES.byteLength / 2)
  const exits = await Promise.all(
    ["a.pdf", "b.pdf", "c.pdf"].map((name) =>
      exitAs(
        database,
        owner.actor,
      )(uploadFile.execute({ parentId, name, content: new Blob([PDF_BYTES]) })),
    ),
  )
  expect(exits.filter(Exit.isSuccess)).toHaveLength(1)
  const [row] = await database.superuser`select coalesce(sum(size), 0)::bigint as used from files`
  expect(Number(row.used)).toBeLessThanOrEqual(GIGABYTE)
})

test("parallel logo uploads cannot together pass the storage quota", async () => {
  await leaveFree(PNG.byteLength + PNG.byteLength / 2)
  const exits = await Promise.all(
    ["a.png", "b.png", "c.png"].map((name) =>
      exitAs(database, owner.actor)(uploadLogo.execute({ name, content: new Blob([PNG]) })),
    ),
  )
  expect(exits.filter(Exit.isSuccess)).toHaveLength(1)
  const [row] = await database.superuser`select coalesce(sum(size), 0)::bigint as used from files`
  expect(Number(row.used)).toBeLessThanOrEqual(GIGABYTE)
})
