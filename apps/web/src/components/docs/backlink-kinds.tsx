import { useLingui } from "@lingui/react/macro"
import type { ReferenceKind } from "@audit/domain/entity"

/** How a backlink's source references the target: "links, embeds", each way named once. */
export function BacklinkKinds({ kinds }: { readonly kinds: ReadonlyArray<ReferenceKind> }) {
  const { t } = useLingui()
  const label: Record<ReferenceKind, string> = {
    mention: t`mentions`,
    link: t`links`,
    wikilink: t`links`,
    embed: t`embeds`,
    tag: t`tags`,
    blocks: t`blocks`,
    relates: t`relates to`,
    duplicates: t`duplicates`,
    scheduled_for: t`schedules`,
  }
  const names = [...new Set(kinds.map((kind) => label[kind]))]
  return <span className="text-muted-foreground text-xs">{names.join(", ")}</span>
}
