/** The global graph's URL state, parsed in the route definition (kept light: it is in the app shell). */

export interface GraphSearch {
  readonly types?: string | undefined
  readonly tag?: string | undefined
  readonly folder?: string | undefined
  readonly from?: string | undefined
  readonly to?: string | undefined
}

export const searchText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined

/** A `YYYY-MM-DD` day, or `undefined`. */
export const searchDay = (value: unknown): string | undefined => {
  const parsed = searchText(value)
  return parsed !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(parsed) ? parsed : undefined
}

export const parseGraphSearch = (raw: Record<string, unknown>): GraphSearch => ({
  types: searchText(raw["types"]),
  tag: searchText(raw["tag"]),
  folder: searchText(raw["folder"]),
  from: searchDay(raw["from"]),
  to: searchDay(raw["to"]),
})
