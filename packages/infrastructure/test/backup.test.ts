import { createBackup, readManifest } from "@audit/infrastructure/backup/backup"
import { chainTrail } from "@audit/application/trail-chain"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { runAs, setupWorkspace, system } from "@audit/testkit/fixtures"
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Redacted } from "effect"
import { afterAll, beforeAll, expect, test } from "bun:test"

let database: TestDatabase
let preKey: TestDatabase
let out: string

beforeAll(async () => {
  database = await makeTestDatabase()
  await setupWorkspace(database)
  // A schema from before the trail key, as an operator's database is before `audit migrate`.
  preKey = await makeTestDatabase()
  await preKey.superuser`drop table trail_key`
  out = await mkdtemp(join(tmpdir(), "audit-backup-test-"))
}, 120_000)

afterAll(async () => {
  await rm(out, { recursive: true, force: true })
  await database.drop()
  await preKey.drop()
})

test("the manifest records the trail head the dump contains", async () => {
  // The CLI chains committed entries before dumping; do the same here.
  await runAs(database, system)(chainTrail)
  const [head] = await database.superuser<{ chainPos: number; hash: string }[]>`
    select chain_pos::int as "chainPos", hash from trail_events
    where chain_pos is not null order by chain_pos desc limit 1`
  const result = await createBackup({
    config: database.config,
    out,
    recipients: [],
    version: "test",
  })

  expect(result.manifest.trail).toEqual({ chainPos: head?.chainPos ?? -1, hash: head?.hash ?? "" })
  expect((await readManifest(result.dir)).trail).toEqual(result.manifest.trail ?? null)
})

test("a schema without the trail key records no trail head, so restore skips the check", async () => {
  const result = await createBackup({ config: preKey.config, out, recipients: [], version: "test" })

  expect(result.manifest.trail).toBeUndefined()
  expect("trail" in (await readManifest(result.dir))).toBe(false)
})

test("a backup is readable only by the user that wrote it", async () => {
  const result = await createBackup({
    config: database.config,
    out: join(out, "fresh"),
    recipients: [],
    version: "test",
  })

  expect((await stat(join(out, "fresh"))).mode & 0o777).toBe(0o700)
  expect((await stat(result.dir)).mode & 0o777).toBe(0o700)
  const files = await readdir(result.dir)
  expect(files.toSorted()).toEqual(["database.dump", "files.tar", "manifest.json"])
  for (const file of files) {
    expect({ file, mode: (await stat(join(result.dir, file))).mode & 0o777 }).toEqual({
      file,
      mode: 0o600,
    })
  }
})

test("pg_dump gets the database password from the environment, not its arguments", async () => {
  const bin = await mkdtemp(join(tmpdir(), "audit-backup-bin-"))
  const realPgDump = Bun.which("pg_dump")
  if (realPgDump === null) throw new Error("pg_dump is not on PATH")
  await writeFile(
    join(bin, "pg_dump"),
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${bin}/argv"\nprintf '%s' "$PGPASSWORD" > "${bin}/password"\nexec "${realPgDump}" "$@"\n`,
    { mode: 0o755 },
  )
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path ?? ""}`
  try {
    await createBackup({ config: database.config, out, recipients: [], version: "test" })
  } finally {
    process.env.PATH = path
  }
  const url = new URL(Redacted.value(database.config.databaseMigratorUrl))
  expect(url.password).not.toBe("")
  const argv = await readFile(join(bin, "argv"), "utf8")
  expect(argv).toContain(`${url.username}@${url.host}`)
  expect(argv).not.toContain(`:${url.password}@`)
  expect(await readFile(join(bin, "password"), "utf8")).toBe(url.password)
  await rm(bin, { recursive: true, force: true })
})
