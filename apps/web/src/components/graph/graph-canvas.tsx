/**
 * The WebGL graph: Sigma over a Graphology graph, laid out by ForceAtlas2 in a web worker.
 * Imported lazily (`graph-view.tsx`), so Sigma, Graphology and the layout stay out of the app shell.
 *
 * Keyboard: the canvas is one focusable element. Arrow keys move to the nearest node in that
 * direction, Home goes back to the root, Enter opens the focused node, + and - zoom, 0 resets the
 * view and Escape clears the focus. A live region announces the focused node.
 */
import { useLingui } from "@lingui/react/macro"
import Graph from "graphology"
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react"
import type { Attributes } from "graphology-types"
import { DEFAULT_STYLES, Sigma } from "sigma"
import type { Graph as GraphData, GraphNode, GraphNodeType } from "@audit/domain/graph/schema"
import { useTheme } from "@audit/ui/theme.tsx"
import { directionOf, nextInDirection } from "./graph-nav.ts"
import { createGraphTrace } from "./graph-trace.ts"
import { LayoutGate, STILL_AFTER_MS } from "./layout-gate.ts"
import {
  type LayoutControl,
  layoutIterations,
  type LayoutTick,
  seedPositions,
} from "./layout-protocol.ts"
import { NODE_COLORS } from "./node-colors.ts"

export interface GraphCanvasProps {
  readonly data: GraphData
  /** The local graph's root: drawn larger, and where Home goes. */
  readonly rootId?: string
  readonly label: string
  readonly onOpen: (node: GraphNode) => void
}

type GraphRenderer = Sigma<NodeAttributes, Attributes, Attributes, NodeState>

interface NodeAttributes {
  x: number
  y: number
  readonly size: number
  readonly color: string
  readonly label: string
  readonly index: number
}

/** Neighbours of the hovered node: labelled and drawn on top. */
interface NodeState {
  isNear: boolean
}

const EDGE = { light: "#c4c4cc", dark: "#52525b" }
const LABEL = { light: "#18181b", dark: "#f4f4f5" }
/** Nodes the no-WebGL list shows. */
const FALLBACK_ROWS = 500

export default function GraphCanvas({ data, rootId, label, onOpen }: GraphCanvasProps) {
  const { t } = useLingui()
  const dark = useTheme().resolvedTheme === "dark"
  const container = useRef<HTMLDivElement>(null)
  const helpId = useId()
  const sigma = useRef<GraphRenderer | null>(null)
  const focusedRef = useRef<string | null>(null)
  const [focused, setFocused] = useState<string | null>(null)
  /** The graph whose layout finished. */
  const [settledFor, setSettledFor] = useState<GraphData | null>(null)
  /** No WebGL 2 (old browser, GPU blocklisted): the graph is listed instead of drawn. */
  const unsupported = useMemo(
    () => document.createElement("canvas").getContext("webgl2") === null,
    [],
  )
  const callbacks = useRef({ onOpen })
  useEffect(() => {
    callbacks.current = { onOpen }
  })
  const byId = useMemo(() => new Map(data.nodes.map((node) => [node.id, node])), [data])
  const degree = useMemo(() => {
    const counts = new Map<string, number>()
    for (const edge of data.edges) {
      counts.set(edge.source, (counts.get(edge.source) ?? 0) + 1)
      counts.set(edge.target, (counts.get(edge.target) ?? 0) + 1)
    }
    return counts
  }, [data])

  useEffect(() => {
    const element = container.current
    if (element === null || unsupported) return
    const theme = dark ? "dark" : "light"
    const graph = new Graph<NodeAttributes>({ multi: true, type: "directed" })
    const positions = seedPositions(data.nodes.length)
    data.nodes.forEach((node, index) => {
      const links = degree.get(node.id) ?? 0
      graph.addNode(node.id, {
        x: positions[index * 2] ?? 0,
        y: positions[index * 2 + 1] ?? 0,
        size: (node.id === rootId ? 9 : 3) + Math.min(9, Math.sqrt(links) * 1.5),
        color: NODE_COLORS[node.type],
        label: node.title,
        index,
      })
    })
    const indexOf = new Map(data.nodes.map((node, index) => [node.id, index]))
    const edges: number[] = []
    for (const edge of data.edges) {
      const source = indexOf.get(edge.source)
      const target = indexOf.get(edge.target)
      if (source === undefined || target === undefined) continue
      graph.addEdge(edge.source, edge.target, { color: EDGE[theme], size: 1 })
      edges.push(source, target)
    }

    const large = data.nodes.length > 2000
    // Hover and focus are item states read by styles, never reducers: Sigma re-runs reducers over
    // every node and edge whenever its graph state changes (each zoom step starts and ends
    // `isZooming`, each pan `isPanning`), while item-state styles refresh only the items whose
    // state changed.
    const renderer: GraphRenderer = new Sigma<NodeAttributes, Attributes, Attributes, NodeState>(
      graph,
      element,
      {
        customNodeState: { isNear: false },
        // `then` below is Sigma's style-rule shape (`whenState` … `then`), not a thenable.
        /* oxlint-disable unicorn/no-thenable */
        styles: {
          nodes: [
            DEFAULT_STYLES.nodes,
            { labelColor: LABEL[theme] },
            { whenState: "isNear", then: { labelVisibility: "visible", depth: "topNodes" } },
            {
              whenState: "isHighlighted",
              then: {
                labelVisibility: "visible",
                depth: "topNodes",
                backdropVisibility: "visible",
              },
            },
          ],
          edges: [DEFAULT_STYLES.edges, { whenState: "isHighlighted", then: { size: 2 } }],
        },
        /* oxlint-enable unicorn/no-thenable */
        settings: {
          // While the camera moves only nodes are drawn on large graphs; edges and labels return
          // when it stops.
          hideEdgesOnMove: large,
          hideLabelsOnMove: large,
          labelRenderedSizeThreshold: large ? 9 : 6,
          labelDensity: large ? 0.5 : 1,
          allowInvalidContainer: true,
        },
      },
    )
    sigma.current = renderer

    // When a drag ends, Sigma's mouse captor calls a bare `refresh()` so edges and labels hidden
    // while moving come back (sigma.esm.js, `handleUp`). A bare refresh re-indexes every node and
    // edge; nothing changed but the camera, so one render is enough. Only that call, made in the
    // task right after `mouseup`, is turned into a render; every other refresh is untouched.
    let dragEnded = false
    const refresh = renderer.refresh.bind(renderer)
    renderer.refresh = (options) => {
      if (options === undefined && dragEnded) {
        dragEnded = false
        trace.note("drag-end")
        return renderer.scheduleRender()
      }
      return refresh(options)
    }
    const mouse = renderer.getMouseCaptor()
    const onMouseUp = () => {
      dragEnded = true
      // Queued after the captor's own timeout, so the flag never outlives that call.
      setTimeout(() => {
        dragEnded = false
      }, 0)
    }
    mouse.on("mouseup", onMouseUp)

    const gate = new LayoutGate()
    const trace = createGraphTrace(renderer)
    /** The hovered node whose neighbours and edges are marked, so only those are reset. */
    let marked: string | null = null
    const hover = (node: string | null) => {
      if (marked === node) return
      trace.note("hover")
      if (marked !== null) {
        renderer.setNodesState(graph.neighbors(marked), { isNear: false })
        renderer.setEdgesState(graph.edges(marked), { isHighlighted: false })
      }
      marked = node
      if (node !== null) {
        renderer.setNodesState(graph.neighbors(node), { isNear: true })
        renderer.setEdgesState(graph.edges(node), { isHighlighted: true })
      }
    }
    // Nodes sliding under a still cursor during a pan or zoom are not hovers.
    renderer.on("enterNode", ({ node }) => {
      if (!gate.moving) hover(node)
    })
    renderer.on("leaveNode", () => {
      if (!gate.moving) hover(null)
    })
    renderer.on("clickNode", ({ node }) => {
      const target = byId.get(node)
      if (target !== undefined) callbacks.current.onOpen(target)
    })

    const worker = new Worker(new URL("./layout.worker.ts", import.meta.url), { type: "module" })
    const run = Date.now()
    const control = (type: LayoutControl["type"]) => {
      trace.note(`worker-${type}`)
      worker.postMessage({ type })
    }
    let frame = 0
    const applyLayout = () => {
      frame = 0
      const tick = gate.take(performance.now())
      if (tick === null) {
        // Too soon after the last batch: try again next frame (nothing waits while moving).
        if (gate.waiting && !gate.moving) scheduleLayout()
        return
      }
      // Positions are written into the existing attribute objects: a new object per node per
      // batch would be 5,000 allocations a batch for the collector to reclaim mid-interaction.
      trace.layoutApply(() =>
        graph.updateEachNodeAttributes(
          (_node, attributes) => {
            attributes.x = tick.positions[attributes.index * 2] ?? attributes.x
            attributes.y = tick.positions[attributes.index * 2 + 1] ?? attributes.y
            return attributes
          },
          { attributes: ["x", "y"] },
        ),
      )
      if (tick.done) setSettledFor(data)
    }
    function scheduleLayout() {
      if (frame === 0) frame = requestAnimationFrame(applyLayout)
    }
    worker.onmessage = (event: MessageEvent<LayoutTick>) => {
      if (event.data.run !== run) return
      gate.push(event.data)
      scheduleLayout()
    }
    let stillTimer: ReturnType<typeof setTimeout> | undefined
    const onCamera = () => {
      const starting = !gate.moving
      const change = gate.setMoving(true)
      if (change !== null) control(change)
      if (starting) hover(null)
      clearTimeout(stillTimer)
      stillTimer = setTimeout(() => {
        const resumed = gate.setMoving(false)
        if (resumed !== null) control(resumed)
        if (gate.waiting) scheduleLayout()
      }, STILL_AFTER_MS)
    }
    const camera = renderer.getCamera()
    camera.on("updated", onCamera)
    worker.postMessage({
      type: "start",
      run,
      count: data.nodes.length,
      positions,
      edges: Int32Array.from(edges),
      iterations: layoutIterations(data.nodes.length),
    })

    return () => {
      control("stop")
      worker.terminate()
      camera.off("updated", onCamera)
      mouse.off("mouseup", onMouseUp)
      clearTimeout(stillTimer)
      cancelAnimationFrame(frame)
      trace.stop()
      renderer.kill()
      sigma.current = null
    }
  }, [data, rootId, dark, byId, degree, unsupported])

  const focus = (id: string | null) => {
    const previous = focusedRef.current
    focusedRef.current = id
    setFocused(id)
    const renderer = sigma.current
    if (renderer === null) return
    if (previous !== null) renderer.setNodeState(previous, { isHighlighted: false })
    if (id === null) return
    renderer.setNodeState(id, { isHighlighted: true })
    const display = renderer.getNodeDisplayData(id)
    const point = renderer.graphToViewport(
      renderer.getGraph().getNodeAttributes(id) as NodeAttributes,
    )
    const { width, height } = renderer.getDimensions()
    const inView = point.x >= 0 && point.y >= 0 && point.x <= width && point.y <= height
    if (display !== undefined && !inView) {
      void renderer.getCamera().animate({ x: display.x, y: display.y }, { duration: 250 })
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const renderer = sigma.current
    if (renderer === null || data.nodes.length === 0) return
    const camera = renderer.getCamera()
    const start = focused ?? rootId ?? data.nodes[0]?.id ?? null
    const direction = directionOf(event.key)
    if (direction !== null) {
      event.preventDefault()
      if (focused === null) return focus(start)
      const graph = renderer.getGraph()
      const points = graph.mapNodes((id, attributes) => ({
        id,
        ...renderer.graphToViewport(attributes as NodeAttributes),
      }))
      const from = points.find((point) => point.id === focused)
      const next = from === undefined ? null : nextInDirection(from, points, direction)
      if (next !== null) focus(next)
      return
    }
    switch (event.key) {
      case "Enter": {
        const node = focused === null ? undefined : byId.get(focused)
        if (node === undefined) return
        event.preventDefault()
        callbacks.current.onOpen(node)
        return
      }
      case "Home":
        event.preventDefault()
        focus(rootId ?? data.nodes[0]?.id ?? null)
        return
      case "Escape":
        if (focused !== null) {
          event.preventDefault()
          focus(null)
        }
        return
      case "+":
      case "=":
        event.preventDefault()
        void camera.zoomIn()
        return
      case "-":
        event.preventDefault()
        void camera.zoomOut()
        return
      case "0":
        event.preventDefault()
        void camera.reset()
        return
    }
  }

  const typeLabel: Record<GraphNodeType, string> = {
    doc: t`Doc`,
    task: t`Task`,
    event: t`Event`,
    user: t`Person`,
    channel: t`Channel`,
    file: t`File`,
    tag: t`Tag`,
  }
  const current = focused === null ? undefined : byId.get(focused)
  const links = focused === null ? 0 : (degree.get(focused) ?? 0)

  if (unsupported) {
    return (
      <div className="h-full overflow-auto p-3 text-sm">
        <p className="mb-2 text-muted-foreground">
          {t`This browser cannot draw the graph (no WebGL 2), so it is listed instead.`}
        </p>
        <ul aria-label={label} className="space-y-1">
          {data.nodes.slice(0, FALLBACK_ROWS).map((node) => (
            <li key={node.id}>
              <button
                type="button"
                className="text-start hover:underline"
                onClick={() => callbacks.current.onOpen(node)}
              >
                {t`${typeLabel[node.type]}: ${node.title}, ${degree.get(node.id) ?? 0} links`}
              </button>
            </li>
          ))}
        </ul>
      </div>
    )
  }

  return (
    <>
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex -- the graph is one keyboard-operated widget (role application). */}
      <div
        ref={container}
        role="application"
        aria-roledescription={t`graph`}
        aria-label={label}
        aria-describedby={helpId}
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the focusable graph widget.
        tabIndex={0}
        data-node-count={data.nodes.length}
        data-edge-count={data.edges.length}
        data-layout={settledFor === data ? "done" : "running"}
        data-focused={focused ?? ""}
        onKeyDown={onKeyDown}
        className="focus-visible:ring-ring relative h-full w-full rounded-md focus-visible:ring-2 focus-visible:outline-none"
      />
      <p id={helpId} className="sr-only">
        {t`Arrow keys move between nodes, Enter opens the selected one, Home returns to the start, plus and minus zoom.`}
      </p>
      <p aria-live="polite" className="sr-only" data-testid="graph-focus">
        {current === undefined
          ? ""
          : t`${typeLabel[current.type]}: ${current.title}, ${links} links`}
      </p>
    </>
  )
}
