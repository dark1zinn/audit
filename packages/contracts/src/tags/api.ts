import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import {
  TagCount,
  TaggedItem,
  TagItemsQuery,
  TagPath,
  TagSuggestQuery,
} from "@audit/domain/tags/schema"
import { CommandErrors } from "../errors.ts"
import { Authentication } from "../http.ts"

/**
 * Tags shared by docs and tasks: the tags pane, the items carrying a tag and tag autocomplete.
 * Every read counts and lists only docs and tasks the caller can see.
 */
export const TagsApi = HttpApiGroup.make("tags")
  .add(
    HttpApiEndpoint.get("tree", "/api/tags", {
      success: Schema.Array(TagCount),
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("items", "/api/tags/items", {
      query: TagItemsQuery,
      success: Schema.Array(TaggedItem),
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("suggest", "/api/tags/suggest", {
      query: TagSuggestQuery,
      success: Schema.Array(TagPath),
      error: CommandErrors,
    }),
  )
  .middleware(Authentication)
