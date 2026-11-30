/// <reference lib="webworker" />
/**
 * Force layout off the main thread: ForceAtlas2 over the graph's nodes (by index) and edges, in
 * short batches, posting positions after each so the graph settles on screen while it stays
 * interactive. A `stop` message (or a new `start`) ends the run between batches; `pause` holds it
 * between batches (the view pauses it while the camera moves) until `resume`.
 */
import Graph from "graphology"
import forceAtlas2 from "graphology-layout-forceatlas2"
import type { LayoutControl, LayoutRequest, LayoutTick } from "./layout-protocol.ts"

declare const self: DedicatedWorkerGlobalScope

/** Time one batch may take before positions are posted. */
const BATCH_MS = 40

let run = 0
let paused = false
/** The next batch of the current run, held while paused. */
let resumeStep: (() => void) | null = null

const start = (request: LayoutRequest) => {
  const current = ++run
  const graph = new Graph({ type: "undirected", multi: false, allowSelfLoops: false })
  for (let index = 0; index < request.count; index++) {
    graph.addNode(index, {
      x: request.positions[index * 2] ?? 0,
      y: request.positions[index * 2 + 1] ?? 0,
    })
  }
  for (let index = 0; index + 1 < request.edges.length; index += 2) {
    const source = request.edges[index] ?? 0
    const target = request.edges[index + 1] ?? 0
    if (source !== target && !graph.hasEdge(source, target)) graph.addEdge(source, target)
  }
  const settings = { ...forceAtlas2.inferSettings(graph), linLogMode: false, gravity: 1 }
  let remaining = request.iterations
  let perBatch = 5

  const step = () => {
    if (current !== run) return
    if (paused) {
      resumeStep = step
      return
    }
    const began = performance.now()
    const iterations = Math.min(perBatch, remaining)
    forceAtlas2.assign(graph, { iterations, settings })
    remaining -= iterations
    const elapsed = performance.now() - began
    // Aim each batch at BATCH_MS, so small graphs settle fast and large ones still post often.
    perBatch = Math.max(1, Math.round((iterations * BATCH_MS) / Math.max(elapsed, 1)))
    const positions = new Float32Array(request.count * 2)
    graph.forEachNode((node, attributes) => {
      const index = Number(node)
      positions[index * 2] = attributes["x"] as number
      positions[index * 2 + 1] = attributes["y"] as number
    })
    const tick: LayoutTick = { run: request.run, positions, done: remaining <= 0, ms: elapsed }
    self.postMessage(tick, [positions.buffer])
    if (remaining > 0) setTimeout(step, 0)
  }
  setTimeout(step, 0)
}

self.onmessage = (event: MessageEvent<LayoutRequest | LayoutControl>) => {
  switch (event.data.type) {
    case "start":
      resumeStep = null
      start(event.data)
      return
    case "stop":
      run++
      resumeStep = null
      return
    case "pause":
      paused = true
      return
    case "resume": {
      paused = false
      const next = resumeStep
      resumeStep = null
      if (next !== null) setTimeout(next, 0)
      return
    }
  }
}
