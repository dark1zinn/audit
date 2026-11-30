import { useLingui } from "@lingui/react/macro"
import { useMutation, useQuery } from "@tanstack/react-query"
import { useRouter } from "@tanstack/react-router"
import { FileText, Lock } from "lucide-react"
import {
  createContext,
  lazy,
  Suspense,
  useContext,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react"
import { toast } from "sonner"
import type { EntityRef } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { Button } from "@audit/ui/components/ui/button.tsx"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@audit/ui/components/ui/hover-card.tsx"
import { Popover, PopoverContent, PopoverTrigger } from "@audit/ui/components/ui/popover.tsx"
import { callApi } from "../../lib/api.ts"
import { docAnchorHref, entityHref } from "../../lib/entity-links.ts"
import { anchorBlockId, scrollToAnchor } from "../docs/anchor-scroll.ts"
import { anchorsQuery, entityRefQuery } from "../docs/queries.ts"
import { ICON_BY_TYPE } from "./entity-chip.tsx"

// Loaded on first hover: the preview renders rich text, whose renderer shows this chip.
const LinkPreview = lazy(() =>
  import("./link-preview.tsx").then((module) => ({ default: module.LinkPreview })),
)

/** The doc a wikilink is shown in, and whether its viewer may resolve links in it. */
export interface WikilinkScope {
  /** `null` outside a doc (task descriptions, chat). */
  readonly docId: DocId | null
  /** True in a doc editor the viewer may write: unresolved links offer to create their doc. */
  readonly canResolve: boolean
}

export const WikilinkScopeContext = createContext<WikilinkScope>({
  docId: null,
  canResolve: false,
})

/** A wikilink node's attributes. */
export interface WikilinkAttrs {
  readonly targetType: string
  readonly targetId: string | null
  readonly anchor: string | null
  readonly alias: string | null
  readonly title: string
}

const CHIP =
  "inline-flex max-w-full items-center gap-1 rounded bg-primary/10 px-1.5 align-baseline font-medium text-link"
const LINK = `${CHIP} cursor-pointer underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none`
const DIMMED =
  "inline-flex max-w-full items-center gap-1 rounded bg-muted px-1.5 align-baseline text-muted-foreground"

/** A plain left click; modified clicks keep the browser's behaviour (new tab, window). */
const plainClick = (event: MouseEvent) =>
  event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)

/** Scrolls the editor or rendered doc the chip sits in to the block `anchor` names. */
const scrollInPlace = (event: MouseEvent<HTMLElement>, anchor: string | null) => {
  event.preventDefault()
  if (anchor === null) return
  const root = event.currentTarget.closest(".ProseMirror, .rich-text") ?? document
  scrollToAnchor(root, anchor)
}

/** The text after `›` for a heading or block anchor: its live text, else the raw anchor. */
const useAnchorText = (docId: string | null, anchor: string | null) => {
  const anchors = useQuery({
    ...anchorsQuery((docId ?? "") as DocId),
    enabled: docId !== null && anchor !== null,
  })
  if (anchor === null) return null
  const id = anchorBlockId(anchor)
  const found = anchors.data?.find((row) => row.anchorId === id)
  return found === undefined || found.text === "" ? anchor : found.text
}

/**
 * A wikilink as a chip. A resolved link shows the target's live title (server-checked: hidden and
 * missing targets both read "Restricted item", never the title stored in the link), or its alias,
 * with `› heading` for an anchor; it navigates to the target, with the anchor for the doc page to
 * scroll to, and a link within the same doc scrolls in place. An unresolved link (no target id) is
 * dimmed; in a doc the viewer may edit, clicking it offers to create the doc.
 */
export function WikilinkChip({ attrs }: { readonly attrs: WikilinkAttrs }) {
  const scope = useContext(WikilinkScopeContext)
  const sameDoc =
    (attrs.targetId !== null && attrs.targetId === scope.docId) ||
    (attrs.targetId === null && attrs.title === "")
  if (attrs.targetId === null && !sameDoc) return <UnresolvedChip attrs={attrs} scope={scope} />
  if (attrs.targetId === null) return <SameDocChip attrs={attrs} docId={scope.docId} />
  return <ResolvedChip attrs={attrs} targetId={attrs.targetId} sameDoc={sameDoc} />
}

/** `[[#Heading]]` with no target: a link to a heading or block of the doc it is in. */
function SameDocChip({
  attrs,
  docId,
}: {
  readonly attrs: WikilinkAttrs
  readonly docId: DocId | null
}) {
  const anchorText = useAnchorText(docId, attrs.anchor)
  return (
    <a
      href={attrs.anchor === null ? "#" : `#${anchorBlockId(attrs.anchor)}`}
      className={LINK}
      data-link-chip=""
      onClick={(event) => scrollInPlace(event, attrs.anchor)}
    >
      <span className="min-w-0 truncate">{attrs.alias ?? `› ${anchorText ?? ""}`}</span>
    </a>
  )
}

function ResolvedChip({
  attrs,
  targetId,
  sameDoc,
}: {
  readonly attrs: WikilinkAttrs
  readonly targetId: string
  readonly sameDoc: boolean
}) {
  const { t } = useLingui()
  const router = useRouter()
  const ref = useQuery(entityRefQuery(targetId as EntityId))
  const live: EntityRef | undefined =
    ref.data !== undefined && ref.data !== null && !ref.data.restricted ? ref.data : undefined
  const isDoc = (live?.type ?? attrs.targetType) === "doc"
  const anchorText = useAnchorText(live !== undefined && isDoc ? targetId : null, attrs.anchor)

  if (ref.isPending) {
    return (
      <span className={DIMMED} data-link-chip="" aria-busy="true">
        {attrs.alias ?? "…"}
      </span>
    )
  }
  if (live === undefined) {
    return (
      <span className={DIMMED} data-link-chip="">
        <Lock aria-hidden className="size-3" />
        {t`Restricted item`}
      </span>
    )
  }
  if (live.deleted) {
    return (
      <span className={`${DIMMED} line-through`} data-link-chip="">
        {attrs.alias ?? t`Deleted item`}
      </span>
    )
  }

  const Icon = ICON_BY_TYPE[live.type ?? attrs.targetType] ?? FileText
  const title = live.title ?? live.key ?? ""
  const label = attrs.alias ?? (anchorText === null ? title : `${title} › ${anchorText}`)
  const base = entityHref(live)
  const content: ReactNode = (
    <>
      <Icon aria-hidden className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{label}</span>
    </>
  )
  if (base === undefined) {
    return (
      <span className={CHIP} data-link-chip="">
        {content}
      </span>
    )
  }
  const href =
    isDoc && attrs.anchor !== null
      ? docAnchorHref(live.id, live.projectKey ?? null, attrs.anchor)
      : base
  const link = (
    <a
      href={href}
      className={LINK}
      data-link-chip=""
      onClick={(event) => {
        if (!plainClick(event)) return
        if (sameDoc) {
          scrollInPlace(event, attrs.anchor)
          return
        }
        event.preventDefault()
        void router.navigate({ href })
      }}
    >
      {content}
    </a>
  )
  if (!isDoc) return link
  return (
    <HoverCard openDelay={400}>
      <HoverCardTrigger asChild>{link}</HoverCardTrigger>
      <HoverCardContent className="w-80 text-sm">
        <Suspense fallback={null}>
          <LinkPreview docId={targetId as DocId} anchor={attrs.anchor} />
        </Suspense>
      </HoverCardContent>
    </HoverCard>
  )
}

function UnresolvedChip({
  attrs,
  scope,
}: {
  readonly attrs: WikilinkAttrs
  readonly scope: WikilinkScope
}) {
  const { t } = useLingui()
  const [open, setOpen] = useState(false)
  const label =
    attrs.alias ?? (attrs.anchor === null ? attrs.title : `${attrs.title} › ${attrs.anchor}`)
  const docId = scope.docId
  const resolve = useMutation({
    mutationFn: (source: DocId) =>
      callApi((api) =>
        api.docs.resolveLink({ params: { docId: source }, payload: { title: attrs.title } }),
      ),
    onSuccess: () => setOpen(false),
    onError: () => toast.error(t`Could not create the doc`),
  })
  const chip = (
    <span className={DIMMED} data-link-chip="" data-unresolved="">
      {label}
    </span>
  )
  if (!scope.canResolve || docId === null || attrs.targetType !== "doc") return chip
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`${DIMMED} cursor-pointer focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none`}
          data-link-chip=""
          data-unresolved=""
          title={t`Not created yet`}
        >
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-2" align="start">
        <Button size="sm" disabled={resolve.isPending} onClick={() => resolve.mutate(docId)}>
          {t`Create “${attrs.title}”`}
        </Button>
      </PopoverContent>
    </Popover>
  )
}
