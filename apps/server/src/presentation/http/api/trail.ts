/** Handlers for the `trail` API group. */
import { listTrail } from "@audit/application/trail-queries"
import { verifyTrail } from "@audit/application/trail-queries"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const trailHandlers: GroupHandlers<"trail", ServerServices> = {
  list: ({ query }) => listTrail(query),
  verify: () => verifyTrail(),
}
