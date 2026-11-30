import { useId, useState } from "react"
import { Trans, useLingui } from "@lingui/react/macro"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import type { DocDetail } from "@audit/domain/docs/schema"
import { Button } from "@audit/ui/components/ui/button.tsx"
import { Field, FieldDescription, FieldLabel } from "@audit/ui/components/ui/field.tsx"
import { Input } from "@audit/ui/components/ui/input.tsx"
import { callApi } from "../../lib/api.ts"
import { ErrorMessage } from "../feedback.tsx"
import { invalidateDoc } from "./queries.ts"

/** The aliases typed as one comma-separated line: trimmed, empty entries dropped. */
export const parseAliases = (text: string): ReadonlyArray<string> =>
  text
    .split(",")
    .map((alias) => alias.trim())
    .filter((alias) => alias !== "")

/**
 * The doc's aliases: other names `[[links]]` and the quick switcher know it by. Editors change them
 * as a comma-separated list; readers see them.
 */
export function AliasesField({
  doc,
  canWrite,
}: {
  readonly doc: DocDetail
  readonly canWrite: boolean
}) {
  const { t } = useLingui()
  const queryClient = useQueryClient()
  const fieldId = useId()
  const saved = doc.aliases.join(", ")
  // The draft follows the saved aliases until the person starts typing.
  const [draft, setDraft] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: (aliases: ReadonlyArray<string>) =>
      callApi((api) =>
        api.docs.setAliases({ params: { docId: doc.id }, payload: { aliases: [...aliases] } }),
      ),
    onSuccess: () => {
      setDraft(null)
      void invalidateDoc(queryClient, doc.id)
    },
  })

  if (!canWrite) {
    return (
      <Field orientation="responsive" className="justify-between gap-2">
        <span className="text-muted-foreground">
          <Trans>Aliases</Trans>
        </span>
        <span className="min-w-0 truncate" title={saved}>
          {saved === "" ? t`None` : saved}
        </span>
      </Field>
    )
  }
  return (
    <Field>
      <FieldLabel htmlFor={fieldId}>
        <Trans>Aliases</Trans>
      </FieldLabel>
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          save.mutate(parseAliases(draft ?? saved))
        }}
      >
        <Input
          id={fieldId}
          value={draft ?? saved}
          className="min-w-0 flex-1"
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button type="submit" disabled={save.isPending || draft === null}>
          <Trans>Save</Trans>
        </Button>
      </form>
      <FieldDescription>
        <Trans>
          Other names links and the quick switcher find this doc by, separated by commas.
        </Trans>
      </FieldDescription>
      {save.error !== null && <ErrorMessage error={save.error} />}
    </Field>
  )
}
