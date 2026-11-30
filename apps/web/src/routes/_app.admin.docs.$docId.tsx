import { useLingui } from "@lingui/react/macro"
import { useQuery } from "@tanstack/react-query"
import { createFileRoute } from "@tanstack/react-router"
import type { DocId } from "@audit/domain/ids"
import { ErrorMessage, LoadingRows, PageHeader } from "../components/feedback.tsx"
import { RichText } from "../components/rich-text/rich-text.tsx"
import { EmbedScope } from "../components/docs/embed.tsx"
import { callApi } from "../lib/api.ts"

export const Route = createFileRoute("/_app/admin/docs/$docId")({
  component: AdminDocPage,
})

/**
 * Read-only view of a member's personal note (a daily note) through the admin read path, reached
 * from a member's row on the members page. Every open is recorded as `admin.read_private`.
 */
function AdminDocPage() {
  const { t } = useLingui()
  const docId = Route.useParams().docId as DocId
  const doc = useQuery({
    queryKey: ["admin", "doc", docId],
    queryFn: () => callApi((api) => api.docs.adminRead({ params: { docId } })),
    // Each fetch is a recorded read: never refetch behind the reader's back.
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    retry: false,
  })

  return (
    <>
      <PageHeader
        title={doc.data?.title ?? t`Personal note`}
        description={t`You are reading this personal note as an administrator. Access is logged.`}
      />
      {doc.isPending && <LoadingRows />}
      {doc.isError && <ErrorMessage error={doc.error} />}
      {doc.data !== undefined && (
        <EmbedScope docId={doc.data.id}>
          <RichText key={doc.data.id} doc={doc.data.content} />
        </EmbedScope>
      )}
    </>
  )
}
