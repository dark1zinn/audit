/** Handlers for the `tags` API group. */
import { suggestTags, taggedItems, tagTree } from "@audit/application/tags/tags"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const tagsHandlers: GroupHandlers<"tags", ServerServices> = {
  tree: () => tagTree,
  items: ({ query }) => taggedItems(query),
  suggest: ({ query }) => suggestTags(query),
}
