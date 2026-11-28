/**
 * Database failures seen by persistence adapters. Unique violations become the `UniqueViolation`
 * port error; everything else is a defect.
 */
import { UniqueViolation } from "@audit/application/shared/persistence"
import { Effect } from "effect"

/**
 * The first node inside a database error that `found` accepts, or `undefined`. Drizzle wraps the
 * SqlError in an Effect Cause, and adapters turn it into a defect: follows causes, reasons, errors
 * and defects.
 */
const findNode = (
  error: unknown,
  found: (node: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined => {
  const pending: Array<unknown> = [error]
  const seen = new Set<unknown>()
  while (pending.length > 0) {
    const current = pending.pop()
    if (typeof current !== "object" || current === null || seen.has(current)) continue
    seen.add(current)
    const node = current as Record<string, unknown>
    if (found(node)) return node
    pending.push(node.cause, node.reason, node.error, node.defect)
    if (Array.isArray(node.reasons)) pending.push(...node.reasons)
  }
  return undefined
}

/** Whether a database error (or a Cause holding one) reports one of `states` as its SQLSTATE. */
export const hasSqlState = (error: unknown, states: ReadonlyArray<string>): boolean =>
  findNode(error, (node) => typeof node.code === "string" && states.includes(node.code)) !==
  undefined

/**
 * Maps a failed write to `UniqueViolation` (with the constraint name when the driver reports it)
 * and dies on any other failure: `.pipe(Effect.catch(uniqueViolation))`.
 */
export const uniqueViolation = (error: unknown): Effect.Effect<never, UniqueViolation> => {
  const node = findNode(
    error,
    (candidate) => candidate._tag === "UniqueViolation" || candidate.code === "23505",
  )
  if (node === undefined) return Effect.die(error)
  const constraint = node.constraint ?? node.constraint_name
  return Effect.fail(
    new UniqueViolation({ constraint: typeof constraint === "string" ? constraint : "" }),
  )
}
