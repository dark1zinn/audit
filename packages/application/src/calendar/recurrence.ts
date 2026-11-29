/**
 * Pure recurrence helpers. A series stores its RRULE without DTSTART; DTSTART is the series
 * `startsAt` read in the event's IANA timezone, so wall-clock times survive DST changes.
 */
import { RRuleTemporal } from "rrule-temporal"

export interface SeriesTiming {
  readonly startsAt: Date
  readonly endsAt: Date
  readonly timezone: string
  readonly rrule: string | null
  readonly exdates: ReadonlyArray<Date>
}

const zoned = (date: Date, timezone: string) =>
  Temporal.Instant.fromEpochMilliseconds(date.getTime()).toZonedDateTimeISO(timezone)

/** Returns the rule with `UNTIL` set to `until` and any `COUNT` dropped. */
export const withUntil = (rrule: string, until: Date): string =>
  [
    ...rrule.split(";").filter((part) => !part.startsWith("UNTIL=") && !part.startsWith("COUNT=")),
    `UNTIL=${until
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}/, "")}`,
  ].join(";")

export const withCount = (rrule: string, count: number): string =>
  [
    ...rrule.split(";").filter((part) => !part.startsWith("UNTIL=") && !part.startsWith("COUNT=")),
    `COUNT=${count}`,
  ].join(";")

/** Throws `RangeError` for an invalid rule; callers validate at the boundary. */
export const parseRule = (rrule: string, timing: SeriesTiming) =>
  new RRuleTemporal({
    rruleString: rrule,
    dtstart: zoned(timing.startsAt, timing.timezone),
    temporal: Temporal,
  })

/** Occurrence starts (as epoch ms) of a series whose occurrence overlaps [from, to). */
export const occurrenceStarts = (
  timing: SeriesTiming,
  from: Date,
  to: Date,
): ReadonlyArray<Date> => {
  const duration = timing.endsAt.getTime() - timing.startsAt.getTime()
  const excluded = new Set(timing.exdates.map((d) => d.getTime()))
  if (timing.rrule === null) {
    return timing.startsAt.getTime() < to.getTime() &&
      timing.endsAt.getTime() > from.getTime() &&
      !excluded.has(timing.startsAt.getTime())
      ? [timing.startsAt]
      : []
  }
  const rule = parseRule(timing.rrule, timing)
  const after = zoned(new Date(from.getTime() - duration - 1), timing.timezone)
  const before = zoned(to, timing.timezone)
  return rule
    .between(after, before, false)
    .map((zdt) => new Date(zdt.epochMilliseconds))
    .filter((start) => !excluded.has(start.getTime()))
}

/** Whether `at` is the start of one of the series' occurrences (excluded starts are not). */
export const isOccurrence = (timing: SeriesTiming, at: Date): boolean =>
  occurrenceStarts({ ...timing, endsAt: timing.startsAt }, at, new Date(at.getTime() + 1)).some(
    (start) => start.getTime() === at.getTime(),
  )

/** Number of occurrences starting strictly before `before`. */
export const countBefore = (timing: SeriesTiming, before: Date): number => {
  if (timing.rrule === null) return timing.startsAt.getTime() < before.getTime() ? 1 : 0
  const rule = parseRule(timing.rrule, timing)
  const start = zoned(new Date(timing.startsAt.getTime() - 1), timing.timezone)
  return rule
    .between(start, zoned(before, timing.timezone), false)
    .filter((zdt) => zdt.epochMilliseconds < before.getTime()).length
}

/** The first occurrence start strictly after `after`, or null when the series has ended. */
export const nextOccurrence = (timing: SeriesTiming, after: Date): Date | null => {
  const excluded = new Set(timing.exdates.map((d) => d.getTime()))
  if (timing.rrule === null)
    return timing.startsAt.getTime() > after.getTime() && !excluded.has(timing.startsAt.getTime())
      ? timing.startsAt
      : null
  // `next` steps from `after` itself, so its cost does not grow with the rule's frequency.
  const rule = parseRule(timing.rrule, timing)
  let cursor = zoned(after, timing.timezone)
  for (let skipped = 0; skipped <= excluded.size; skipped++) {
    const next = rule.next(cursor, false)
    if (next === null) return null
    const start = new Date(next.epochMilliseconds)
    if (!excluded.has(start.getTime())) return start
    cursor = next
  }
  return null
}

/** Validates an RRULE string (frequency required, parseable) with a dummy timing. */
export const isValidRule = (rrule: string): boolean => {
  if (!rrule.startsWith("FREQ=")) return false
  try {
    parseRule(rrule, {
      startsAt: new Date(0),
      endsAt: new Date(0),
      timezone: "UTC",
      rrule: null,
      exdates: [],
    })
    return true
  } catch {
    return false
  }
}

/**
 * Whether a rule ends or repeats at most hourly. A secondly or minutely rule with neither COUNT
 * nor UNTIL has tens of thousands of occurrences in any month a calendar shows.
 */
export const isBoundedRule = (rrule: string): boolean =>
  !/(^|;)FREQ=(SECONDLY|MINUTELY)(;|$)/.test(rrule) || /(^|;)(COUNT|UNTIL)=/.test(rrule)
