/** Handlers for the `entities` API group. */
import { backlinks } from "@audit/application/references"
import { resolveEntities } from "@audit/application/references"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const entitiesHandlers: GroupHandlers<"entities", ServerServices> = {
  resolve: ({ payload }) => resolveEntities(payload.ids),
  backlinks: ({ params }) => backlinks(params.entityId),
}
