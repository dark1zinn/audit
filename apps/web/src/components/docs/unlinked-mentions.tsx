import { Trans, useLingui } from "@lingui/react/macro"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { Unlink } from "lucide-react"
import { useState } from "react"
import type { DocId } from "@audit/domain/ids"
import type { UnlinkedMention } from "@audit/domain/graph/schema"
import { Button } from "@audit/ui/components/ui/button.tsx"
import { callApi } from "../../lib/api.ts"
import { docHref } from "../../lib/entity-links.ts"
import { EmptyState, ErrorMessage, LoadingRows } from "../feedback.tsx"
import { graphKeys, unlinkedMentionsQuery } from "../graph/queries.ts"
import { docKeys } from "./queries.ts"

/**
 * Other docs that name this one (its title or an alias) without linking it. "Link" turns the
 * source's first such mention into a `[[wikilink]]`; people who may not edit the source see the
 * mention without the button.
 */
export function UnlinkedMentions({ docId }: { readonly docId: DocId }) {
  const { t } = useLingui()
  const queryClient = useQueryClient()
  const mentions = useQuery(unlinkedMentionsQuery(docId))
  const [error, setError] = useState<unknown>(null)
  const link = useMutation({
    mutationFn: (mention: UnlinkedMention) =>
      callApi((api) =>
        api.graph.linkMention({ params: { docId }, payload: { sourceId: mention.sourceId } }),
      ),
    onSuccess: () => {
      setError(null)
      void queryClient.invalidateQueries({ queryKey: graphKeys.unlinked(docId) })
      void queryClient.invalidateQueries({ queryKey: docKeys.backlinks(docId) })
    },
    onError: setError,
  })

  return (
    <section className="space-y-2" aria-label={t`Unlinked mentions`}>
      <h3 className="text-xs font-medium uppercase text-muted-foreground">
        <Trans>Unlinked mentions</Trans>
      </h3>
      {error !== null && <ErrorMessage error={error} />}
      {mentions.isPending ? (
        <LoadingRows rows={2} />
      ) : mentions.isError ? (
        <ErrorMessage error={mentions.error} />
      ) : mentions.data.length === 0 ? (
        <EmptyState
          size="sm"
          icon={Unlink}
          title={t`No other doc mentions this title without linking it.`}
        />
      ) : (
        <ul className="space-y-3">
          {mentions.data.map((mention) => (
            <li key={mention.sourceId} className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <Link
                  to={docHref(mention.sourceId, mention.projectKey)}
                  className="min-w-0 truncate font-medium hover:underline"
                >
                  {mention.sourceTitle}
                </Link>
                {mention.canLink && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={link.isPending}
                    aria-label={t`Link the mention in ${mention.sourceTitle}`}
                    onClick={() => link.mutate(mention)}
                  >
                    <Trans>Link</Trans>
                  </Button>
                )}
              </div>
              <p className="line-clamp-3 text-xs text-muted-foreground">
                <Snippet snippet={mention.snippet} text={mention.text} />
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** The snippet with the mentioned name marked. */
function Snippet({ snippet, text }: { readonly snippet: string; readonly text: string }) {
  const at = snippet.indexOf(text)
  if (at === -1) return snippet
  return (
    <>
      {snippet.slice(0, at)}
      <mark className="rounded-sm bg-primary/15 text-foreground">{text}</mark>
      {snippet.slice(at + text.length)}
    </>
  )
}
