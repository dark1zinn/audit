---
"@audit/server": minor
---

Live preview in docs: the line holding the cursor shows its Markdown (`**`, `*`, `~~`, `==`, `<u>`, backticks, `[text](url)`, `#`s, `>`, `[[Title|alias]]`, `$`) and hides it when the cursor leaves. The syntax is edited as text from the keyboard: the arrow keys step over a marker to type inside or outside the formatting, Backspace or Delete next to a marker removes the formatting (or one heading level, or the quote), and stepping into a link's address or a wikilink opens its source to edit. Revealing changes nothing in the document, so other people editing it are unaffected.
