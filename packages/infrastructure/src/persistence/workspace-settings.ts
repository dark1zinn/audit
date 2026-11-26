import { workspace } from "@audit/db/schema"
import { type SQL, sql } from "drizzle-orm"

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
