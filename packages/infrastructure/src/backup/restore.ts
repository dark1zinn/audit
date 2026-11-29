/**
 * `audit restore <path>`: checks a backup directory (manifest, checksums, migration compatibility),
 * then loads it into a scratch database (and a staging file store next to the configured one),
 * migrates it forward to this build and lets the caller verify it there. Only a verified copy is
 * swapped in, by renaming the databases and directories, so a refused backup never touches the
 * live data. The scratch database needs a login with CREATEDB that owns the target database.
 */
import { migrateDatabase } from "../database.ts"
import type { AppConfigShape } from "@audit/application/shared/config"
import { SQL } from "bun"
import { Effect, Redacted, Schema } from "effect"
import * as Command from "@audit/application/command"
import { record } from "@audit/application/trail"
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import {
  BackupError,
  DATABASE_FILE,
  FILES_FILE,
  bundledMigrationNames,
  decryptFile,
  readIdentities,
  readManifest,
  postgresConnection,
  runTool,
  sha256File,
} from "./backup.ts"
import type { BackupManifest } from "./backup.ts"

export interface RestoreOptions {
  readonly path: string
  /** Replace the contents of a non-empty database and file store. */
  readonly force: boolean
  /** age identity file, required for encrypted backups. */
  readonly ageIdentityFile?: string | undefined
  /**
   * Checks the restored copy before it replaces the live data, given a configuration that points
   * at the scratch database. Throwing refuses the backup; the live data is left as it was.
   */
  readonly verify: (scratch: AppConfigShape, restored: RestoreResult) => Promise<void>
}

/** Trail entry for a finished restore, written into the verified copy before it is swapped in. */
export const backupRestored = Command.make("backup.restored", {
  input: Schema.Struct({ name: Schema.String, migrations: Schema.Number }),
  output: Schema.Void,
  authorize: () => Effect.void,
  run: (input) => record({ action: "backup.restored", details: input }),
})

export interface RestoreResult {
  readonly dir: string
  readonly manifest: BackupManifest
  readonly migrationsApplied: number
}

/** Backup directory from either the directory itself or a path to its `manifest.json`. */
const backupDir = (path: string): string =>
  basename(path) === "manifest.json" ? dirname(path) : path

const checkChecksums = async (dir: string, manifest: BackupManifest): Promise<void> => {
  const stored =
    manifest.files.driver === "local" ? [manifest.database, manifest.files] : [manifest.database]
  for (const file of stored) {
    const actual = await sha256File(join(dir, file.file))
    if (actual !== file.sha256) {
      throw new BackupError({
        message: `checksum mismatch for ${file.file}: the backup is corrupt or was modified`,
        integrity: true,
      })
    }
  }
}

/** The backup must be a prefix of this build's migrations: older is migrated forward, newer refused. */
const checkMigrations = (manifest: BackupManifest): number => {
  const bundled = bundledMigrationNames()
  const compatible =
    manifest.migrations.length <= bundled.length &&
    manifest.migrations.every((name, index) => bundled[index] === name)
  if (!compatible) {
    throw new BackupError({
      message: `backup has ${manifest.migrations.length} migrations this build does not match (this build ships ${bundled.length}); restore it with the audit version that wrote it, or a newer one`,
      integrity: true,
    })
  }
  return manifest.migrations.length
}

const TABLE_COUNT = `
  select count(*)::int as count from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm', 'f')
    and n.nspname not in ('pg_catalog', 'information_schema')
    and n.nspname not like 'pg\\_toast%' and n.nspname not like 'pg\\_temp%'`

const ensureRoles = (sql: SQL) =>
  sql.unsafe(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'audit_app') then
        create role audit_app nologin;
      end if;
      if not exists (select 1 from pg_roles where rolname = 'audit_retention') then
        create role audit_retention nologin;
      end if;
    end $$`)

/** The connection URL with its database name replaced. */
const onDatabase = (url: string, database: string): string => {
  const parsed = new URL(url)
  parsed.pathname = `/${encodeURIComponent(database)}`
  return parsed.toString()
}

const databaseOf = (url: string): string => {
  const name = decodeURIComponent(new URL(url).pathname.slice(1))
  if (name === "") {
    throw new BackupError({ message: "DATABASE_MIGRATOR_URL names no database to restore into" })
  }
  return name
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`

/** Runs one statement on a short-lived connection to `database`. */
const runOn = async (url: string, database: string, statement: string): Promise<void> => {
  const sql = new SQL(onDatabase(url, database), { max: 1 })
  try {
    await sql.unsafe(statement)
  } finally {
    await sql.close()
  }
}

const OBJECT_IN_USE = "55006"

const inUse = (error: unknown) =>
  typeof error === "object" && error !== null && "errno" in error && error.errno === OBJECT_IN_USE

/** Swaps the scratch database in under the target's name, keeping the old one as `previous`. */
const swapDatabases = async (url: string, target: string, scratch: string, previous: string) => {
  try {
    await runOn(
      url,
      scratch,
      `alter database ${quoteIdent(target)} rename to ${quoteIdent(previous)}`,
    )
  } catch (error) {
    if (!inUse(error)) throw error
    throw new BackupError({
      message: `the database ${target} is in use; stop the server (and anything else connected to it), then run the restore again`,
    })
  }
  try {
    await runOn(
      url,
      previous,
      `alter database ${quoteIdent(scratch)} rename to ${quoteIdent(target)}`,
    )
  } catch (error) {
    await runOn(
      url,
      scratch,
      `alter database ${quoteIdent(previous)} rename to ${quoteIdent(target)}`,
    )
    throw error
  }
}

/** Refuses up front when this login cannot create the scratch database or rename the target. */
const checkPrivileges = async (sql: SQL, target: string): Promise<void> => {
  const [row] = await sql<{ createDb: boolean; owns: boolean }[]>`
    select r.rolcreatedb or r.rolsuper as "createDb", r.rolsuper or d.datdba = r.oid as owns
    from pg_roles r, pg_database d
    where r.rolname = current_user and d.datname = current_database()`
  if (row?.createDb !== true) {
    throw new BackupError({
      message:
        "restore needs a database login with CREATEDB: it restores into a scratch database, verifies the audit trail there, then swaps it in. Grant it with `ALTER ROLE <login> CREATEDB` or set DATABASE_MIGRATOR_URL to a login that has it",
    })
  }
  if (!row.owns) {
    throw new BackupError({
      message: `restore swaps databases by renaming them, so the DATABASE_MIGRATOR_URL login must own the database ${target}`,
    })
  }
}

export const restoreBackup = async (
  config: AppConfigShape,
  options: RestoreOptions,
): Promise<RestoreResult> => {
  const dir = backupDir(options.path)
  const manifest = await readManifest(dir)
  await checkChecksums(dir, manifest)
  const migrationsApplied = checkMigrations(manifest)
  const identities = manifest.encryption
    ? await readIdentities(requireIdentityFile(options.ageIdentityFile))
    : []

  const migratorUrl = Redacted.value(config.databaseMigratorUrl)
  const target = databaseOf(migratorUrl)
  const root = config.storage.driver === "local" ? config.storage.root : null
  const sql = new SQL(migratorUrl)
  try {
    await checkPrivileges(sql, target)
    const [row] = await sql.unsafe<{ count: number }[]>(TABLE_COUNT)
    const count = row?.count ?? 0
    const fileEntries = root === null ? [] : await readdir(root).catch(() => [])
    if ((count > 0 || fileEntries.length > 0) && !options.force) {
      throw new BackupError({
        message:
          "the target database or file store is not empty; restore into a fresh database, or pass --force to replace its contents",
      })
    }
    await ensureRoles(sql)
  } finally {
    await sql.close()
  }

  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 8)
  const stem = target.slice(0, 40)
  const scratch = `${stem}_restore_${suffix}`
  const previous = `${stem}_previous_${suffix}`
  const staging = root === null ? null : `${root}.restore-${suffix}`
  const scratchUrl = onDatabase(migratorUrl, scratch)
  const scratchConfig: AppConfigShape = {
    ...config,
    databaseUrl: Redacted.make(onDatabase(Redacted.value(config.databaseUrl), scratch)),
    databaseMigratorUrl: Redacted.make(scratchUrl),
    ...(staging === null || config.storage.driver !== "local"
      ? {}
      : { storage: { ...config.storage, root: staging } }),
  }

  await runOn(migratorUrl, target, `create database ${quoteIdent(scratch)}`)
  let swapped = false
  const work = await mkdtemp(join(tmpdir(), "audit-restore-"))
  try {
    const dumpPath = await stage(dir, manifest.database.file, work, DATABASE_FILE, identities)
    const { dbname, env } = postgresConnection(scratchUrl)
    await runTool(["pg_restore", "--no-owner", "--exit-on-error", "--dbname", dbname], {
      stdin: dumpPath,
      env,
    })
    if (staging !== null && manifest.files.driver === "local") {
      const tarPath = await stage(dir, manifest.files.file, work, FILES_FILE, identities)
      await mkdir(staging, { recursive: true })
      await runTool(["tar", "-C", staging, "-xf", tarPath])
    }
    await Effect.runPromise(migrateDatabase(Redacted.make(scratchUrl)))
    await options.verify(scratchConfig, { dir, manifest, migrationsApplied })

    await swapDatabases(migratorUrl, target, scratch, previous)
    swapped = true
    if (root !== null && staging !== null) {
      const replaced = `${root}.previous-${suffix}`
      const hadRoot = await rename(root, replaced).then(
        () => true,
        () => false,
      )
      await mkdir(staging, { recursive: true })
      await rename(staging, root)
      if (hadRoot) await rm(replaced, { recursive: true, force: true })
    }
    await runOn(migratorUrl, target, `drop database ${quoteIdent(previous)} with (force)`)
  } finally {
    await rm(work, { recursive: true, force: true })
    if (!swapped) {
      await runOn(
        migratorUrl,
        target,
        `drop database if exists ${quoteIdent(scratch)} with (force)`,
      )
      if (staging !== null) await rm(staging, { recursive: true, force: true })
    }
  }
  return { dir, manifest, migrationsApplied }
}

/** Returns the path to a plaintext copy of a stored file, decrypting into `work` when needed. */
const stage = async (
  dir: string,
  stored: string,
  work: string,
  plainName: string,
  identities: ReadonlyArray<string>,
): Promise<string> => {
  const source = join(dir, stored)
  if (identities.length === 0) return source
  const dest = join(work, plainName)
  await decryptFile(source, dest, identities)
  return dest
}

const requireIdentityFile = (path: string | undefined): string => {
  if (path === undefined) {
    throw new BackupError({
      message: "this backup is encrypted; pass --age-identity <file> with the age secret key",
    })
  }
  return path
}
