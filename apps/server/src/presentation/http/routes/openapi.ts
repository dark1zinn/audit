import { AuditApi } from "@audit/contracts/api"
import { OpenApi } from "effect/http-api"
import type { Hono } from "hono"
import type { AppEnv } from "../env.ts"

/** The OpenAPI document for `AuditApi`, built once. */
export const openApiRoute = (app: Hono<AppEnv>): void => {
  const body = JSON.stringify(OpenApi.fromApi(AuditApi))
  app.get(
    "/api/openapi.json",
    () => new Response(body, { headers: { "content-type": "application/json" } }),
  )
}
