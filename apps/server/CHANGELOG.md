# @audit/server

## 2.1.0

### Minor Changes

- dff56b3: Wikilinks show live titles and `Title › Heading`, navigate and scroll to their heading or block, and preview the linked section on hover; unresolved links create their doc on click and resolve everywhere you can edit; docs get aliases; `[[#` links headings of the current doc and `[[~` channels; portable export writes current titles.
- 5215e8b: Docs and tasks share one tag space. Typing `#area/sub` in a doc or task description makes a tag (with autocomplete of tags in use), tags render as chips that open the tag view, and the task panel has a Tags field; the description's `#tags` and the field are one set. Markdown front matter `tags` map to a doc's `tags` property on import and export. A new Tags page lists every tag with doc and task counts (nested tags included) and opens the docs and tasks carrying one; counts and lists only include what you can see. `tag:area/sub` works in search, the quick switcher and the task list and board filters (also saved filters). New endpoints: `GET /api/tags`, `GET /api/tags/items`, `GET /api/tags/suggest`.
- 4c04783: Docs get Obsidian-style links: headings and blocks have stable ids, `[[` links docs, headings
  (`[[Doc#Heading]]`), blocks (`[[Doc#^id]]`), tasks, people and events, typed `[[Title]]` links stay
  unresolved until the doc exists, and the links pane lists wikilinks and unresolved links. Links
  imported or pasted with ids the writer cannot see are stored as unresolved title links.
- 11daeee: The assistant writes `[[wikilinks]]` that resolve to items you can see (replies, task descriptions, messages, doc edits); a doc's AI menu can propose linking its unlinked mentions; doc-upkeep fixes are proposed as edits of the exact block they target and refuse to apply once that block changed.
- 07eada6: Admins open a member's personal daily notes from the members page (Open personal notes): the listing and every read-only open are recorded in the audit trail, and the view says that access is logged.
- 352a37e: Docs gain a graph and unlinked mentions. The doc's right panel has a Graph tab (the doc and its neighbours one or two links out: docs, tasks, events, people and tags), and each project and the workspace have a graph page filterable by type, tag, folder and update date, drawn with Sigma.js in WebGL and laid out in a web worker, navigable by keyboard. The Links tab lists other docs that name the doc's title or an alias without linking it, and turns one into a `[[wikilink]]` in one click. Everything shown is limited to what the reader can see.
- 69f7334: Docs gain an optional source mode: the document's Markdown in a code editor (CodeMirror 6, loaded on first use) with highlighting, `[[` link completion and optional Vim keys. Admins turn it on under Admin → Workspace → Editor and each person opts in under Settings → Editor; both switches are recorded in the audit trail, and turning the workspace switch off returns open source-mode tabs to live preview. Entering source mode saves a version first, and edits are written back block by block so people in live preview keep co-editing, waiting while someone else is still typing in the same block.
- 683c998: Import an Obsidian vault `.zip` into a project, the space or a doc folder (a background job with progress and a report of every unresolved link and value it could not carry over), and export a folder, project or the whole workspace as a vault in portable or lossless mode. Markdown export and import now carry a doc's aliases and typed properties as front matter.
- e85c764: Docs editing flow: a quick switcher (Ctrl/Cmd+O) over doc titles, aliases and headings; split panes that open by dragging a tab or by keyboard and are remembered with the tabs, with Ctrl/Cmd-click opening a doc link in the other pane; template variables ({{date}}, {{time}}, {{title}}, {{user}}, {{project}}); daily notes (Ctrl/Cmd+Shift+D), private to their owner with a recorded admin read, linked to the calendar day and the tasks due that day, plus an optional shared project daily note; and typed doc properties (text, number, date, checkbox, list, link).
- 7d72162: `![[Doc]]`, `![[Doc#Heading]]` and `![[Doc#^block]]` embed a document, one of its sections or one block, read-only and live: edits to the target show up in every open embed. Type `![[` or use **Embed doc or section** in the slash menu; tasks, events, people and channels embed as cards and images as the image. Each reader sees only what they may open (anything else reads **Restricted item**), embeds nest three levels deep, and a document that embeds itself shows a notice instead. New endpoint: `POST /api/entities/embeds`.
- 9c826b2: Docs, descriptions, comments and chat render TeX formulas with KaTeX: type `$x^2$` for an inline formula or `$$` then Enter for a display formula, and click a formula to edit its source. Formulas with mistakes show the error in place without breaking the rest of the document. KaTeX loads only when a formula is shown.

  Fenced `mermaid` code blocks in docs and descriptions show their diagram (Mermaid in strict mode, labels as plain SVG text, output sanitised); move the caret into the block or press **Edit diagram source** to edit it. Chat keeps them as code. Mermaid loads only when a diagram is shown.

  Headings and foldable callouts in docs fold and unfold (arrow toggle, or Ctrl+Shift+[ to fold and Ctrl+Shift+] to unfold the section around the cursor; ⌘+Alt+[ and ⌘+Alt+] on a Mac). Fold state is per person and per document, kept on the device rather than in the shared document, and reading mode respects it.

- 484aea1: Live preview in docs: the line holding the cursor shows its Markdown (`**`, `*`, `~~`, `==`, `<u>`, backticks, `[text](url)`, `#`s, `>`, `[[Title#Heading|alias]]`, `$`) and hides it when the cursor leaves. The syntax is edited as text from the keyboard: the arrow keys step over a marker to type inside or outside the formatting, Backspace or Delete next to a marker removes the formatting (or one heading level, or the quote), and stepping into a link's address or a wikilink opens its source to edit. Heading links show the heading's current text and keep following the heading when it is renamed. Revealing changes nothing in the document, so other people editing it are unaffected.
- 0974eb2: Markdown import and export no longer lose content. Links, strikethrough, underline, `==highlight==`, nested lists, table alignment, callout titles and folding, footnotes, math, `[[wikilinks]]`, `![[embeds]]`, `#tags` and `^block-ids` survive a round trip, and text that looks like Markdown syntax is escaped. Export is Obsidian-compatible by default; `?mode=lossless` on the export URL keeps every id so a re-import is identical. Front matter in imported files is skipped. The full syntax is in the new "Markdown dialect" page of the user guide.

### Patch Changes

- a9011ee: In Markdown, `[[#Heading]]` and `[[#^block]]` now link to a heading or block of the same doc, as in Obsidian, and channels are written `[[~channel]]`. Pasted, imported and assistant-written same-note links point at the doc they are in.
- 71dc66b: Personal daily notes stay private on every personal-data path: their audit trail rows remain hidden from admins after a deleted note is purged, and deleting a member deletes their notes.
- 562590d: The backlinks panes list each linking document or task once, with every way it refers to the item ("links, embeds") and a count; `GET /api/entities/{id}/backlinks` items carry `kinds` (a list) instead of `kind`.
- 7de84da: The doc editor's `/` menu lists every command again (it stopped at 12, hiding the last ones until you typed a query) and keeps the highlighted command scrolled into view.
- e96048f: Clicking a doc in the docs tree opens it in place instead of reloading the whole page; dragging a row to move it starts once the pointer moves.
- 50bc3db: Markdown export writes each link with its target's current title and heading text, so renamed docs and headings export correctly. Links to something you cannot see keep the title already in the doc.
- c6f2721: Undo works for the first change made to a doc whose blocks had no ids yet; before, that change could not be undone. The ids it gives the doc's blocks stay when it is undone, so links to them keep working.
- 18c37e2: Opening a doc at a heading or a linked block now stays scrolled there, instead of jumping back to the top once the page tidies its address.
- 52e2366: Markdown renders properly everywhere (fixes #8). Headings, lists, checklists, quotes, callouts, code, tables and highlights have real typography in docs, reading mode, task and event descriptions, comments, chat and assistant replies, in light and dark. Links are underlined in the link colour: audit pages open in the app, other sites in a new tab. Typing Markdown formats as you go on every editor (including `[text](url)` links, `- [ ]` checklist items and fenced code), pasted Markdown is inserted formatted, and **Copy as Markdown** copies a selection or a whole document.
- @audit/application@2.1.0
  - @audit/contracts@2.1.0
  - @audit/db@2.1.0
  - @audit/domain@2.1.0
  - @audit/infrastructure@2.1.0

## 2.0.1

### Patch Changes

- 062331b: Deleting a project, calendar or event, turning off the calendar feed, and bulk-deleting tasks now always finish what follows: leaving the deleted project, closing the dialog, hiding the feed link and clearing the task selection. Before, these were sometimes skipped when the list refreshed first.
- 24b3716: The calendar no longer draws an empty board and then rebuilds it when your calendars arrive; it appears once, with its calendars and events.
- 80ccff5: Deleting the document you have open now always takes you back to its parent, instead of sometimes leaving you on the deleted document's error page.
- aaae8ec: Responses now carry `Strict-Transport-Security: max-age=31536000; includeSubDomains` when `AUDIT_URL` starts with `https://` (never on plain HTTP). Set `HSTS=false` when your reverse proxy already sets it, or when a subdomain must stay reachable over plain HTTP.
- 135615f: The Coolify template (`deploy/coolify.yml`) now pulls the signed release image `ghcr.io/dark1zinn/audit:2` instead of building on the server; set `AUDIT_IMAGE_TAG` to pin a release. `deploy/coolify.build.yml` keeps the build-from-source setup.
- 77c623c: Owners and admins can open a member's private channels from **Members → Open private channel** (read-only, recorded in the audit log); the list never includes direct messages, which stay private to their participants. The notification settings notice now says so.
- 40e98a8: A comment's highlight in a document now stays on its text while you type or delete before it, instead of lagging one keystroke behind.
- a07d902: The `/` menu in documents keeps the highlighted command while you keep typing, as long as it still matches, and no longer flashes "No matches" while the list updates.
- @audit/application@2.0.1
  - @audit/contracts@2.0.1
  - @audit/db@2.0.1
  - @audit/domain@2.0.1
  - @audit/infrastructure@2.0.1

## 2.0.0

### Major Changes

- 1d7edaa: The server now runs on Hono with a layered architecture (domain, contracts, application, infrastructure, presentation).

  **Breaking:** API clients must send an `email` on every invite (`maxUses` is gone), pass `parentId` to `POST /api/files` as a query parameter, and follow `nextCursor` on the task list and board view; typed errors no longer answer 500. Operators need a migrator login with CREATEDB for `audit restore`, and `rotate-secret` reads the previous key from `AUDIT_PREVIOUS_SECRET_KEY` or stdin instead of `--from`.

  - Typed errors answer their real status (401, 403, 404, 409, 422, 429) instead of 500; a wrong method answers 405, and transactions that lose a deadlock are retried, then answer 409.
  - Writes honour an `Idempotency-Key` header; invite, reset and iCal links are never stored for replay.
  - Upload limits apply to chunked uploads, uploads stream to disk (`POST /api/files` takes `parentId` as a query parameter), JSON bodies are capped at 16 MiB (413 above), `/rpc` without a WebSocket upgrade answers 426, and shutdown waits at most 10 s for open requests.
  - The task list and board columns are paged with "Load more" and filter open or completed tasks.
  - Personal iCal feeds can be turned off; feeds are never cached.
  - Every invite carries an email and is single-use; the account takes the invite's email.
  - Sign-in lockout counts failures per email and address, with a looser cap per email.
  - Many access fixes: admins no longer read DMs, nobody learns of items they cannot see (deleting a doc, task or column keeps hidden items under the nearest surviving parent), deleted docs close their co-editing sessions, and access changes end live connections.
  - The audit trail records the subject and the changes of every write, authenticates each row when it is written, refuses rows without a hash, records password resets and sign-outs, and shows people only entries about what they can see.
  - `audit restore` verifies the backup in a scratch database before swapping it in (the migrator login needs CREATEDB); backups are written with private permissions and warn when unencrypted; secrets no longer appear on command lines; the generated setup link is written to `<DATA_DIR>/setup-link` instead of the log.
  - Only the owner manages admins. With email configured, password-reset links are always emailed; without it, only the owner can create one. Branding logos must be uploaded logos.
  - DMs and thread replies notify by default. A migration sets existing DM members to "notify on all" and reopens archived DMs. DM threads can no longer become docs; private-channel threads become docs restricted to the channel.
  - Pending invites stop working once their creator can no longer invite.
  - Calendars: `.ics` imports take at most 1,000 events and 1,000 excluded dates (a file with an untitled event is refused); listing windows are capped at a year; per-second and per-minute rules need an end; attendees must be real members or teams; project calendars are read-only in archived projects.
  - Channel names: private channels may repeat names and public channels never collide with project keys.
  - AI: usage is reserved before each call and counted for cancelled streams, model calls no longer hold database transactions, and past tool results about items the person can no longer read are redacted.
  - Outbound requests connect to the address that was checked (no DNS rebinding) and refuse more non-public ranges; push and email deliver on separate queues and skip items deleted since.
  - A board's last column can be deleted once it holds no live tasks.
  - Markdown import runs in linear time, document states over 8 MiB are refused, and restores or AI edits no longer duplicate text in open tabs.

### Patch Changes

- e442f27: A first boot no longer fails with "password authentication failed for user audit_app" when the Postgres init script didn't run (Coolify skipped it): `audit serve` and `audit migrate` give `audit_app` its login and the password from `DATABASE_URL` through the owner login, and the Coolify template creates the login with a bind mount Coolify supports.
- @audit/application@2.0.0
  - @audit/contracts@2.0.0
  - @audit/db@2.0.0
  - @audit/domain@2.0.0
  - @audit/infrastructure@2.0.0

## 1.0.0

### Major Changes

- 00c0033: First stable release: projects and kanban boards, documents with live co-editing, chat with threads, calendars with recurrence and ICS, an inbox with push and email, workspace search, the admin console, an optional AI assistant with approvals, and packaging for Docker and Coolify with backups and restore.

### Patch Changes

- @audit/core@1.0.0
  - @audit/db@1.0.0
  - @audit/domain@1.0.0
  - @audit/platform@1.0.0
