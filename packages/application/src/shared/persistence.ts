/**
 * Errors persistence ports may report. Every other storage failure is a defect.
 */
import { Data } from "effect"

/** A write clashed with a unique constraint; `constraint` is its name, or "" when unknown. */
export class UniqueViolation extends Data.TaggedError("UniqueViolation")<{
  readonly constraint: string
}> {}
