/** Messages between the graph view and its layout worker. Nodes are numbered 0…count-1. */

export interface LayoutRequest {
  readonly type: "start"
  /** Echoed in every tick, so the view ignores ticks of a graph it no longer shows. */
  readonly run: number
  readonly count: number
  /** Starting `x, y` per node. */
  readonly positions: Float32Array
  /** Edges as `source, target` index pairs. */
  readonly edges: Int32Array
  readonly iterations: number
}

/** Ends the run (`stop`), or holds and continues it between batches (`pause`, `resume`). */
export interface LayoutControl {
  readonly type: "stop" | "pause" | "resume"
}

export interface LayoutTick {
  readonly run: number
  readonly positions: Float32Array
  readonly done: boolean
  /** How long the batch took, in milliseconds. */
  readonly ms: number
}

/** ForceAtlas2 iterations for a graph of `count` nodes: fewer for large graphs, which settle slower per step. */
export const layoutIterations = (count: number) => (count <= 500 ? 400 : count <= 2000 ? 250 : 150)

/**
 * Deterministic starting positions on a sunflower spiral, so the same graph always starts (and,
 * with the same iterations, settles) the same way.
 */
export const seedPositions = (count: number): Float32Array => {
  const positions = new Float32Array(count * 2)
  const golden = Math.PI * (3 - Math.sqrt(5))
  for (let index = 0; index < count; index++) {
    const radius = 10 * Math.sqrt(index + 0.5)
    positions[index * 2] = radius * Math.cos(index * golden)
    positions[index * 2 + 1] = radius * Math.sin(index * golden)
  }
  return positions
}
