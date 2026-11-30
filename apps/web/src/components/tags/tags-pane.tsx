import { useLingui } from "@lingui/react/macro"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { CircleCheck, FileText, Hash } from "lucide-react"
import { useMemo, useState } from "react"
import type { TagCount, TaggedItem } from "@audit/domain/tags/schema"
import { Input } from "@audit/ui/components/ui/input.tsx"
import { EmptyState, ErrorMessage, LoadingRows } from "../feedback.tsx"
import { docHref, taskHref } from "../../lib/entity-links.ts"
import { tagItemsQuery, tagTreeQuery } from "./queries.ts"

export interface TagTreeNode {
  readonly path: string
  /** The last segment of the path. */
  readonly name: string
  readonly docs: number
  readonly tasks: number
  readonly children: ReadonlyArray<TagTreeNode>
}

/**
 * Nests tag counts by their `/` levels. The server lists every level above a nested tag, so each
 * node's parent is in the list; a node whose parent is missing (filtered out) becomes a root.
 */
export const buildTagTree = (counts: ReadonlyArray<TagCount>): TagTreeNode[] => {
  const children = new Map<string, TagCount[]>()
  const known = new Set(counts.map((count) => count.path))
  const roots: TagCount[] = []
  for (const count of counts) {
    const cut = count.path.lastIndexOf("/")
    const parent = cut === -1 ? null : count.path.slice(0, cut)
    if (parent === null || !known.has(parent)) roots.push(count)
    else children.set(parent, [...(children.get(parent) ?? []), count])
  }
  const build = (count: TagCount): TagTreeNode => ({
    path: count.path,
    name: count.path.slice(count.path.lastIndexOf("/") + 1),
    docs: count.docs,
    tasks: count.tasks,
    children: (children.get(count.path) ?? []).map(build),
  })
  return roots.toSorted((a, b) => a.path.localeCompare(b.path)).map(build)
}

/** The tags pane: every tag in use with its doc and task counts, nested by level. */
export function TagTree({ selected }: { readonly selected: string | undefined }) {
  const { t } = useLingui()
  const tree = useQuery(tagTreeQuery)
  const [filter, setFilter] = useState("")
  const typed = filter.trim().replace(/^#/, "").toLowerCase()
  const nodes = useMemo(
    () =>
      buildTagTree(
        (tree.data ?? []).filter(
          (count) =>
            typed === "" ||
            count.path.includes(typed) ||
            (tree.data ?? []).some(
              (other) => other.path.startsWith(`${count.path}/`) && other.path.includes(typed),
            ),
        ),
      ),
    [tree.data, typed],
  )

  if (tree.isPending) return <LoadingRows />
  if (tree.isError) return <ErrorMessage error={tree.error} />
  if (tree.data.length === 0) {
    return <EmptyState size="sm" icon={Hash} title={t`No tags yet. Type #tag in a doc or task.`} />
  }
  return (
    <nav aria-label={t`Tags`} className="space-y-2">
      <Input
        type="search"
        aria-label={t`Filter tags`}
        placeholder={t`Filter tags`}
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
      <TagList nodes={nodes} selected={selected} />
    </nav>
  )
}

function TagList({
  nodes,
  selected,
}: {
  readonly nodes: ReadonlyArray<TagTreeNode>
  readonly selected: string | undefined
}) {
  const { t } = useLingui()
  return (
    <ul className="space-y-0.5 ps-3 first:ps-0">
      {nodes.map((node) => (
        <li key={node.path}>
          <Link
            to="/tags"
            search={{ tag: node.path }}
            aria-current={node.path === selected ? "page" : undefined}
            className={`flex items-center justify-between gap-2 rounded px-2 py-1 text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${node.path === selected ? "bg-accent font-medium" : ""}`}
          >
            <span className="truncate">#{node.name}</span>
            <span className="flex shrink-0 gap-2 text-xs text-muted-foreground">
              <span aria-label={t`${node.docs} docs`}>
                <FileText aria-hidden className="me-0.5 inline size-3" />
                {node.docs}
              </span>
              <span aria-label={t`${node.tasks} tasks`}>
                <CircleCheck aria-hidden className="me-0.5 inline size-3" />
                {node.tasks}
              </span>
            </span>
          </Link>
          {node.children.length > 0 && <TagList nodes={node.children} selected={selected} />}
        </li>
      ))}
    </ul>
  )
}

const itemHref = (item: TaggedItem) =>
  item.type === "doc"
    ? docHref(item.id, item.projectKey)
    : item.projectKey !== null && item.number !== null
      ? taskHref(item.projectKey, item.number)
      : undefined

/** Every doc and task the reader can see carrying `path` or a tag nested under it. */
export function TagItems({ path }: { readonly path: string }) {
  const { t } = useLingui()
  const items = useQuery(tagItemsQuery(path))
  if (items.isPending) return <LoadingRows />
  if (items.isError) return <ErrorMessage error={items.error} />
  if (items.data.length === 0) {
    return <EmptyState size="sm" icon={Hash} title={t`Nothing you can see carries #${path}.`} />
  }
  const groups = [
    {
      id: "docs",
      label: t`Docs`,
      icon: FileText,
      items: items.data.filter((i) => i.type === "doc"),
    },
    {
      id: "tasks",
      label: t`Tasks`,
      icon: CircleCheck,
      items: items.data.filter((i) => i.type === "task"),
    },
  ]
  return (
    <div className="space-y-6">
      {groups.map((group) =>
        group.items.length === 0 ? null : (
          <section key={group.id} aria-labelledby={`tag-items-${group.id}`} className="space-y-2">
            <h2 id={`tag-items-${group.id}`} className="text-sm font-semibold">
              {group.label} <span className="text-muted-foreground">{group.items.length}</span>
            </h2>
            <ul className="divide-y rounded-md border">
              {group.items.map((item) => {
                const href = itemHref(item)
                const key =
                  item.type === "task" && item.projectKey !== null && item.number !== null
                    ? `${item.projectKey}-${item.number}`
                    : null
                return (
                  <li key={item.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                    <group.icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    {key !== null && (
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">
                        {key}
                      </span>
                    )}
                    {href === undefined ? (
                      <span className="min-w-0 flex-1 truncate">{item.title}</span>
                    ) : (
                      <Link
                        to={href}
                        className="min-w-0 flex-1 truncate font-medium hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        {item.title}
                      </Link>
                    )}
                    <span className="flex shrink-0 flex-wrap gap-1">
                      {item.tags.map((tag) => (
                        <span key={tag} className="text-xs text-muted-foreground">
                          #{tag}
                        </span>
                      ))}
                    </span>
                  </li>
                )
              })}
            </ul>
          </section>
        ),
      )}
    </div>
  )
}
