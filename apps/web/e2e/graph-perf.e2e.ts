import { expect, test } from "@playwright/test"
import { OWNER_STATE } from "./helpers.ts"
import { requireWebGL2 } from "./support/webgl.ts"

test.use({ storageState: OWNER_STATE, viewport: { width: 1600, height: 1000 } })

const NODES = 5000
const EDGES = 10_000

/**
 * Budgets for 5,000 nodes and 10,000 edges, on CI's software renderer (SwiftShader on a 2-vCPU
 * runner). They hold what our code controls:
 *
 * - drawn within 10 s of navigation, layout settled within 60 s;
 * - wall-clock median frame under 50 ms while panning and while zooming (CI: 16.7 ms);
 * - arrow keys: the JavaScript each key costs (its handler and focus commit, then the Sigma
 *   renders it caused) under 50 ms, and the wall-clock median under 100 ms (CI: 25–31 ms);
 * - the JavaScript in each frame (the traced `graph:render`, `graph:layout-apply` and other
 *   `graph:*` entries) at p95 under 50 ms and at most 250 ms.
 *
 * Wall-clock tails are reported, not failed. The trace on CI (after c33aa88) showed them outside
 * our code: zoom frames of 550–600 ms in which `graph:render` ran 1 ms of JavaScript with the camera
 * moving, and one 2,233 ms pan frame with no traced work at all. That is SwiftShader rasterising
 * on the CPU (and the GPU process, shader compilation or GC around it), which a real GPU does in
 * milliseconds. Long frames whose traced JavaScript is under `TRIVIAL_JS_MS` are printed as
 * "rasteriser/compositor (software WebGL on CI)".
 *
 * Key latency is wall-clock too, so a key pressed while such a frame is being rasterised waits
 * for it: on CI one arrow key took 235 ms while the others took 25–31 ms, in a run with 2,367 ms
 * and 1,133 ms rasteriser frames. So each key is budgeted on its JavaScript, measured in the page
 * from the keydown's dispatch to the focus commit (one task, no frame in between) plus the traced
 * `graph:render` work until the next key; only the median of the wall-clock times is budgeted.
 */
const BUDGET = {
  firstDrawMs: 10_000,
  layoutSettledMs: 60_000,
  frameMedianMs: 50,
  frameJsP95Ms: 50,
  frameJsMaxMs: 250,
  keyJsMs: 50,
  keyMedianMs: 100,
}

/** Frames longer than this are listed with what ran in them. */
const LONG_FRAME_MS = 50
/** A long frame with less traced JavaScript than this was spent outside our code. */
const TRIVIAL_JS_MS = 10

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

/** A keydown's dispatch and the commit of the focus it moved (page clock). */
interface KeyEvent {
  readonly start: number
  committed?: number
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

/** Frame lengths in milliseconds. */
const ms = (list: ReadonlyArray<Frame>) => list.map((frame) => frame.ms)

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

  /** The frames (start and length, page clock) of `duration` ms of requestAnimationFrame. */
  const frames = (duration: number) =>
    page.evaluate((length) => {
      const { promise, resolve } = Promise.withResolvers<Frame[]>()
      const out: Frame[] = []
      let last = performance.now()
      const end = last + length
      const step = (now: number) => {
        out.push({ start: last, ms: now - last })
        last = now
        if (now < end) requestAnimationFrame(step)
        else resolve(out)
      }
      requestAnimationFrame(step)
      return promise
    }, duration)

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
  // Each keydown's dispatch, and when its new focus reached the DOM (a MutationObserver callback
  // runs in the same task as React's commit, so no frame or rasterisation falls in between).
  const recorded = await view.evaluateHandle((element) => {
    const keys: KeyEvent[] = []
    window.addEventListener("keydown", () => keys.push({ start: performance.now() }), {
      capture: true,
    })
    new MutationObserver(() => {
      const last = keys.at(-1)
      if (last !== undefined && last.committed === undefined) last.committed = performance.now()
    }).observe(element, { attributes: true, attributeFilter: ["data-focused"] })
    return keys
  })
  await view.press("Home")
  const arrows = ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "ArrowRight"]
  const keyMs: number[] = []
  for (const key of arrows) {
    const before = (await view.getAttribute("data-focused")) ?? ""
    const pressed = Date.now()
    await view.press(key)
    await expect(view).not.toHaveAttribute("data-focused", before, { timeout: 2000 })
    keyMs.push(Date.now() - pressed)
  }
  const keyEvents = (await recorded.jsonValue()).slice(-arrows.length)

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

  /** The traced entries that started during a frame. */
  const entriesIn = (frame: Frame) =>
    trace.filter((entry) => entry.start >= frame.start - 1 && entry.start < frame.start + frame.ms)
  /** Milliseconds of traced JavaScript in a frame. */
  const jsIn = (frame: Frame) => entriesIn(frame).reduce((sum, entry) => sum + entry.ms, 0)

  /** A long frame's trace entries, and why it was long. */
  const explain = (frame: Frame) => {
    const inside = entriesIn(frame)
    const js = jsIn(frame)
    const render = inside.find((entry) => entry.name === "graph:render")
    const kind =
      js < TRIVIAL_JS_MS
        ? "rasteriser/compositor (software WebGL on CI)"
        : inside.some((entry) => entry.name === "graph:layout-apply")
          ? "layout batch applied"
          : render?.moving === true
            ? "render while moving"
            : "render while still"
    return {
      kind,
      frameMs: Math.round(frame.ms),
      jsMs: Math.round(js),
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
  const frameJs = interaction.map(jsIn)
  /** Each key's JavaScript: dispatch to focus commit, then the renders until the next key. */
  const keyJsMs = keyEvents.map((key, index) => {
    if (key.committed === undefined) return Number.POSITIVE_INFINITY
    const until = keyEvents[index + 1]?.start ?? Number.POSITIVE_INFINITY
    const renders = trace
      .filter((entry) => entry.name === "graph:render")
      .filter((entry) => entry.start >= key.start && entry.start < until)
      .reduce((sum, entry) => sum + entry.ms, 0)
    return Math.round((key.committed - key.start + renders) * 10) / 10
  })
  const numbers = {
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    firstDrawMs,
    layoutSettledMs,
    panFrameMedianMs: percentile(ms(panFrames), 0.5),
    panFrameP95Ms: percentile(ms(panFrames), 0.95),
    zoomFrameMedianMs: percentile(ms(zoomFrames), 0.5),
    zoomFrameP95Ms: percentile(ms(zoomFrames), 0.95),
    frameJsP95Ms: percentile(frameJs, 0.95),
    frameJsMaxMs: Math.max(0, ...frameJs),
    rasteriserFrames: [...panLong, ...zoomLong]
      .filter((frame) => frame.jsMs < TRIVIAL_JS_MS)
      .map((frame) => frame.frameMs),
    keyMs,
    keyJsMs,
  }
  console.log(`graph performance: ${JSON.stringify(numbers)}`)
  console.log(`graph long frames while panning: ${JSON.stringify(panLong)}`)
  console.log(`graph long frames while zooming: ${JSON.stringify(zoomLong)}`)

  expect(firstDrawMs).toBeLessThan(BUDGET.firstDrawMs)
  expect(layoutSettledMs).toBeLessThan(BUDGET.layoutSettledMs)
  expect(percentile(ms(panFrames), 0.5)).toBeLessThan(BUDGET.frameMedianMs)
  expect(percentile(ms(zoomFrames), 0.5)).toBeLessThan(BUDGET.frameMedianMs)
  expect(numbers.frameJsP95Ms).toBeLessThan(BUDGET.frameJsP95Ms)
  expect(numbers.frameJsMaxMs).toBeLessThan(BUDGET.frameJsMaxMs)
  expect(percentile(keyMs, 0.5)).toBeLessThan(BUDGET.keyMedianMs)
  for (const js of keyJsMs) expect(js).toBeLessThan(BUDGET.keyJsMs)
})
