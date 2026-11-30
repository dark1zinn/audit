import { describe, expect, test } from "bun:test"
import { LayoutGate } from "./layout-gate.ts"
import type { LayoutTick } from "./layout-protocol.ts"

const tick = (n: number, done = false): LayoutTick => ({
  run: 1,
  positions: new Float32Array([n, n]),
  done,
  ms: 40,
})

/** Runs `frames` animation frames, pushing `perFrame` batches before each; counts applied batches. */
const applied = (gate: LayoutGate, frames: number, perFrame: number) => {
  const out: LayoutTick[] = []
  let n = 0
  for (let frame = 0; frame < frames; frame++) {
    for (let index = 0; index < perFrame; index++) gate.push(tick(n++))
    const next = gate.take()
    if (next !== null) out.push(next)
  }
  return out
}

describe("layout gate", () => {
  test("while the camera moves, no batch is applied and the worker is paused once", () => {
    const gate = new LayoutGate()
    expect(gate.setMoving(true)).toBe("pause")
    expect(gate.setMoving(true)).toBeNull()
    // A 2.5 s pan at 60 fps with a batch every frame: no re-indexing during the whole gesture.
    expect(applied(gate, 150, 1)).toHaveLength(0)
    expect(gate.setMoving(false)).toBe("resume")
    // Then only the latest batch is applied, once.
    const after = gate.take()
    expect(after?.positions[0]).toBe(149)
    expect(gate.take()).toBeNull()
  })

  test("when still, at most one batch per frame is applied, the latest", () => {
    const gate = new LayoutGate()
    const out = applied(gate, 10, 3)
    expect(out).toHaveLength(10)
    expect(out.map((entry) => entry.positions[0])).toEqual([2, 5, 8, 11, 14, 17, 20, 23, 26, 29])
  })

  test("the final batch is not lost when the layout finishes during a gesture", () => {
    const gate = new LayoutGate()
    gate.setMoving(true)
    gate.push(tick(1, true))
    expect(gate.take()).toBeNull()
    gate.setMoving(false)
    expect(gate.take()?.done).toBe(true)
  })
})
