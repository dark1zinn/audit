---
"@audit/server": minor
---

`![[Doc]]`, `![[Doc#Heading]]` and `![[Doc#^block]]` embed a document, one of its sections or one block, read-only and live: edits to the target show up in every open embed. Type `![[` or use **Embed doc or section** in the slash menu; tasks, events, people and channels embed as cards and images as the image. Each reader sees only what they may open (anything else reads **Restricted item**), embeds nest three levels deep, and a document that embeds itself shows a notice instead. New endpoint: `POST /api/entities/embeds`.
