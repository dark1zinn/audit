---
"@audit/server": minor
---

Markdown import and export no longer lose content. Links, strikethrough, underline, `==highlight==`, nested lists, table alignment, callout titles and folding, footnotes, math, `[[wikilinks]]`, `![[embeds]]`, `#tags` and `^block-ids` survive a round trip, and text that looks like Markdown syntax is escaped. Export is Obsidian-compatible by default; `?mode=lossless` on the export URL keeps every id so a re-import is identical. Front matter in imported files is skipped. The full syntax is in the new "Markdown dialect" page of the user guide.
