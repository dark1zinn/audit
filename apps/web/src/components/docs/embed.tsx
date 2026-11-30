import { useLingui } from "@lingui/react/macro"
import { useQuery } from "@tanstack/react-query"
import { useRouter } from "@tanstack/react-router"
import { Lock } from "lucide-react"
import { createContext, useContext, useMemo, type ReactNode } from "react"
import type { EmbedContent } from "@audit/domain/docs/schema"
import { EntityId, type TaskId } from "@audit/domain/ids"
import { Schema } from "effect"
import { docAnchorHref, docHref } from "../../lib/entity-links.ts"
import { useRealtimeScopes } from "../../lib/realtime.ts"
import { EntityChip } from "../mentions/entity-chip.tsx"
import { FileAttachmentCard, TaskEmbedCard } from "./nodes.tsx"
import { embedQuery } from "./queries.ts"

/** Embeds inside embeds render this deep; a deeper one shows a link instead of its content. */
export const MAX_EMBED_DEPTH = 3

interface EmbedTrail {
  /** The doc being shown, then each doc embedded on the way to this point. */
  readonly docs: ReadonlyArray<string>
  /** How many embeds this point is nested in. */
  readonly depth: number
}

const EmbedTrailContext = createContext<EmbedTrail>({ docs: [], depth: 0 })

/**
 * Names the doc whose content renders below, so an embed of that doc (directly, or through other
 * embeds) is caught as a loop instead of rendering itself again.
 */
export function EmbedScope({ docId, children }: { docId: string; children: ReactNode }) {
  const trail = useMemo(() => ({ docs: [docId], depth: 0 }), [docId])
  return <EmbedTrailContext.Provider value={trail}>{children}</EmbedTrailContext.Provider>
}

const isEntityId = Schema.is(EntityId)

export interface EmbedProps {
  readonly targetType: string
  readonly targetId: string | null
  readonly anchor: string | null
  /** The target's title as stored in the embedding doc; shown only while unresolved. */
  readonly title: string
  /** Renders embedded doc content read-only; the shared renderer, passed in to avoid a cycle. */
  readonly renderDoc: (doc: Record<string, unknown>) => ReactNode
}

const Notice = ({ children }: { children: ReactNode }) => (
  <div data-embed="" data-embed-notice="">
    {children}
  </div>
)

/**
 * A `![[…]]` embed, read-only: a doc (or a heading's section or a block of it) through the shared
 * renderer, or a card for tasks, events, files, people and channels. The server checks the target
 * against the viewer; anything hidden or missing reads "Restricted item" without its stored title.
 * Doc content refreshes when the target doc changes. Embeds stop at `MAX_EMBED_DEPTH` and at a doc
 * that is already being shown above, each with a link to open the target instead.
 */
export function EmbedBlock({ targetType, targetId, anchor, title, renderDoc }: EmbedProps) {
  const { t } = useLingui()
  const router = useRouter()
  const trail = useContext(EmbedTrailContext)
  const depth = trail.depth + 1
  const id = targetId !== null && isEntityId(targetId) ? targetId : null
  const loop = id !== null && trail.docs.includes(id)
  const tooDeep = depth > MAX_EMBED_DEPTH
  const query = useQuery({
    ...embedQuery(id ?? ("" as EntityId), anchor),
    enabled: id !== null && !loop && !tooDeep,
  })
  const data: EmbedContent | undefined = query.data
  useRealtimeScopes([data?._tag === "DocEmbed" ? `entity:${data.targetId}` : null])
  const inner = useMemo(
    () => ({ docs: id === null ? trail.docs : [...trail.docs, id], depth }),
    [trail.docs, id, depth],
  )

  if (targetId === null) {
    return <Notice>{t`Not found: ${title}`}</Notice>
  }
  if (id === null) return <Notice>{t`Restricted item`}</Notice>
  if (loop || tooDeep) {
    // A loop's target is a doc shown above, so its stored title is no secret; a deeper target is
    // unchecked until the chip resolves it, so the chip starts untitled.
    return (
      <Notice>
        {loop ? t`This embed contains itself.` : t`Embeds stop at three levels.`}{" "}
        <EntityChip id={id} type={targetType} label={loop ? title : "…"} />
      </Notice>
    )
  }
  if (query.isPending) return <Notice>{t`Loading…`}</Notice>
  if (query.isError || data === undefined)
    return <Notice>{t`The embed could not be loaded.`}</Notice>

  switch (data._tag) {
    case "EmbedUnavailable":
      return (
        <Notice>
          <Lock aria-hidden className="mr-1 inline size-3" />
          {t`Restricted item`}
        </Notice>
      )
    case "DocEmbed": {
      const label = data.heading === null ? data.title : `${data.title} › ${data.heading}`
      // The doc page scrolls to the anchor once it loads, as for wikilinks.
      const href =
        data.anchor === null
          ? docHref(data.targetId, data.projectKey)
          : docAnchorHref(data.targetId, data.projectKey, data.anchor)
      return (
        <div data-embed="" data-target-id={data.targetId}>
          <div data-embed-header="">
            <a
              href={href}
              className="rich-link"
              onClick={(event) => {
                // Modified clicks keep the browser's behaviour (new tab, new window).
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return
                event.preventDefault()
                void router.navigate({ href })
              }}
            >
              {label}
            </a>
          </div>
          {data.content === null ? (
            <p data-embed-notice="">{t`This section is no longer in the doc.`}</p>
          ) : (
            <EmbedTrailContext.Provider value={inner}>
              {renderDoc(data.content)}
            </EmbedTrailContext.Provider>
          )}
        </div>
      )
    }
    case "EntityEmbed":
      if (data.type === "task") return <TaskEmbedCard taskId={data.targetId as TaskId} />
      if (data.type === "file" && data.mime?.startsWith("image/") === true) {
        return (
          <img
            data-embed-image=""
            src={`/files/${encodeURIComponent(data.targetId)}`}
            alt={data.title}
            loading="lazy"
          />
        )
      }
      if (data.type === "file")
        return <FileAttachmentCard fileId={data.targetId} name={data.title} />
      return (
        <div data-embed="" data-embed-card="">
          <EntityChip id={data.targetId} type={data.type} label={data.title} />
          {data.startsAt !== undefined && (
            <span className="text-muted-foreground ml-2 text-xs">
              {new Date(data.startsAt).toLocaleString()}
            </span>
          )}
        </div>
      )
  }
}
