/**
 * Keyboard navigation over a drawn graph: arrow keys move focus to the nearest node in that
 * direction on screen, preferring nodes straight ahead over ones off to the side.
 */

export type Direction = "up" | "down" | "left" | "right"

export interface ScreenPoint {
  readonly id: string
  readonly x: number
  readonly y: number
}

export const directionOf = (key: string): Direction | null => {
  switch (key) {
    case "ArrowUp":
      return "up"
    case "ArrowDown":
      return "down"
    case "ArrowLeft":
      return "left"
    case "ArrowRight":
      return "right"
    default:
      return null
  }
}

/**
 * The node to focus after moving `direction` from `from` (screen coordinates, y down), or `null`
 * when nothing lies that way. Candidates must be within 60° of the direction; the score adds
 * twice the sideways offset to the distance ahead, so a node in line wins over a closer one at an
 * angle.
 */
export const nextInDirection = (
  from: ScreenPoint,
  points: ReadonlyArray<ScreenPoint>,
  direction: Direction,
): string | null => {
  let best: { id: string; score: number } | null = null
  for (const point of points) {
    if (point.id === from.id) continue
    const dx = point.x - from.x
    const dy = point.y - from.y
    const ahead =
      direction === "right" ? dx : direction === "left" ? -dx : direction === "down" ? dy : -dy
    const side = Math.abs(direction === "left" || direction === "right" ? dy : dx)
    if (ahead <= 0 || side > ahead * Math.tan(Math.PI / 3)) continue
    const score = ahead + 2 * side
    if (best === null || score < best.score) best = { id: point.id, score }
  }
  return best?.id ?? null
}
