import { createFileRoute } from "@tanstack/react-router"
import type { DocId } from "@audit/domain/ids"
import { DocsWorkspace } from "../components/docs/docs-page.tsx"
import { docSearch } from "../components/docs/doc-search.ts"

export const Route = createFileRoute("/_app/docs/$docId")({
  validateSearch: docSearch,
  component: WorkspaceDocPage,
})

function WorkspaceDocPage() {
  const { docId } = Route.useParams()
  const { template, split, heading, anchor } = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <DocsWorkspace
      projectId={null}
      projectKey={null}
      docId={docId as DocId}
      template={template}
      heading={heading}
      // Clearing the jump target must keep the scroll the jump just made.
      onHeadingDone={() =>
        void navigate({
          search: (prev) => ({ ...prev, heading: undefined }),
          replace: true,
          resetScroll: false,
        })
      }
      anchor={anchor}
      onAnchorDone={() =>
        void navigate({
          search: (prev) => ({ ...prev, anchor: undefined }),
          replace: true,
          resetScroll: false,
        })
      }
      split={split as DocId | undefined}
      onSplitChange={(next) => void navigate({ search: (prev) => ({ ...prev, split: next }) })}
    />
  )
}
