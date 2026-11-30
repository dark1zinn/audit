/**
 * A graph from `GET /api/graph`, drawn by the lazily loaded `GraphCanvas`, with a legend and a
 * note when the server cut the graph at its node limit. Clicking or pressing Enter on a node opens
 * it: entities at their page, tags in the tag view.
 */
import { Trans, useLingui } from "@lingui/react/macro"
import { useRouter } from "@tanstack/react-router"
import { lazy, Suspense } from "react"
import type { Graph, GraphNode, GraphNodeType } from "@audit/domain/graph/schema"
import { Skeleton } from "@audit/ui/components/ui/skeleton.tsx"
import { entityHref } from "../../lib/entity-links.ts"
import { NODE_COLORS } from "./node-colors.ts"

const GraphCanvas = lazy(() => import("./graph-canvas.tsx"))

/** Where a node opens, or `undefined` when it has no page. */
export const nodeHref = (node: GraphNode): string | undefined =>
  node.type === "tag"
    ? `/tags?tag=${encodeURIComponent(node.title)}`
    : node.ref === undefined
      ? undefined
      : entityHref(node.ref)

export interface GraphViewProps {
  readonly data: Graph
  readonly rootId?: string
  readonly label: string
  /** Tailwind height of the drawing area. */
  readonly className?: string
}

export function GraphView({ data, rootId, label, className = "h-96" }: GraphViewProps) {
  const { t } = useLingui()
  const router = useRouter()
  const typeLabel: Record<GraphNodeType, string> = {
    doc: t`Docs`,
    task: t`Tasks`,
    event: t`Events`,
    user: t`People`,
    channel: t`Channels`,
    file: t`Files`,
    tag: t`Tags`,
  }
  const counts = new Map<GraphNodeType, number>()
  for (const node of data.nodes) counts.set(node.type, (counts.get(node.type) ?? 0) + 1)
  const open = (node: GraphNode) => {
    const href = nodeHref(node)
    if (href !== undefined) router.history.push(href)
  }

  return (
    <div className="space-y-2">
      <div className={`${className} overflow-hidden rounded-md border bg-background`}>
        <Suspense fallback={<Skeleton className="h-full w-full" />}>
          <GraphCanvas
            data={data}
            label={label}
            onOpen={open}
            {...(rootId === undefined ? {} : { rootId })}
          />
        </Suspense>
      </div>
      <ul
        aria-label={t`Legend`}
        className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground"
      >
        {[...counts].map(([type, count]) => (
          <li key={type} className="flex items-center gap-1">
            <span
              aria-hidden="true"
              className="inline-block size-2.5 rounded-full"
              style={{ backgroundColor: NODE_COLORS[type] }}
            />
            {typeLabel[type]} {count}
          </li>
        ))}
      </ul>
      {data.truncated && (
        <output className="block text-xs text-muted-foreground">
          <Trans>
            Showing the first {data.nodes.length} nodes. Narrow the filters to see the rest.
          </Trans>
        </output>
      )}
    </div>
  )
}
