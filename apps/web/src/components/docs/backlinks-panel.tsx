import { useLingui } from "@lingui/react/macro"
import { Link2 } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import type { EntityId } from "@audit/domain/ids"
import { docHref } from "../../lib/entity-links.ts"
import { EmptyState, ErrorMessage, LoadingRows } from "../feedback.tsx"
import { backlinksQuery } from "./queries.ts"
import { BacklinkKinds } from "./backlink-kinds.tsx"

interface BacklinksPanelProps {
  readonly entityId: EntityId
  /** Project whose docs are shown; decides the route used for doc links. */
  readonly projectKey: string | null
}

/** Docs and tasks that link to this entity, grouped by source type. */
export const BacklinksPanel = ({ entityId, projectKey }: BacklinksPanelProps) => {
  const { t } = useLingui()
  const backlinks = useQuery(backlinksQuery(entityId))
  if (backlinks.isPending) return <LoadingRows />
  if (backlinks.isError) return <ErrorMessage error={backlinks.error} />
  const groups = backlinks.data
  if (groups.every((group) => group.items.length === 0)) {
    return <EmptyState size="sm" icon={Link2} title={t`No backlinks yet.`} />
  }
  return (
    <div className="space-y-4 pt-3">
      {groups
        .filter((group) => group.items.length > 0)
        .map((group) => (
          <section key={group.type} className="space-y-2">
            <h3 className="text-xs font-medium uppercase text-muted-foreground">
              {group.type} <span className="tabular-nums">({group.items.length})</span>
            </h3>
            <ul className="space-y-2">
              {group.items.map((item) => (
                <li key={item.sourceId} className="rounded-md border p-2 text-sm">
                  {item.sourceType !== "doc" ? (
                    <span className="font-medium">{item.sourceTitle}</span>
                  ) : (
                    <Link
                      to={docHref(item.sourceId, projectKey)}
                      className="font-medium text-link underline"
                    >
                      {item.sourceTitle}
                    </Link>
                  )}{" "}
                  <BacklinkKinds kinds={item.kinds} />
                  {item.snippet !== "" && (
                    <p className="mt-1 text-xs text-muted-foreground">{item.snippet}</p>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ))}
    </div>
  )
}
