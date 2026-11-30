import { Trans, useLingui } from "@lingui/react/macro"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { Waypoints } from "lucide-react"
import { useState } from "react"
import type { DocId } from "@audit/domain/ids"
import { ToggleGroup, ToggleGroupItem } from "@audit/ui/components/ui/toggle-group.tsx"
import { EmptyState, ErrorMessage, LoadingRows } from "../feedback.tsx"
import { GraphView } from "./graph-view.tsx"
import { graphQuery } from "./queries.ts"

/**
 * The open doc and its neighbours (depth 1 or 2): docs, tasks, events, people and tags it links
 * or is linked from, as far as the reader can see.
 */
export function LocalGraphPane({
  docId,
  title,
  projectKey,
}: {
  readonly docId: DocId
  readonly title: string
  readonly projectKey: string | null
}) {
  const { t } = useLingui()
  const [depth, setDepth] = useState<1 | 2>(1)
  const graph = useQuery(graphQuery({ root: docId, depth }))

  return (
    <div className="space-y-3 pt-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={String(depth)}
          aria-label={t`Graph depth`}
          onValueChange={(value) => {
            if (value === "1" || value === "2") setDepth(value === "1" ? 1 : 2)
          }}
        >
          <ToggleGroupItem value="1" aria-label={t`Direct links`}>
            <Trans>1 step</Trans>
          </ToggleGroupItem>
          <ToggleGroupItem value="2" aria-label={t`Links of links`}>
            <Trans>2 steps</Trans>
          </ToggleGroupItem>
        </ToggleGroup>
        {projectKey === null ? (
          <Link to="/graph" className="text-xs text-primary underline-offset-4 hover:underline">
            <Trans>Open graph</Trans>
          </Link>
        ) : (
          <Link
            to="/p/$key/graph"
            params={{ key: projectKey }}
            className="text-xs text-primary underline-offset-4 hover:underline"
          >
            <Trans>Open graph</Trans>
          </Link>
        )}
      </div>
      {graph.isPending ? (
        <LoadingRows />
      ) : graph.isError ? (
        <ErrorMessage error={graph.error} />
      ) : graph.data.nodes.length <= 1 ? (
        <EmptyState
          icon={Waypoints}
          title={t`Nothing connected yet.`}
          description={t`Links, mentions and tags in and out of this doc appear here.`}
        />
      ) : (
        <GraphView data={graph.data} rootId={docId} label={t`Graph of ${title}`} className="h-80" />
      )}
    </div>
  )
}
