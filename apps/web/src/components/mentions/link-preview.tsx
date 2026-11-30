import { useLingui } from "@lingui/react/macro"
import { useQuery } from "@tanstack/react-query"
import type { DocId } from "@audit/domain/ids"
import { docPreviewQuery } from "../docs/queries.ts"
import { RichText } from "../rich-text/rich-text.tsx"

/**
 * A wikilink's hover preview: the doc's title and the linked section (or the start of the doc),
 * read with the viewer's access and shown with the shared read-only renderer. A doc the viewer
 * may not read shows "Restricted item", like a missing one.
 */
export function LinkPreview({
  docId,
  anchor,
}: {
  readonly docId: DocId
  readonly anchor: string | null
}) {
  const { t } = useLingui()
  const preview = useQuery(docPreviewQuery(docId, anchor))
  if (preview.isPending) return <p className="text-muted-foreground text-xs">{t`Loading…`}</p>
  if (preview.data === undefined) {
    return <p className="text-muted-foreground text-xs">{t`Restricted item`}</p>
  }
  return (
    <div className="flex max-h-72 flex-col gap-1 overflow-hidden">
      <p className="font-medium">{preview.data.title}</p>
      {preview.data.content === null ? (
        <p className="text-muted-foreground text-xs">{t`This section no longer exists.`}</p>
      ) : (
        <RichText doc={preview.data.content} className="text-sm" />
      )}
    </div>
  )
}
