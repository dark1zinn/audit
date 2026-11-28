import { workspace } from "@audit/db/schema"
import { defaultWorkspaceSettings, WorkspaceSettings } from "@audit/domain/identity/schema"
import { type SQL, sql } from "drizzle-orm"
import { Schema } from "effect"

/**
 * The declared settings of the stored `workspace.settings` JSON, field by field: a key that is
 * missing or no longer valid (written before a constraint existed, renamed since) reads as its
 * default instead of failing every check that consults the settings. Internal entries (`vapid`)
 * are dropped: they are read only through the ports that own them.
 */
export const publicSettings = (stored: unknown): WorkspaceSettings => {
  const raw = (typeof stored === "object" && stored !== null ? stored : {}) as Record<
    string,
    unknown
  >
  const fields: Record<string, Schema.Top> = WorkspaceSettings.fields
  return Object.fromEntries(
    Object.entries(defaultWorkspaceSettings).map(([key, fallback]) => {
      const value = raw[key]
      const field = fields[key]
      const valid = value !== undefined && field !== undefined && Schema.is(field)(value)
      return [key, valid ? value : fallback]
    }),
  ) as WorkspaceSettings
}

/**
 * The new `workspace.settings` value: the stored JSON with `changes` merged in key by key, in the
 * statement itself. A concurrent write of another key is therefore kept, because Postgres
 * re-evaluates the merge on the latest row once the row lock is free. The internal `vapid` key is
 * never written from here: VAPID generation and secret rotation own it.
 */
export const mergedSettings = (changes: Readonly<Record<string, unknown>>): SQL => {
  const patch = Object.fromEntries(Object.entries(changes).filter(([key]) => key !== "vapid"))
  return sql`${workspace.settings} || ${JSON.stringify(patch)}::jsonb`
}
