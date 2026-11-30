/**
 * Route search for doc pages: the template hint, `new` to request the new-doc dialog, `split` for
 * the doc shown beside the main one, `heading` to scroll to once the doc loads (the quick
 * switcher's heading matches), and `anchor`, the heading or block id a wikilink points at. Kept out of `docs-page.tsx` so route modules do not load the editor
 * with it.
 */
export const docSearch = (
  search: Record<string, unknown>,
): {
  readonly template?: string | undefined
  readonly new?: string | undefined
  readonly split?: string | undefined
  readonly heading?: string | undefined
  readonly anchor?: string | undefined
} => ({
  ...(typeof search["template"] === "string" ? { template: search["template"] } : {}),
  ...(typeof search["new"] === "string" ? { new: search["new"] } : {}),
  ...(typeof search["split"] === "string" ? { split: search["split"] } : {}),
  ...(typeof search["heading"] === "string" ? { heading: search["heading"] } : {}),
  ...(typeof search["anchor"] === "string" ? { anchor: search["anchor"] } : {}),
})
