import { expect, test } from "@playwright/test"
import { OWNER_STATE } from "./helpers.ts"
import { requireWebGL2 } from "./support/webgl.ts"

test.use({ storageState: OWNER_STATE, viewport: { width: 1600, height: 1000 } })

const NODES = 5000
const EDGES = 10_000

/**
 * Budgets for 5,000 nodes and 10,000 edges, on CI's software renderer (SwiftShader on a 2-vCPU
 * runner), so a real GPU has wide headroom: drawn within 10 s of navigation, layout settled
 * within 60 s, a median frame of at most 50 ms while panning and zooming (CI measures 16.7 ms),
 * an arrow key moving the focus within 200 ms (CI: 16–98 ms), and a p95 of 250 ms over every
 * frame except the ones below.
 *
 * While the camera moves, a large graph draws only its nodes; the first frame after a gesture
 * draws all 10,000 edges and the labels again. On SwiftShader that one frame is CPU rasterising
 * and takes about a second (CI after bfebd33: zoom p95 1,083 ms, which is these frames), where
 * a GPU takes milliseconds. Those frames are identified from the trace (a render Sigma did not
 * consider moving, right after one it did, with no layout batch or refresh in it), reported on
 * their own and held to `redrawAfterGestureMs`, set from that measurement with headroom.
 */
const BUDGET = {
  firstDrawMs: 10_000,
  layoutSettledMs: 60_000,
  frameMedianMs: 50,
  frameP95Ms: 250,
  redrawAfterGestureMs: 1500,
  keyMs: 200,
}

/** Frames longer than this are listed with what ran in them. */
const LONG_FRAME_MS = 50

interface Frame {
  readonly start: number
  readonly ms: number
}

interface TraceEntry {
  readonly name: string
  readonly start: number
  readonly ms: number
  readonly moving?: boolean
  readonly events?: ReadonlyArray<string>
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
  // Turns on the canvas's test-only trace (graph-trace.ts) before the graph mounts.
  await page.addInitScript(() => {
    Object.assign(window, { __auditGraphTrace: true })
  })

  const started = Date.now()
  await page.goto("/graph")
  const view = page.getByRole("application", { name: "Workspace graph" })
  await expect(view).toHaveAttribute("data-node-count", String(NODES), { timeout: 30_000 })
  const firstDrawMs = Date.now() - started

  /** The frames (start and length, page clock) of `ms` of requestAnimationFrame. */
  const frames = (ms: number) =>
    page.evaluate((duration) => {
      const { promise, resolve } = Promise.withResolvers<Frame[]>()
      const out: Frame[] = []
      let last = performance.now()
      const end = last + duration
      const step = (now: number) => {
        out.push({ start: last, ms: now - last })
        last = now
        if (now < end) requestAnimationFrame(step)
        else resolve(out)
      }
      requestAnimationFrame(step)
      return promise
    }, ms)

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

  const trace = await page.evaluate(() =>
    performance.getEntriesByType("measure").flatMap((entry): TraceEntry[] => {
      if (!entry.name.startsWith("graph:")) return []
      // `graph:render` details are GraphRenderDetail (graph-trace.ts).
      const detail: unknown = "detail" in entry ? entry.detail : null
      const moving =
        typeof detail === "object" && detail !== null && "moving" in detail
          ? detail.moving === true
          : undefined
      const events =
        typeof detail === "object" && detail !== null && "events" in detail
          ? (detail.events as string[])
          : undefined
      return [
        {
          name: entry.name,
          start: entry.startTime,
          ms: entry.duration,
          ...(moving === undefined ? {} : { moving }),
          ...(events === undefined ? {} : { events }),
        },
      ]
    }),
  )
  const renders = trace.filter((entry) => entry.name === "graph:render")

  /** A frame's trace entries, and why it was long. */
  const explain = (frame: Frame) => {
    const end = frame.start + frame.ms
    const inside = trace.filter((entry) => entry.start >= frame.start - 1 && entry.start < end)
    const render = inside.find((entry) => entry.name === "graph:render")
    const previous = render === undefined ? undefined : renders[renders.indexOf(render) - 1]
    const busy = inside.some(
      (entry) =>
        entry.name === "graph:layout-apply" ||
        (entry.events ?? []).some((event) => event === "layout-apply" || event === "hover"),
    )
    const kind =
      render === undefined
        ? "no render (main thread busy elsewhere)"
        : render.moving === false && previous?.moving === true && !busy
          ? "redraw after gesture"
          : inside.some((entry) => entry.name === "graph:layout-apply")
            ? "layout batch applied"
            : render.moving === true
              ? "render while moving"
              : "render while still"
    return {
      kind,
      frameMs: Math.round(frame.ms),
      entries: inside.map((entry) => ({
        name: entry.name,
        ms: Math.round(entry.ms),
        ...(entry.moving === undefined ? {} : { moving: entry.moving }),
        ...(entry.events === undefined || entry.events.length === 0
          ? {}
          : { events: entry.events }),
      })),
    }
  }
  const longFrames = (list: ReadonlyArray<Frame>) =>
    list.filter((frame) => frame.ms > LONG_FRAME_MS).map(explain)
  const panLong = longFrames(panFrames)
  const zoomLong = longFrames(zoomFrames)

  const interaction = [...panFrames, ...zoomFrames]
  const redraws = [...panLong, ...zoomLong].filter((frame) => frame.kind === "redraw after gesture")
  const redrawFrames = new Set(
    interaction.filter(
      (frame) => frame.ms > LONG_FRAME_MS && explain(frame).kind === "redraw after gesture",
    ),
  )
  const otherFrames = interaction.filter((frame) => !redrawFrames.has(frame))
  const ms = (list: ReadonlyArray<Frame>) => list.map((frame) => frame.ms)
  const numbers = {
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    firstDrawMs,
    layoutSettledMs,
    panFrameMedianMs: percentile(ms(panFrames), 0.5),
    panFrameP95Ms: percentile(ms(panFrames), 0.95),
    zoomFrameMedianMs: percentile(ms(zoomFrames), 0.5),
    zoomFrameP95Ms: percentile(ms(zoomFrames), 0.95),
    p95WithoutRedrawsMs: percentile(ms(otherFrames), 0.95),
    redrawsAfterGestureMs: redraws.map((frame) => frame.frameMs),
    keyMs,
  }
  console.log(`graph performance: ${JSON.stringify(numbers)}`)
  console.log(`graph long frames while panning: ${JSON.stringify(panLong)}`)
  console.log(`graph long frames while zooming: ${JSON.stringify(zoomLong)}`)

  expect(firstDrawMs).toBeLessThan(BUDGET.firstDrawMs)
  expect(layoutSettledMs).toBeLessThan(BUDGET.layoutSettledMs)
  expect(percentile(ms(interaction), 0.5)).toBeLessThan(BUDGET.frameMedianMs)
  expect(percentile(ms(otherFrames), 0.95)).toBeLessThan(BUDGET.frameP95Ms)
  for (const frame of redraws) expect(frame.frameMs).toBeLessThan(BUDGET.redrawAfterGestureMs)
  for (const key of keyMs) expect(key).toBeLessThan(BUDGET.keyMs)
})
