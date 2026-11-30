import { expect, test } from "bun:test"
import { AuditApi } from "@audit/contracts/api"
import { Hono } from "hono"
import { routeTable } from "../src/presentation/http/contract/route-table.ts"

test("every contract route is reached by its own path, static segments before params", async () => {
  const rows = routeTable(AuditApi)
  const app = new Hono()
  for (const row of rows) {
    app.on(row.method, row.path, (c) =>
      c.text(`${row.group.identifier}.${row.endpoint.identifier}`),
    )
  }
  const misrouted: Array<string> = []
  for (const row of rows) {
    const name = `${row.group.identifier}.${row.endpoint.identifier}`
    const path = row.path.replaceAll(/:[A-Za-z]+/g, "probe-value")
    const response = await app.request(path, { method: row.method })
    const reached = await response.text()
    if (reached !== name) misrouted.push(`${row.method} ${path}: expected ${name}, got ${reached}`)
  }
  expect(misrouted).toEqual([])
  expect(rows.length).toBe(234)
})
