/**
 * Decides when layout positions reach the renderer. Each applied batch makes Sigma re-index every
 * node and edge, which on a large graph costs more than drawing a frame, so:
 *
 * - while the camera moves (pan, zoom, inertia), nothing is applied and the worker is paused, so
 *   every frame of the gesture only redraws;
 * - otherwise at most one batch is applied per animation frame, the latest; older ones are
 *   dropped, as they are superseded anyway.
 */
import type { LayoutTick } from "./layout-protocol.ts"

/** How long after the camera's last change it counts as still. */
export const STILL_AFTER_MS = 150

/** What the worker should be told when the camera starts or stops moving. */
export type WorkerControl = "pause" | "resume"

export class LayoutGate {
  private pending: LayoutTick | null = null
  private movingNow = false

  get moving() {
    return this.movingNow
  }

  /** A batch arrived from the worker; it replaces any batch not yet applied. */
  push(tick: LayoutTick) {
    this.pending = tick
  }

  /** The camera started or stopped moving; returns the message for the worker on a change. */
  setMoving(moving: boolean): WorkerControl | null {
    if (moving === this.movingNow) return null
    this.movingNow = moving
    return moving ? "pause" : "resume"
  }

  /** The batch to apply on this frame, or `null` while moving or when none is waiting. */
  take(): LayoutTick | null {
    if (this.movingNow || this.pending === null) return null
    const tick = this.pending
    this.pending = null
    return tick
  }
}
