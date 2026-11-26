/**
 * Database failures seen by persistence adapters. Unique violations become the `UniqueViolation`
 * port error; everything else is a defect.
 */
import { UniqueViolation } from "@audit/application/shared/persistence"
import { Effect } from "effect"

/**
 * The node describing a unique-constraint violation (SQLSTATE 23505) inside a database error, or
 * `undefined`. Drizzle wraps the SqlError in an Effect Cause: follows causes, reasons and errors.
 */
const findUniqueViolation = (error: unknown): Record<string, unknown> | undefined => {
  const pending: Array<unknown> = [error]
  const seen = new Set<unknown>()
  while (pending.length > 0) {
    const current = pending.pop()
    if (typeof current !== "object" || current === null || seen.has(current)) continue
    seen.add(current)
    const node = current as Record<string, unknown>
    if (node._tag === "UniqueViolation" || node.code === "23505") return node
    pending.push(node.cause, node.reason, node.error)
    if (Array.isArray(node.reasons)) pending.push(...node.reasons)
  }
  return undefined
}

/** True when a database error is a unique-constraint violation (SQLSTATE 23505). */
export const isUniqueViolation = (error: unknown): boolean =>
  findUniqueViolation(error) !== undefined

/**
 * Maps a failed write to `UniqueViolation` (with the constraint name when the driver reports it)
 * and dies on any other failure: `.pipe(Effect.catch(uniqueViolation))`.
 */
export const uniqueViolation = (error: unknown): Effect.Effect<never, UniqueViolation> => {
  const node = findUniqueViolation(error)
  if (node === undefined) return Effect.die(error)
  const constraint = node.constraint ?? node.constraint_name
  return Effect.fail(
    new UniqueViolation({ constraint: typeof constraint === "string" ? constraint : "" }),
  )
}
