import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { CommandErrors } from "../errors.ts"
import { Authentication } from "../http.ts"
import {
  QuickQuery,
  RecordRecentInput,
  ReindexStatus,
  ReindexResult,
  SearchHit,
  SearchQuery,
  SearchResults,
} from "@audit/domain/search/schema"

/** Full-text search with filters, quick find for the palette, and recent items. */
export const SearchApi = HttpApiGroup.make("search")
  .add(
    HttpApiEndpoint.get("search", "/api/search", {
      query: SearchQuery,
      success: SearchResults,
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("quick", "/api/search/quick", {
      query: QuickQuery,
      success: Schema.Array(SearchHit),
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("reindex", "/api/search/reindex", {
      success: ReindexResult,
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("reindexStatus", "/api/search/reindex", {
      success: ReindexStatus,
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("recordRecent", "/api/search/recent", {
      payload: RecordRecentInput,
      success: Schema.Void,
      error: CommandErrors,
    }),
  )
  .middleware(Authentication)
