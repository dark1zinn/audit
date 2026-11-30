import { useLingui } from "@lingui/react/macro"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { useId, useState } from "react"
import { normalizeTag } from "@audit/domain/tags/schema"
import { Input } from "@audit/ui/components/ui/input.tsx"
import { fieldWidth } from "../form.tsx"
import { tagSuggestQuery } from "./queries.ts"

/**
 * The task list and board's tag filter: keeps tasks carrying the tag or a tag nested under it.
 * Offers tags in use; applies on Enter or when focus leaves, and clears when emptied. (Typing
 * `tag:area/sub` in the search box filters the same way.)
 */
export function TagFilterInput({
  value,
  onChange,
}: {
  readonly value: string | undefined
  readonly onChange: (tag: string | undefined) => void
}) {
  const { t } = useLingui()
  const listId = useId()
  const [draft, setDraft] = useState(value ?? "")
  const [synced, setSynced] = useState(value)
  if (synced !== value) {
    setSynced(value)
    setDraft(value ?? "")
  }
  const typed = draft.trim().replace(/^#/, "").toLowerCase()
  const suggestions = useQuery({
    ...tagSuggestQuery(typed),
    enabled: typed !== "",
    placeholderData: keepPreviousData,
  })
  const apply = () => {
    const next = draft.trim() === "" ? undefined : (normalizeTag(draft) ?? undefined)
    if (next === undefined && draft.trim() !== "") return
    if (next !== value) onChange(next)
  }
  return (
    <>
      <Input
        type="search"
        list={listId}
        aria-label={t`Tag`}
        placeholder={t`#tag`}
        className={fieldWidth.xs}
        value={draft}
        aria-invalid={draft.trim() !== "" && normalizeTag(draft) === null}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={apply}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault()
            apply()
          }
        }}
      />
      <datalist id={listId}>
        {(suggestions.data ?? []).map((suggestion) => (
          <option key={suggestion} value={suggestion}>
            {suggestion}
          </option>
        ))}
      </datalist>
    </>
  )
}
