/**
 * Test-only performance trace of the graph canvas. Off unless the page sets
 * `window.__auditGraphTrace = true` before the graph mounts (the performance e2e does, through an
 * init script); then each Sigma render becomes a `graph:render` User Timing measure whose detail
 * says whether Sigma considered the camera moving and what happened since the previous render
 * (layout batches applied, hovers, worker messages), and each layout batch a `graph:layout-apply`
 * measure. The spec reads them to explain its long frames.
 */
import type { Sigma } from "sigma"

export interface GraphRenderDetail {
  /** Sigma's own "moving" test: edges and labels are skipped on large graphs when true. */
  readonly moving: boolean
  /** What happened since the previous render, in order. */
  readonly events: ReadonlyArray<string>
}

export interface GraphTrace {
  readonly note: (event: string) => void
  /** Wraps a layout batch application in a `graph:layout-apply` measure. */
  readonly layoutApply: (apply: () => void) => void
  readonly stop: () => void
}

const OFF: GraphTrace = { note: () => {}, layoutApply: (apply) => apply(), stop: () => {} }

export const createGraphTrace = (
  // oxlint-disable-next-line typescript/no-explicit-any -- any node, edge and state types
  renderer: Sigma<any, any, any, any>,
): GraphTrace => {
  if (!("__auditGraphTrace" in window) || window.__auditGraphTrace !== true) return OFF
  let events: string[] = []
  let renderStart = 0
  const camera = renderer.getCamera()
  const mouse = renderer.getMouseCaptor()
  const before = () => {
    renderStart = performance.now()
  }
  const after = () => {
    const detail: GraphRenderDetail = {
      moving:
        camera.isAnimating() ||
        mouse.isMoving ||
        mouse.draggedEvents > 0 ||
        mouse.currentWheelDirection !== 0,
      events,
    }
    performance.measure("graph:render", { start: renderStart, detail })
    events = []
  }
  renderer.on("beforeRender", before)
  renderer.on("afterRender", after)
  return {
    note: (event) => {
      events.push(event)
    },
    layoutApply: (apply) => {
      const start = performance.now()
      apply()
      events.push("layout-apply")
      performance.measure("graph:layout-apply", { start })
    },
    stop: () => {
      renderer.off("beforeRender", before)
      renderer.off("afterRender", after)
    },
  }
}
