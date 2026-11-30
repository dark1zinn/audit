import { describe, expect, test } from "bun:test"
import { APPLY_EVERY_MS, LayoutGate } from "./layout-gate.ts"
import type { LayoutTick } from "./layout-protocol.ts"

const FRAME_MS = 1000 / 60

const tick = (n: number, done = false): LayoutTick => ({
  run: 1,
  positions: new Float32Array([n, n]),
  done,
  ms: 40,
})

/**
 * Runs `frames` animation frames from time `from`, pushing `perFrame` batches before each, and
 * returns the batches applied.
 */
const applied = (gate: LayoutGate, frames: number, perFrame: number, from = 0) => {
  const out: LayoutTick[] = []
  let n = 0
  for (let frame = 0; frame < frames; frame++) {
    for (let index = 0; index < perFrame; index++) gate.push(tick(n++))
    const next = gate.take(from + frame * FRAME_MS)
    if (next !== null) out.push(next)
  }
  return out
}

describe("layout gate", () => {
  test("while the camera moves, no batch is applied and the worker is paused once", () => {
    const gate = new LayoutGate()
    expect(gate.setMoving(true)).toBe("pause")
    expect(gate.setMoving(true)).toBeNull()
    // A 2.5 s gesture with a batch every frame: no re-indexing during the whole gesture.
    expect(applied(gate, 150, 1)).toHaveLength(0)
    expect(gate.setMoving(false)).toBe("resume")
    // Then only the latest batch is applied, once.
    expect(gate.take(3000)?.positions[0]).toBe(149)
    expect(gate.take(4000)).toBeNull()
  })

  test("while still, the latest batch is applied at most every APPLY_EVERY_MS", () => {
    const gate = new LayoutGate()
    // One second of a settling layout posting a batch every frame.
    const out = applied(gate, 60, 1)
    expect(out.length).toBe(Math.ceil(1000 / APPLY_EVERY_MS))
    // Each applied batch is the newest one at that moment.
    expect(out[1]?.positions[0]).toBe(Math.ceil(APPLY_EVERY_MS / FRAME_MS))
  })

  test("the final batch is applied at once, even right after another, and not lost to a gesture", () => {
    const gate = new LayoutGate()
    gate.push(tick(1))
    expect(gate.take(0)).not.toBeNull()
    gate.push(tick(2, true))
    expect(gate.take(1)?.done).toBe(true)

    gate.setMoving(true)
    gate.push(tick(3, true))
    expect(gate.take(1000)).toBeNull()
    gate.setMoving(false)
    expect(gate.take(1001)?.done).toBe(true)
  })
})

describe("a converged layout", () => {
  test("is never paused or resumed again", () => {
    const gate = new LayoutGate()
    gate.push(tick(1, true))
    expect(gate.take(0)?.done).toBe(true)
    expect(gate.setMoving(true)).toBeNull()
    expect(gate.setMoving(false)).toBeNull()
    expect(gate.waiting).toBe(false)
  })
})
