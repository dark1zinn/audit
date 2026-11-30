import { type ReactNode, useMemo } from "react"
import { Trans, useLingui } from "@lingui/react/macro"
import { useQuery } from "@tanstack/react-query"
import { ArrowUpRight, Link2 } from "lucide-react"
import { Schema } from "effect"
import type { Editor } from "@tiptap/react"
import { type DocId, EntityId } from "@audit/domain/ids"
import { type DocLink, extractLinks } from "@audit/editor/links"
import { type Mention, extractMentions } from "@audit/editor/mentions"
import { EntityChip } from "../mentions/entity-chip.tsx"
import { EmptyState, ErrorMessage, LoadingRows } from "../feedback.tsx"
import { backlinksQuery } from "./queries.ts"
import { useEditorDoc } from "./outline-pane.tsx"
import { UnlinkedMentions } from "./unlinked-mentions.tsx"
import { BacklinkKinds } from "./backlink-kinds.tsx"

const SectionTitle = ({ children }: { readonly children: ReactNode }) => (
  <h3 className="text-xs font-medium uppercase text-muted-foreground">{children}</h3>
)

/** A mention, or a wikilink or embed: resolved to an entity, or unresolved with only a title. */
type Outgoing =
  | { readonly kind: "mention"; readonly mention: Mention }
  | { readonly kind: "link"; readonly link: DocLink }

/** Mentions, then links, once per target (links to several headings of a doc count once). */
const outgoingOf = (json: Parameters<typeof extractMentions>[0]): ReadonlyArray<Outgoing> => {
  const seen = new Set<string>()
  const links = extractLinks(json).filter((link) => {
    const key = link.targetId ?? `title:${link.title.toLowerCase()}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return [
    ...extractMentions(json)
      .filter((mention) => !seen.has(mention.id))
      .map((mention): Outgoing => ({ kind: "mention", mention })),
    ...links.map((link): Outgoing => ({ kind: "link", link })),
  ]
}

const OutgoingChip = ({ item }: { readonly item: Outgoing }) => {
  const { t } = useLingui()
  if (item.kind === "mention") {
    const { mention } = item
    if (!Schema.is(EntityId)(mention.id)) return null
    return (
      <EntityChip id={mention.id} type={mention.type} label={mention.snippet || mention.type} />
    )
  }
  const { link } = item
  if (link.targetId !== null && Schema.is(EntityId)(link.targetId)) {
    return <EntityChip id={link.targetId} type={link.targetType} label={link.title} />
  }
  return (
    <span className="inline-flex max-w-full items-center gap-1 text-muted-foreground">
      <span className="truncate opacity-70">{link.title}</span>
      <span className="shrink-0 text-xs">{t`not created yet`}</span>
    </span>
  )
}

/**
 * Docs and tasks that link to this doc, plus the mentions and links this doc makes (unresolved
 * links included). Each chip previews on hover.
 */
export const LinksPane = ({
  docId,
  editor,
}: {
  readonly docId: EntityId
  readonly editor: Editor | null
}) => {
  const { t } = useLingui()
  const backlinks = useQuery(backlinksQuery(docId))
  const json = useEditorDoc(editor)
  const outgoing = useMemo(() => (json === null ? [] : outgoingOf(json)), [json])
  const linked = backlinks.data?.flatMap((group) => group.items) ?? []

  return (
    <div className="space-y-5 pt-3 text-sm">
      <section className="space-y-2" aria-label={t`Linked mentions`}>
        <SectionTitle>
          <Trans>Linked mentions</Trans>
          {linked.length > 0 && <span className="ml-1 tabular-nums">({linked.length})</span>}
        </SectionTitle>
        {backlinks.isPending ? (
          <LoadingRows />
        ) : backlinks.isError ? (
          <ErrorMessage error={backlinks.error} />
        ) : linked.length === 0 ? (
          <EmptyState
            icon={Link2}
            title={t`No backlinks yet.`}
            description={t`Docs and tasks that mention this doc appear here.`}
          />
        ) : (
          <ul className="flex flex-col items-start gap-2">
            {linked.map((item) => (
              <li key={item.sourceId} className="flex max-w-full items-center gap-2">
                <EntityChip id={item.sourceId} type={item.sourceType} label={item.sourceTitle} />
                <BacklinkKinds kinds={item.kinds} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <UnlinkedMentions docId={docId as DocId} />

      <section className="space-y-2" aria-label={t`Outgoing links`}>
        <SectionTitle>
          <Trans>Outgoing links</Trans>
        </SectionTitle>
        {outgoing.length === 0 ? (
          <EmptyState
            icon={ArrowUpRight}
            title={t`No outgoing links yet.`}
            description={t`Mentions and [[links]] in this doc appear here.`}
          />
        ) : (
          <ul className="flex flex-col items-start gap-2">
            {outgoing.map((item, index) => (
              <li key={index} className="max-w-full">
                <OutgoingChip item={item} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
