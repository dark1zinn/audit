import type { GraphNodeType } from "@audit/domain/graph/schema"

/** Node colour per type, shared by the canvas and its legend; readable on light and dark. */
export const NODE_COLORS: Record<GraphNodeType, string> = {
  doc: "#6366f1",
  task: "#f59e0b",
  event: "#10b981",
  user: "#ec4899",
  channel: "#0ea5e9",
  file: "#a1a1aa",
  tag: "#8b5cf6",
}
