import { useEffect, useState, useSyncExternalStore } from "react"
import { useLingui } from "@lingui/react/macro"
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate, useRouterState } from "@tanstack/react-router"
import { FileText, Hash, Plus } from "lucide-react"
import { WORKSPACE_SPACE_ID, type DocSwitchHit } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { parseTagQuery } from "@audit/domain/tags/schema"
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@audit/ui/components/ui/command.tsx"
import { callApi } from "../../lib/api.ts"
import { docHref, docLocation } from "../../lib/entity-links.ts"
import { modKey } from "../../lib/platform.ts"
import { projectsQuery } from "../../lib/queries.ts"
import { docSwitchQuery } from "../../lib/search.ts"
import { ErrorMessage } from "../feedback.tsx"
import { openTab, requestReplace, useDocTabs } from "./doc-tabs.ts"
import { entityRefQuery } from "./queries.ts"

let open = false
const listeners = new Set<() => void>()

/** Opens or closes the quick switcher from anywhere (the `Ctrl/⌘ O` shortcut, the palette). */
export const setQuickSwitcherOpen = (next: boolean): void => {
  if (open === next) return
  open = next
  for (const listener of listeners) listener()
}

const useQuickSwitcherOpen = (): boolean =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    () => open,
    () => false,
  )

const DEBOUNCE_MS = 120

const valueOf = (hit: DocSwitchHit) => `${hit.docId}|${hit.match}|${hit.text}`

/** One switcher target: a doc, and the heading to scroll to when a heading matched. */
interface Target {
  readonly id: DocId
  readonly projectKey: string | null
  readonly heading?: string | undefined
}

/**
 * Quick switcher (`Ctrl/⌘ O`): fuzzy search over the titles, aliases and headings of the docs the
 * caller may read. `Enter` opens the doc in the current tab, `Ctrl/⌘ Enter` in a new tab; a query
 * that matches nothing offers to create a doc with that title in the current space or project.
 */
export const QuickSwitcher = () => {
  const { t } = useLingui()
  const isOpen = useQuickSwitcherOpen()
  const [query, setQuery] = useState("")
  const [debounced, setDebounced] = useState("")
  const [selected, setSelected] = useState("")
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const split = useRouterState({
    select: (state) => {
      const search: object = state.location.search
      return "split" in search ? search.split : undefined
    },
  })
  const here = docLocation(pathname)
  const projects = useQuery({ ...projectsQuery, enabled: isOpen })
  const q = debounced.trim()
  const hits = useQuery({ ...docSwitchQuery(q), enabled: isOpen && q !== "" })
  const tabs = useDocTabs()
  const recentTabs = tabs.tabs.toSorted((a, b) => b.lastActive - a.lastActive).slice(0, 8)
  const recentRefs = useQueries({
    queries: recentTabs.map((tab) => ({
      ...entityRefQuery(tab.id as EntityId),
      enabled: isOpen && q === "",
    })),
  })

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      if (event.code !== "KeyO") return
      event.preventDefault()
      setQuickSwitcherOpen(!open)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query])

  const onOpenChange = (next: boolean) => {
    setQuickSwitcherOpen(next)
    if (!next) {
      setQuery("")
      setDebounced("")
    }
  }

  const go = (target: Target, newTab: boolean) => {
    onOpenChange(false)
    // The docs page opens the doc once the route shows it; a replacement is applied then, so the
    // tab swap cannot interleave with the navigation.
    if (newTab) openTab({ id: target.id, projectKey: target.projectKey })
    else if (target.id !== here.docId) requestReplace(here.docId, target.id)
    const params = new URLSearchParams()
    if (typeof split === "string" && split !== target.id && here.projectKey === target.projectKey) {
      params.set("split", split)
    }
    if (target.heading !== undefined) params.set("heading", target.heading)
    const search = params.toString()
    void navigate({ href: `${docHref(target.id, target.projectKey)}${search ? `?${search}` : ""}` })
  }

  const projectId = projects.data?.find((project) => project.key === here.projectKey)?.id ?? null
  const create = useMutation({
    mutationFn: (vars: { readonly title: string; readonly newTab: boolean }) =>
      callApi((api) =>
        api.docs.create({
          payload: {
            parentId: (projectId as EntityId | null) ?? WORKSPACE_SPACE_ID,
            title: vars.title,
          },
        }),
      ),
    onSuccess: async (doc, vars) => {
      await queryClient.invalidateQueries({ queryKey: ["docs"] })
      go({ id: doc.id, projectKey: here.projectKey }, vars.newTab)
    },
  })

  const results: ReadonlyArray<DocSwitchHit> = q === "" ? [] : (hits.data ?? [])
  const targets = new Map<string, Target>()
  for (const hit of results) {
    targets.set(valueOf(hit), {
      id: hit.docId,
      projectKey: hit.projectKey,
      heading: hit.match === "heading" ? hit.text : undefined,
    })
  }
  const recent = recentTabs.flatMap((tab, index) => {
    const ref = recentRefs[index]?.data
    if (ref === undefined || ref === null || ref.restricted || ref.deleted) return []
    targets.set(`recent|${tab.id}`, { id: tab.id, projectKey: tab.projectKey })
    return [{ tab, title: ref.title ?? "" }]
  })
  const title = query.trim()
  // A `tag:` query filters by tag; it names no doc to create.
  const offerCreate =
    q !== "" &&
    q === title &&
    parseTagQuery(q).tags.length === 0 &&
    hits.isSuccess &&
    results.length === 0 &&
    !create.isPending
  const canCreate = here.projectKey === null || projectId !== null
  // The options on screen, in order. The highlighted one is the last one picked while it is still
  // shown, else the first: results arriving or the list switching from open tabs to matches never
  // leave `Enter` without an option to open.
  const shown = [
    ...(q === "" ? recent.map(({ tab }) => `recent|${tab.id}`) : results.map(valueOf)),
    ...(offerCreate && canCreate ? ["create"] : []),
  ]
  const highlighted = shown.includes(selected) ? selected : (shown[0] ?? "")

  const choose = (value: string, newTab: boolean) => {
    if (value === "create") {
      if (title !== "" && canCreate) create.mutate({ title: title.slice(0, 300).trim(), newTab })
      return
    }
    const target = targets.get(value)
    if (target !== undefined) go(target, newTab)
  }

  return (
    <CommandDialog
      open={isOpen}
      onOpenChange={onOpenChange}
      title={t`Quick switcher`}
      description={t`Find a document by title, alias or heading; tag:area/sub keeps tagged docs.`}
    >
      <Command
        label={t`Find a document`}
        shouldFilter={false}
        value={highlighted}
        onValueChange={setSelected}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return
          event.preventDefault()
          choose(highlighted, true)
        }}
      >
        <CommandInput placeholder={t`Find a document…`} value={query} onValueChange={setQuery} />
        <CommandList>
          {create.isError && <ErrorMessage error={create.error} />}
          {q !== "" && !offerCreate && hits.isSuccess && (
            <CommandEmpty>{t`No matches.`}</CommandEmpty>
          )}
          {q === "" && recent.length > 0 && (
            <CommandGroup heading={t`Open tabs`}>
              {recent.map(({ tab, title: tabTitle }) => (
                <CommandItem
                  key={tab.id}
                  value={`recent|${tab.id}`}
                  onSelect={() => choose(`recent|${tab.id}`, false)}
                >
                  <FileText aria-hidden="true" />
                  <span className="min-w-0 truncate">{tabTitle || t`Untitled`}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {results.length > 0 && (
            <CommandGroup heading={t`Documents`}>
              {results.map((hit) => (
                <CommandItem
                  key={valueOf(hit)}
                  value={valueOf(hit)}
                  onSelect={() => choose(valueOf(hit), false)}
                >
                  {hit.match === "heading" ? (
                    <Hash aria-hidden="true" />
                  ) : (
                    <FileText aria-hidden="true" />
                  )}
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">
                      {hit.icon !== null ? `${hit.icon} ` : ""}
                      {hit.title || t`Untitled`}
                    </span>
                    {hit.match !== "title" && (
                      <span className="truncate text-xs text-muted-foreground">
                        {hit.match === "alias" ? t`Alias: ${hit.text}` : t`Heading: ${hit.text}`}
                      </span>
                    )}
                  </span>
                  {hit.projectKey !== null && (
                    <span className="ms-auto shrink-0 text-xs text-muted-foreground">
                      {hit.projectKey}
                    </span>
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {offerCreate && canCreate && (
            <CommandGroup heading={t`No matches`}>
              <CommandItem value="create" onSelect={() => choose("create", false)}>
                <Plus aria-hidden="true" />
                <span className="min-w-0 truncate">{t`Create doc “${title}”`}</span>
                <CommandShortcut>↵</CommandShortcut>
              </CommandItem>
            </CommandGroup>
          )}
        </CommandList>
        <p className="border-t px-3 py-2 text-xs text-muted-foreground">
          {t`↵ open · ${modKey()}+↵ open in a new tab · Esc close`}
        </p>
      </Command>
    </CommandDialog>
  )
}
