import { expect, test } from "@playwright/test"
import { OWNER_STATE } from "./helpers.ts"
import { requireWebGL2 } from "./support/webgl.ts"

test.use({ storageState: OWNER_STATE, viewport: { width: 1600, height: 1000 } })

const NODES = 5000
const EDGES = 10_000

/**
 * Budgets for 5,000 nodes and 10,000 edges. They hold on CI's software renderer (SwiftShader),
 * so a real GPU has wide headroom: drawn within 10 s of navigation, layout settled within 60 s,
 * panning and zooming at a median frame of at most 100 ms (10 fps) with p95 under 250 ms, and an
 * arrow key moving the focus within 500 ms.
 */
const BUDGET = {
  firstDrawMs: 10_000,
  layoutSettledMs: 60_000,
  frameMedianMs: 100,
  frameP95Ms: 250,
  keyMs: 500,
}

const nodeId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`

/** A synthetic graph: every node a doc, edges from each node to pseudo-random others. */
const syntheticGraph = () => {
  let seed = 7
  const random = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647
  const nodes = Array.from({ length: NODES }, (_, index) => ({
    id: nodeId(index),
    type: "doc",
    title: `Doc ${index}`,
    ref: {
      id: nodeId(index),
      type: "doc",
      title: `Doc ${index}`,
      restricted: false,
      deleted: false,
    },
  }))
  const edges = Array.from({ length: EDGES }, (_, index) => ({
    source: nodeId(index % NODES),
    target: nodeId(Math.floor(random() * NODES)),
    kind: "wikilink",
  })).filter((edge) => edge.source !== edge.target)
  return { nodes, edges, truncated: false }
}

const percentile = (values: ReadonlyArray<number>, p: number) => {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0
}

test("a graph of 5,000 nodes stays interactive", async ({ page }) => {
  test.setTimeout(180_000)
  // The graph API answers with a fixture: the spec measures the client, not the server. The
  // workspace graph without filters asks for a bare `/api/graph` (no query string), so the route
  // matches the path, whatever the query.
  const graph = syntheticGraph()
  await page.route(
    (url) => url.pathname === "/api/graph",
    (route) => route.fulfill({ json: graph }),
  )
  await page.goto("/")
  await requireWebGL2(page)

  const started = Date.now()
  await page.goto("/graph")
  const view = page.getByRole("application", { name: "Workspace graph" })
  await expect(view).toHaveAttribute("data-node-count", String(NODES), { timeout: 30_000 })
  const firstDrawMs = Date.now() - started

  /** Frame durations over `ms` of requestAnimationFrame. */
  const frames = (ms: number) =>
    page.evaluate(
      (duration) =>
        new Promise<number[]>((resolve) => {
          const out: number[] = []
          let last = performance.now()
          const end = last + duration
          const step = (now: number) => {
            out.push(now - last)
            last = now
            if (now < end) requestAnimationFrame(step)
            else resolve(out)
          }
          requestAnimationFrame(step)
        }),
      ms,
    )

  // Pan while the layout is still running in the worker.
  const box = (await view.boundingBox())!
  const panning = frames(2500)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 250, box.y + box.height / 2 + 120, { steps: 40 })
  await page.mouse.up()
  const panFrames = await panning

  await expect(view).toHaveAttribute("data-layout", "done", { timeout: BUDGET.layoutSettledMs })
  const layoutSettledMs = Date.now() - started

  const zooming = frames(2000)
  for (let index = 0; index < 8; index++) {
    await page.mouse.wheel(0, index % 2 === 0 ? -300 : 300)
    await page.waitForTimeout(120)
  }
  const zoomFrames = await zooming

  await view.focus()
  await view.press("Home")
  const keyMs: number[] = []
  for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "ArrowRight"]) {
    const before = (await view.getAttribute("data-focused")) ?? ""
    const pressed = Date.now()
    await view.press(key)
    await expect(view).not.toHaveAttribute("data-focused", before, { timeout: BUDGET.keyMs * 4 })
    keyMs.push(Date.now() - pressed)
  }

  const interaction = [...panFrames, ...zoomFrames]
  const numbers = {
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    firstDrawMs,
    layoutSettledMs,
    panFrameMedianMs: percentile(panFrames, 0.5),
    panFrameP95Ms: percentile(panFrames, 0.95),
    zoomFrameMedianMs: percentile(zoomFrames, 0.5),
    zoomFrameP95Ms: percentile(zoomFrames, 0.95),
    keyMs,
  }
  console.log(`graph performance: ${JSON.stringify(numbers)}`)

  expect(firstDrawMs).toBeLessThan(BUDGET.firstDrawMs)
  expect(layoutSettledMs).toBeLessThan(BUDGET.layoutSettledMs)
  expect(percentile(interaction, 0.5)).toBeLessThan(BUDGET.frameMedianMs)
  expect(percentile(interaction, 0.95)).toBeLessThan(BUDGET.frameP95Ms)
  for (const ms of keyMs) expect(ms).toBeLessThan(BUDGET.keyMs)
})
