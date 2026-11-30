import { describe, expect, test } from "bun:test"
import { directionOf, nextInDirection } from "./graph-nav.ts"

const points = [
  { id: "center", x: 100, y: 100 },
  { id: "right-near-angled", x: 130, y: 135 },
  { id: "right-far-inline", x: 180, y: 102 },
  { id: "up", x: 100, y: 20 },
  { id: "down-left", x: 40, y: 190 },
]
const center = points[0]!

describe("graph keyboard navigation", () => {
  test("arrow keys map to directions; other keys do not", () => {
    expect(directionOf("ArrowLeft")).toBe("left")
    expect(directionOf("Enter")).toBeNull()
  })

  test("prefers the node in line over a closer one at an angle", () => {
    expect(nextInDirection(center, points, "right")).toBe("right-far-inline")
    expect(nextInDirection(center, points, "up")).toBe("up")
    expect(nextInDirection(center, points, "down")).toBe("right-near-angled")
  })

  test("nothing that way answers null", () => {
    expect(nextInDirection({ id: "up", x: 100, y: 20 }, points, "up")).toBeNull()
    expect(nextInDirection(center, [center], "left")).toBeNull()
  })
})
