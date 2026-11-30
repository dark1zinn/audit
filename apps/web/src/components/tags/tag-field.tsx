import { useLingui } from "@lingui/react/macro"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { X } from "lucide-react"
import { useId, useState } from "react"
import { MAX_ENTITY_TAGS, normalizeTag } from "@audit/domain/tags/schema"
import { Button } from "@audit/ui/components/ui/button.tsx"
import { Input } from "@audit/ui/components/ui/input.tsx"
import { TagChip } from "./tag-chip.tsx"
import { tagSuggestQuery } from "./queries.ts"

interface TagFieldProps {
  readonly tags: ReadonlyArray<string>
  readonly canEdit: boolean
  readonly disabled: boolean
  /** The whole new list; the server keeps the description's `#tags` among them. */
  readonly onChange: (tags: ReadonlyArray<string>) => void
}

/**
 * A task's tag field. The description's `#tags` and these are one set: adding here tags the task,
 * removing here also turns a `#tag` in the description into text. Typing offers tags in use;
 * Enter or `,` adds what was typed.
 */
export function TagField({ tags, canEdit, disabled, onChange }: TagFieldProps) {
  const { t } = useLingui()
  const inputId = useId()
  const listId = useId()
  const [draft, setDraft] = useState("")
  const typed = draft.trim().replace(/^#/, "").toLowerCase()
  const suggestions = useQuery({
    ...tagSuggestQuery(typed),
    enabled: canEdit && typed !== "",
    placeholderData: keepPreviousData,
  })
  const path = normalizeTag(draft)
  const invalid = draft.trim() !== "" && path === null

  const add = (raw: string) => {
    const next = normalizeTag(raw)
    if (next === null) return
    setDraft("")
    if (!tags.includes(next) && tags.length < MAX_ENTITY_TAGS) onChange([...tags, next])
  }

  return (
    <fieldset className="space-y-2" disabled={!canEdit || disabled}>
      <legend className="mb-2 text-sm font-medium">{t`Tags`}</legend>
      {tags.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t`No tags yet.`}</p>
      ) : (
        <ul aria-label={t`Task tags`} className="flex flex-wrap gap-1.5 text-sm">
          {tags.map((tag) => (
            <li key={tag} className="inline-flex items-center gap-0.5">
              <TagChip path={tag} />
              {canEdit && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6"
                  aria-label={t`Remove tag ${tag}`}
                  onClick={() => onChange(tags.filter((other) => other !== tag))}
                >
                  <X aria-hidden className="size-3" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <form
          className="space-y-1"
          onSubmit={(event) => {
            event.preventDefault()
            add(draft)
          }}
        >
          <label htmlFor={inputId} className="sr-only">
            {t`Add tag`}
          </label>
          <Input
            id={inputId}
            list={listId}
            placeholder={t`Add tag, e.g. area/sub`}
            value={draft}
            maxLength={201}
            aria-invalid={invalid}
            onChange={(event) => {
              const value = event.target.value
              if (value.endsWith(",")) add(value.slice(0, -1))
              else setDraft(value)
            }}
          />
          <datalist id={listId}>
            {(suggestions.data ?? [])
              .filter((suggestion) => !tags.includes(suggestion))
              .map((suggestion) => (
                <option key={suggestion} value={suggestion}>
                  {suggestion}
                </option>
              ))}
          </datalist>
          {invalid && (
            <p className="text-xs text-destructive">{t`Use letters, digits, _ and -, with / between levels.`}</p>
          )}
        </form>
      )}
    </fieldset>
  )
}
