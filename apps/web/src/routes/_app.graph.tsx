import { t as tMacro } from "@lingui/core/macro"
import { useLingui } from "@lingui/react/macro"
import { createFileRoute } from "@tanstack/react-router"
import { PageHeader } from "../components/feedback.tsx"
import { GlobalGraph } from "../components/graph/global-graph.tsx"
import { parseGraphSearch } from "../components/graph/graph-search.ts"

export const Route = createFileRoute("/_app/graph")({
  validateSearch: parseGraphSearch,
  staticData: { crumb: () => ({ label: tMacro`Graph` }) },
  component: WorkspaceGraphPage,
})

function WorkspaceGraphPage() {
  const { t } = useLingui()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <div className="space-y-2">
      <PageHeader
        title={t`Graph`}
        description={t`Docs, tasks and events across the workspace, and what they link to.`}
      />
      <GlobalGraph
        projectId={null}
        search={search}
        label={t`Workspace graph`}
        onSearchChange={(patch) =>
          void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true })
        }
      />
    </div>
  )
}
