import { BackupError, createBackup } from "@audit/infrastructure/backup/backup"
import { restoreBackup } from "@audit/infrastructure/backup/restore"
import { chainTrail } from "@audit/application/trail-chain"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { runAs, setupWorkspace, system } from "@audit/testkit/fixtures"
import { SQL } from "bun"
import { Redacted } from "effect"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"

const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://audit:audit@127.0.0.1:5432/audit"

let source: TestDatabase
let target: TestDatabase
let out: string
let backupDir: string

const localRoot = (database: TestDatabase) => {
  const storage = database.config.storage
  if (storage.driver !== "local") throw new Error("tests use the local file store")
  return storage.root
}

const targetName = () =>
  new URL(Redacted.value(target.config.databaseMigratorUrl)).pathname.slice(1)

/** Reads the target database on a connection that is closed again, so the restore can rename it. */
const onTarget = async <A>(read: (sql: SQL) => Promise<A>): Promise<A> => {
  const sql = new SQL(Redacted.value(target.config.databaseMigratorUrl), { max: 1 })
  try {
    return await read(sql)
  } finally {
    await sql.close()
  }
}

const workspaceName = () =>
  onTarget(async (sql) => {
    const [row] = await sql<{ name: string }[]>`select name from workspace`
    return row?.name
  })

const leftoverDatabases = async () => {
  const admin = new SQL(adminUrl, { max: 1 })
  try {
    const rows = await admin<{ datname: string }[]>`
      select datname from pg_database where datname like ${`${targetName().slice(0, 40)}\\_%`}`
    return rows.map((row) => row.datname)
  } finally {
    await admin.close()
  }
}

beforeAll(async () => {
  source = await makeTestDatabase()
  await setupWorkspace(source)
  await source.superuser`update workspace set name = 'From the backup'`
  await runAs(source, system)(chainTrail)
  await mkdir(localRoot(source), { recursive: true })
  await writeFile(join(localRoot(source), "backup.txt"), "from the backup")
  out = await mkdtemp(join(tmpdir(), "audit-restore-test-"))
  backupDir = (await createBackup({ config: source.config, out, recipients: [], version: "test" }))
    .dir

  target = await makeTestDatabase()
  await setupWorkspace(target)
  // The restore renames the database, which needs every other connection to it closed.
  await target.runtime.dispose()
  await target.superuser.close()
}, 120_000)

beforeEach(async () => {
  await onTarget((sql) => sql`update workspace set name = 'Live data'`)
  await rm(localRoot(target), { recursive: true, force: true })
  await mkdir(localRoot(target), { recursive: true })
  await writeFile(join(localRoot(target), "live.txt"), "live")
})

afterAll(async () => {
  await rm(out, { recursive: true, force: true })
  await source.drop()
  await target.drop()
})

test("a backup refused by verification leaves the live database and files as they were", async () => {
  let scratchName: string | undefined
  const restoring = restoreBackup(target.config, {
    path: backupDir,
    force: true,
    verify: async (scratch) => {
      const sql = new SQL(Redacted.value(scratch.databaseMigratorUrl), { max: 1 })
      try {
        const [row] = await sql<{ name: string }[]>`select name from workspace`
        scratchName = row?.name
      } finally {
        await sql.close()
      }
      throw new BackupError({ message: "trail does not verify", integrity: true })
    },
  })

  await expect(restoring).rejects.toThrow("trail does not verify")
  expect(scratchName).toBe("From the backup")
  expect(await workspaceName()).toBe("Live data")
  expect(await readdir(localRoot(target))).toEqual(["live.txt"])
  expect(await leftoverDatabases()).toEqual([])
}, 120_000)

test("a verified backup replaces the live database and files", async () => {
  await restoreBackup(target.config, { path: backupDir, force: true, verify: async () => {} })

  expect(await workspaceName()).toBe("From the backup")
  expect(await readdir(localRoot(target))).toContain("backup.txt")
  expect(await readdir(localRoot(target))).not.toContain("live.txt")
  expect(await leftoverDatabases()).toEqual([])
}, 120_000)

test("a login without CREATEDB is refused before anything changes", async () => {
  const role = `restore_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`
  const admin = new SQL(adminUrl, { max: 1 })
  await admin.unsafe(`create role ${role} login password 'restore-test' nocreatedb`)
  try {
    const url = new URL(Redacted.value(target.config.databaseMigratorUrl))
    url.username = role
    url.password = "restore-test"
    const config = { ...target.config, databaseMigratorUrl: Redacted.make(url.toString()) }

    await expect(
      restoreBackup(config, { path: backupDir, force: true, verify: async () => {} }),
    ).rejects.toThrow("CREATEDB")
    expect(await workspaceName()).toBe("Live data")
  } finally {
    await admin.unsafe(`drop role if exists ${role}`)
    await admin.close()
  }
}, 120_000)
