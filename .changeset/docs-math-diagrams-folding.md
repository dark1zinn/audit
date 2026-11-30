---
"@audit/server": minor
---

Docs, descriptions, comments and chat render TeX formulas with KaTeX: type `$x^2$` for an inline formula or `$$` then Enter for a display formula, and click a formula to edit its source. Formulas with mistakes show the error in place without breaking the rest of the document. KaTeX loads only when a formula is shown.

Fenced `mermaid` code blocks in docs and descriptions show their diagram (Mermaid in strict mode, labels as plain SVG text, output sanitised); move the caret into the block or press **Edit diagram source** to edit it. Chat keeps them as code. Mermaid loads only when a diagram is shown.

Headings and foldable callouts in docs fold and unfold (arrow toggle, or Ctrl+Shift+[ to fold and Ctrl+Shift+] to unfold the section around the cursor; ⌘+Alt+[ and ⌘+Alt+] on a Mac). Fold state is per person and per document, kept on the device rather than in the shared document, and reading mode respects it.
