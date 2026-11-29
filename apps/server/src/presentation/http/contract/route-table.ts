/**
 * The HttpApi contract flattened into Hono routes, read once with `HttpApi.reflect`.
 */
import { Authentication } from "@audit/contracts/http"
import type { Schema } from "effect"
import { HttpApi, type HttpApiEndpoint, type HttpApiGroup } from "effect/http-api"

export interface RouteRow {
  readonly method: HttpApiEndpoint.Top["method"]
  readonly path: string
  readonly group: HttpApiGroup.Top
  readonly endpoint: HttpApiEndpoint.Top
  /** Whether the endpoint carries the `Authentication` middleware. */
  readonly needsAuth: boolean
  readonly success: { readonly status: number; readonly schema: Schema.Top }
  /** Every declared error schema with the status it answers. */
  readonly errors: ReadonlyArray<{ readonly status: number; readonly schema: Schema.Top }>
}

const isParam = (segment: string): boolean => segment.startsWith(":")

/**
 * Hono runs the first registered route that matches, whereas the Effect router preferred static
 * segments. Comparing segment by segment, a static one sorts before a `:param`, so
 * `/api/chat/channels/browse` wins over `/api/chat/channels/:channelId`. Paths of different lengths
 * never match the same URL, so their order does not matter beyond being consistent.
 */
const compareSpecificity = (a: string, b: string): number => {
  const left = a.split("/")
  const right = b.split("/")
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const l = left[index]
    const r = right[index]
    const rank = (segment: string | undefined) =>
      segment === undefined ? -1 : isParam(segment) ? 1 : 0
    const difference = rank(l) - rank(r)
    if (difference !== 0) return difference
  }
  return 0
}

export const routeTable = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
): ReadonlyArray<RouteRow> => {
  const rows: Array<RouteRow> = []
  HttpApi.reflect(api, {
    onGroup: () => {},
    onEndpoint: ({ group, endpoint, middleware, successes, errors }) => {
      const successEntries = [...successes].flatMap(([status, schemas]) =>
        schemas.map((schema) => ({ status, schema })),
      )
      const success = successEntries[0]
      if (successEntries.length !== 1 || success === undefined) {
        throw new Error(`${group.identifier}.${endpoint.identifier}: expected one success schema`)
      }
      rows.push({
        method: endpoint.method,
        path: endpoint.path,
        group,
        endpoint,
        needsAuth: [...middleware].some((service) => service.key === Authentication.key),
        success,
        errors: [...errors].flatMap(([status, schemas]) =>
          schemas.map((schema) => ({ status, schema })),
        ),
      })
    },
  })
  return rows.toSorted((a, b) => compareSpecificity(a.path, b.path))
}
