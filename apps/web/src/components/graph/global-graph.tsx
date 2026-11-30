/**
 * The global graph of a project or the whole workspace, filterable by type, tag, folder and date.
 * Filters live in the URL, so a filtered graph can be shared and survives reloads.
 */
import { useLingui } from "@lingui/react/macro"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { DEFAULT_GRAPH_TYPES, type GraphNodeType } from "@audit/domain/graph/schema"
import type { DocId, ProjectId } from "@audit/domain/ids"
import { Checkbox } from "@audit/ui/components/ui/checkbox.tsx"
import { Input } from "@audit/ui/components/ui/input.tsx"
import { Label } from "@audit/ui/components/ui/label.tsx"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@audit/ui/components/ui/select.tsx"
import { EmptyState, ErrorMessage, LoadingRows } from "../feedback.tsx"
import { docTreeQuery } from "../docs/queries.ts"
import { GraphView } from "./graph-view.tsx"
import { type GraphSearch, searchDay as day, searchText as text } from "./graph-search.ts"
import { graphQuery } from "./queries.ts"

export const GRAPH_TYPES: ReadonlyArray<GraphNodeType> = [
  "doc",
  "task",
  "event",
  "user",
  "channel",
  "file",
  "tag",
]

const ALL = "all"

export function GlobalGraph({
  projectId,
  search,
  onSearchChange,
  label,
}: {
  readonly projectId: ProjectId | null
  readonly search: GraphSearch
  readonly onSearchChange: (patch: Partial<GraphSearch>) => void
  readonly label: string
}) {
  const { t } = useLingui()
  const [tagDraft, setTagDraft] = useState(search.tag ?? "")
  const docs = useQuery(docTreeQuery(projectId))
  const graph = useQuery(
    graphQuery({
      ...(projectId === null ? {} : { projectId }),
      ...(search.types === undefined ? {} : { types: search.types }),
      ...(search.tag === undefined ? {} : { tag: search.tag }),
      ...(search.folder === undefined ? {} : { folder: search.folder as DocId }),
      ...(search.from === undefined ? {} : { from: search.from }),
      ...(search.to === undefined ? {} : { to: search.to }),
    }),
  )
  const selected = (search.types ?? DEFAULT_GRAPH_TYPES.join(",")).split(",")
  const toggle = (type: GraphNodeType, on: boolean) => {
    const next = GRAPH_TYPES.filter((entry) => (entry === type ? on : selected.includes(entry)))
    onSearchChange({ types: next.length === 0 ? type : next.join(",") })
  }
  const parents = new Set((docs.data ?? []).map((doc) => doc.parentId as string))
  const folders = (docs.data ?? []).filter((doc) => parents.has(doc.id))
  const typeLabel: Record<GraphNodeType, string> = {
    doc: t`Docs`,
    task: t`Tasks`,
    event: t`Events`,
    user: t`People`,
    channel: t`Channels`,
    file: t`Files`,
    tag: t`Tags`,
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[16rem_1fr]">
      <form
        aria-label={t`Graph filters`}
        className="space-y-4 text-sm"
        onSubmit={(event) => {
          event.preventDefault()
          onSearchChange({ tag: text(tagDraft) })
        }}
      >
        <fieldset className="space-y-2">
          <legend className="text-xs font-medium uppercase text-muted-foreground">{t`Show`}</legend>
          {GRAPH_TYPES.map((type) => (
            <div key={type} className="flex items-center gap-2">
              <Checkbox
                id={`graph-type-${type}`}
                checked={selected.includes(type)}
                onCheckedChange={(checked) => toggle(type, checked === true)}
              />
              <Label htmlFor={`graph-type-${type}`}>{typeLabel[type]}</Label>
            </div>
          ))}
        </fieldset>
        <div className="space-y-1">
          <Label htmlFor="graph-tag">{t`Tag`}</Label>
          <Input
            id="graph-tag"
            value={tagDraft}
            placeholder={t`area/sub-tag`}
            onChange={(event) => setTagDraft(event.target.value)}
            onBlur={() => onSearchChange({ tag: text(tagDraft) })}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="graph-folder">{t`Folder`}</Label>
          <Select
            value={search.folder ?? ALL}
            onValueChange={(value) => onSearchChange({ folder: value === ALL ? undefined : value })}
          >
            <SelectTrigger id="graph-folder" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t`All folders`}</SelectItem>
              {folders.map((doc) => (
                <SelectItem key={doc.id} value={doc.id}>
                  {doc.title}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div className="space-y-1">
            <Label htmlFor="graph-from">{t`Updated from`}</Label>
            <Input
              id="graph-from"
              type="date"
              value={search.from ?? ""}
              onChange={(event) => onSearchChange({ from: day(event.target.value) })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="graph-to">{t`Updated to`}</Label>
            <Input
              id="graph-to"
              type="date"
              value={search.to ?? ""}
              onChange={(event) => onSearchChange({ to: day(event.target.value) })}
            />
          </div>
        </div>
      </form>
      <section aria-label={label} className="min-w-0">
        {graph.isPending ? (
          <LoadingRows rows={6} />
        ) : graph.isError ? (
          <ErrorMessage error={graph.error} />
        ) : graph.data.nodes.length === 0 ? (
          <EmptyState
            title={t`Nothing to show.`}
            description={t`No docs, tasks or events match these filters.`}
          />
        ) : (
          <GraphView data={graph.data} label={label} className="h-[calc(100vh-16rem)] min-h-96" />
        )}
      </section>
    </div>
  )
}
