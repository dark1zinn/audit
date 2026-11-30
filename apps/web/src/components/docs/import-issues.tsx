import { Plural, useLingui } from "@lingui/react/macro"
import type { ImportIssue, ImportIssueCode } from "@audit/domain/docs/schema"

/** One translated sentence per issue code; `subject` is the property, alias, tag, link or entry. */
const useIssueText = () => {
  const { t } = useLingui()
  return (code: ImportIssueCode, subject: string): string => {
    switch (code) {
      case "invalid_property":
        return t`Property “${subject}” has an invalid name or value and was left out.`
      case "empty_property":
        return t`Property “${subject}” is empty and was left out.`
      case "too_many_properties":
        return t`Property “${subject}” was left out: a doc keeps at most 50 properties.`
      case "invalid_alias":
        return t`Alias “${subject}” is not a valid title, repeats another or the title itself, and was left out.`
      case "too_many_aliases":
        return t`Alias “${subject}” was left out: a doc keeps at most 20 aliases.`
      case "invalid_tag":
        return t`Tag “${subject}” is not a valid tag and was left out.`
      case "unresolved_property_link":
        return t`Property link “${subject}” names nothing you can see and was kept as text.`
      case "unsafe_path":
        return t`“${subject}” has an unsafe path and was skipped.`
      case "skipped_entry":
        return t`“${subject}” is a hidden or system entry and was skipped.`
      case "unsupported_entry":
        return t`“${subject}” is a symlink, encrypted or unsupported entry and was skipped.`
      case "duplicate_path":
        return t`“${subject}” appears twice in the vault; only the first was imported.`
      case "note_too_large":
        return t`Note “${subject}” is larger than 1 MiB and was skipped.`
      case "attachment_too_large":
        return t`Attachment “${subject}” is too large and was skipped.`
      case "unresolved_link":
        return t`Link “${subject}” matches no note, heading, block or file.`
      case "ambiguous_link":
        return t`Link “${subject}” matches several notes with the same title.`
      case "missing_anchor":
        return t`Link “${subject}” points at a heading or block that does not exist.`
      case "missing_attachment":
        return t`Attachment “${subject}” could not be stored.`
    }
  }
}

interface ImportIssueListProps {
  readonly issues: ReadonlyArray<ImportIssue>
  /** Issues beyond the listed ones (vault imports cap the list). */
  readonly more?: number | undefined
}

/** What an import kept back or could not resolve: one translated line per issue, with its file. */
export const ImportIssueList = ({ issues, more = 0 }: ImportIssueListProps) => {
  const { t } = useLingui()
  const text = useIssueText()
  return (
    <div className="space-y-1">
      <ul
        aria-label={t`Import issues`}
        className="max-h-64 space-y-2 overflow-y-auto rounded-md border p-2 text-sm"
      >
        {issues.map((issue, index) => (
          <li key={`${index}:${issue.code}:${issue.path}:${issue.subject}`} className="space-y-0.5">
            <p>{text(issue.code, issue.subject)}</p>
            {issue.path !== "" && (
              <p className="break-all font-mono text-xs text-muted-foreground">{issue.path}</p>
            )}
          </li>
        ))}
      </ul>
      {more > 0 && (
        <p className="text-sm text-muted-foreground">
          <Plural value={more} one="And # more issue." other="And # more issues." />
        </p>
      )}
    </div>
  )
}
