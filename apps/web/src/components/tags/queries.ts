import { queryOptions } from "@tanstack/react-query"
import { callApi } from "../../lib/api.ts"

/** Keys for tag data; any doc or task change may change them, so they are short-lived. */
export const tagKeys = {
  tree: ["tags", "tree"] as const,
  items: (path: string) => ["tags", "items", path] as const,
  suggest: (q: string) => ["tags", "suggest", q] as const,
}

/** Every tag the caller can see used, with doc and task counts (nested tags included). */
export const tagTreeQuery = queryOptions({
  queryKey: tagKeys.tree,
  queryFn: () => callApi((api) => api.tags.tree()),
  staleTime: 10_000,
})

/** The visible docs and tasks carrying `path` or a tag nested under it. */
export const tagItemsQuery = (path: string) =>
  queryOptions({
    queryKey: tagKeys.items(path),
    queryFn: () => callApi((api) => api.tags.items({ query: { path } })),
    staleTime: 10_000,
  })

/** Tags for autocomplete matching what was typed after `#`. */
export const tagSuggestQuery = (q: string) =>
  queryOptions({
    queryKey: tagKeys.suggest(q),
    queryFn: () => callApi((api) => api.tags.suggest({ query: { q } })),
    staleTime: 10_000,
  })
