import { t as tMacro } from "@lingui/core/macro"
import { useLingui } from "@lingui/react/macro"
import { useInfiniteQuery } from "@tanstack/react-query"
import { createFileRoute } from "@tanstack/react-router"
import type { ProjectSummary } from "@audit/domain/projects/schema"
import type { ListTasksQuery, TaskGroup, TaskListResult } from "@audit/domain/tasks/schema"
import { Button } from "@audit/ui/components/ui/button.tsx"
import { ErrorMessage, LoadingRows } from "../components/feedback.tsx"
import { TaskFilterBar } from "../components/list/task-filter-bar.tsx"
import { parseTaskSearch, withTaskSearch } from "../components/list/task-search.ts"
import { VirtualTaskList } from "../components/list/task-rows.tsx"
import { WithProject } from "../components/list/with-project.tsx"
import { taskListPagesQuery } from "../lib/queries.ts"

export const Route = createFileRoute("/_app/p/$key/list")({
  staticData: { crumb: () => ({ label: tMacro`List` }) },
  validateSearch: parseTaskSearch,
  component: ListPage,
})

/** Joins pages into one list: a group continued on a later page keeps its first place. */
function mergePages(pages: ReadonlyArray<TaskListResult>): TaskGroup[] {
  const groups = new Map<string, TaskGroup>()
  for (const page of pages) {
    for (const group of page.groups) {
      const merged = groups.get(group.key)
      groups.set(
        group.key,
        merged === undefined ? group : { ...merged, tasks: [...merged.tasks, ...group.tasks] },
      )
    }
  }
  return [...groups.values()]
}

function ListPage() {
  const { key } = Route.useParams()
  return (
    <WithProject projectKey={key}>{(project) => <ProjectList project={project} />}</WithProject>
  )
}

function ProjectList({ project }: { readonly project: ProjectSummary }) {
  const { t } = useLingui()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const tasks = useInfiniteQuery(taskListPagesQuery(project.id, search))

  const update = (patch: Partial<Record<keyof ListTasksQuery, unknown>>) =>
    navigate({ search: (prev) => withTaskSearch(prev, patch) })

  return (
    <div className="space-y-4">
      <TaskFilterBar projectId={project.id} query={search} onChange={update} sorting grouping />
      {tasks.isPending && <LoadingRows />}
      {tasks.isError && <ErrorMessage error={tasks.error} />}
      {tasks.isSuccess && (
        <>
          <VirtualTaskList
            groups={mergePages(tasks.data.pages)}
            showHeaders={search.groupBy !== undefined}
            label={t`Tasks in ${project.name}`}
          />
          {tasks.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={tasks.isFetchingNextPage}
              onClick={() => void tasks.fetchNextPage()}
            >
              {tasks.isFetchingNextPage ? t`Loading…` : t`Load more tasks`}
            </Button>
          )}
        </>
      )}
    </div>
  )
}
