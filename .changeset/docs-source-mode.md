---
"@audit/server": minor
---

Docs gain an optional source mode: the document's Markdown in a code editor (CodeMirror 6, loaded on first use) with highlighting, `[[` link completion and optional Vim keys. Admins turn it on under Admin → Workspace → Editor and each person opts in under Settings → Editor; both switches are recorded in the audit trail, and turning the workspace switch off returns open source-mode tabs to live preview. Entering source mode saves a version first, and edits are written back block by block so people in live preview keep co-editing, waiting while someone else is still typing in the same block.
