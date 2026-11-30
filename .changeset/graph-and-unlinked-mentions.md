---
"@audit/server": minor
---

Docs gain a graph and unlinked mentions. The doc's right panel has a Graph tab (the doc and its neighbours one or two links out: docs, tasks, events, people and tags), and each project and the workspace have a graph page filterable by type, tag, folder and update date, drawn with Sigma.js in WebGL and laid out in a web worker, navigable by keyboard. The Links tab lists other docs that name the doc's title or an alias without linking it, and turns one into a `[[wikilink]]` in one click. Everything shown is limited to what the reader can see.
