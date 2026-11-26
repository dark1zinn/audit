/** Handlers for the `search` API group. */
import * as searchQueries from "@audit/application/search/queries"
import { recordRecent } from "@audit/application/search/recent"
import { reindexStatus } from "@audit/application/search/reindex"
import { requestReindex } from "@audit/application/search/reindex"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const searchHandlers: GroupHandlers<"search", ServerServices> = {
  search: ({ query }) => searchQueries.search.execute(query),
  quick: ({ query }) => searchQueries.quick.execute(query),
  reindex: () => requestReindex.execute({}),
  reindexStatus: () => reindexStatus,
  recordRecent: ({ payload }) => recordRecent.execute(payload),
}
