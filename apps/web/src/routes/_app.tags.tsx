import { useLingui } from "@lingui/react/macro"
import { t as tMacro } from "@lingui/core/macro"
import { createFileRoute, Link } from "@tanstack/react-router"
import { Hash } from "lucide-react"
import { normalizeTag } from "@audit/domain/tags/schema"
import { Button } from "@audit/ui/components/ui/button.tsx"
import { EmptyState, PageBody, PageHeader } from "../components/feedback.tsx"
import { TagItems, TagTree } from "../components/tags/tags-pane.tsx"

export interface TagsParams {
  /** The open tag; every doc and task carrying it (or a nested tag) is listed. */
  readonly tag: string | undefined
}

export const Route = createFileRoute("/_app/tags")({
  validateSearch: (raw: Record<string, unknown>): TagsParams => ({
    tag: typeof raw.tag === "string" ? (normalizeTag(raw.tag) ?? undefined) : undefined,
  }),
  staticData: { crumb: () => ({ label: tMacro`Tags` }) },
  component: TagsPage,
})

/** The tags pane and the tag view: one tag space for docs and tasks. */
function TagsPage() {
  const { t } = useLingui()
  const { tag } = Route.useSearch()
  return (
    <PageBody width="wide">
      <PageHeader
        title={tag === undefined ? t`Tags` : `#${tag}`}
        description={t`Tags shared by docs and tasks, with how many of each carry them.`}
        actions={
          tag === undefined ? undefined : (
            <Button asChild variant="outline" size="sm">
              <Link
                to="/search"
                search={{
                  q: `tag:${tag}`,
                  types: undefined,
                  projectId: undefined,
                  authorId: undefined,
                  from: undefined,
                  to: undefined,
                  mentionsMe: undefined,
                  cursor: undefined,
                }}
              >
                {t`Search in #${tag}`}
              </Link>
            </Button>
          )
        }
      />
      <div className="grid gap-6 md:grid-cols-[minmax(14rem,18rem)_1fr]">
        <TagTree selected={tag} />
        <div>
          {tag === undefined ? (
            <EmptyState size="sm" icon={Hash} title={t`Pick a tag to list its docs and tasks.`} />
          ) : (
            <TagItems path={tag} />
          )}
        </div>
      </div>
    </PageBody>
  )
}
