/**
 * Decides when layout positions reach the renderer. Each applied batch makes Sigma re-index every
 * node and edge, which on a large graph costs more than drawing a frame, so:
 *
 * - while the camera moves (pan, zoom, inertia), nothing is applied and the worker is paused, so
 *   every frame of the gesture only redraws;
 * - otherwise the latest batch is applied at most every `APPLY_EVERY_MS` (and the final one at
 *   once); older batches are dropped, as they are superseded anyway. The worker still posts every
 *   ~40 ms; applying all of them would make most frames of a settling graph re-index frames.
 */
import type { LayoutTick } from "./layout-protocol.ts"

/** How long after the camera's last change it counts as still. */
export const STILL_AFTER_MS = 150
/** Least time between two applied batches while the layout runs. */
export const APPLY_EVERY_MS = 200

/** What the worker should be told when the camera starts or stops moving. */
export type WorkerControl = "pause" | "resume"

export class LayoutGate {
  private pending: LayoutTick | null = null
  private movingNow = false
  private appliedAt = Number.NEGATIVE_INFINITY
  /** The worker sent its final batch: there is nothing left to pause or resume. */
  private finished = false

  get moving() {
    return this.movingNow
  }

  /** A batch arrived from the worker; it replaces any batch not yet applied. */
  push(tick: LayoutTick) {
    this.pending = tick
    if (tick.done) this.finished = true
  }

  /**
   * The camera started or stopped moving; returns the message for the worker on a change, and
   * none once the layout has converged.
   */
  setMoving(moving: boolean): WorkerControl | null {
    if (moving === this.movingNow) return null
    this.movingNow = moving
    if (this.finished) return null
    return moving ? "pause" : "resume"
  }

  /** Whether a batch is waiting to be applied. */
  get waiting() {
    return this.pending !== null
  }

  /**
   * The batch to apply at `now` (ms), or `null` while moving, when none is waiting, or when the
   * last one was applied under `APPLY_EVERY_MS` ago (unless this one finishes the layout).
   */
  take(now: number): LayoutTick | null {
    if (this.movingNow || this.pending === null) return null
    if (!this.pending.done && now - this.appliedAt < APPLY_EVERY_MS) return null
    const tick = this.pending
    this.pending = null
    this.appliedAt = now
    return tick
  }
}
