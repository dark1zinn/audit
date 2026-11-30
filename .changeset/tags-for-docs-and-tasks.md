---
"@audit/server": minor
---

Docs and tasks share one tag space. Typing `#area/sub` in a doc or task description makes a tag (with autocomplete of tags in use), tags render as chips that open the tag view, and the task panel has a Tags field; the description's `#tags` and the field are one set. Markdown front matter `tags` map to a doc's `tags` property on import and export. A new Tags page lists every tag with doc and task counts (nested tags included) and opens the docs and tasks carrying one; counts and lists only include what you can see. `tag:area/sub` works in search, the quick switcher and the task list and board filters (also saved filters). New endpoints: `GET /api/tags`, `GET /api/tags/items`, `GET /api/tags/suggest`.
