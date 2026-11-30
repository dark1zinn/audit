import { t as tMacro } from "@lingui/core/macro"
import { useLingui } from "@lingui/react/macro"
import { createFileRoute } from "@tanstack/react-router"
import type { ProjectSummary } from "@audit/domain/projects/schema"
import { GlobalGraph } from "../components/graph/global-graph.tsx"
import { parseGraphSearch } from "../components/graph/graph-search.ts"
import { WithProject } from "../components/list/with-project.tsx"

export const Route = createFileRoute("/_app/p/$key/graph")({
  validateSearch: parseGraphSearch,
  staticData: { crumb: () => ({ label: tMacro`Graph` }) },
  component: ProjectGraphPage,
})

function ProjectGraphPage() {
  const { key } = Route.useParams()
  return (
    <WithProject projectKey={key}>{(project) => <ProjectGraph project={project} />}</WithProject>
  )
}

function ProjectGraph({ project }: { readonly project: ProjectSummary }) {
  const { t } = useLingui()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <GlobalGraph
      projectId={project.id}
      search={search}
      label={t`Graph of ${project.name}`}
      onSearchChange={(patch) =>
        void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true })
      }
    />
  )
}
