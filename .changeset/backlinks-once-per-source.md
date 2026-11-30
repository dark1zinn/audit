---
"@audit/server": patch
---

The backlinks panes list each linking document or task once, with every way it refers to the item ("links, embeds") and a count; `GET /api/entities/{id}/backlinks` items carry `kinds` (a list) instead of `kind`.
