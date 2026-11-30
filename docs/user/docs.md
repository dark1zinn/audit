# Docs

Docs are collaborative documents. Several people can edit at once; changes sync live over the
collaboration connection at `/collab`.

## Roles

| Role      | Can                                    |
| --------- | -------------------------------------- |
| viewer    | Read                                   |
| commenter | Read and comment                       |
| editor    | Read and edit                          |
| manager   | Read, edit, change settings and access |

Viewers and commenters see a read-only editor.

## Creating a document

Start from a blank document, a template (**meeting-notes**, **rfc**, **decision-record**,
**runbook**, **project-brief**), or a Markdown file import. Use the slash menu inside the editor to
insert blocks.

## Writing with Markdown

Markdown typed in the editor turns into formatting as you type, in docs, task and event
descriptions and comments:

| Type                                               | You get                                 |
| -------------------------------------------------- | --------------------------------------- |
| `# ` to `###### `                                  | Headings                                |
| `- `, `* `, `1. `                                  | Bulleted and numbered lists (Tab nests) |
| `[ ] `, `[x] `, `- [ ] `                           | Checklist items                         |
| `> `                                               | Quote                                   |
| ` ``` ` then Enter (or ` ```ts ` for a language)   | Code block                              |
| `---`                                              | Divider                                 |
| `**bold**`, `*italic*`, `~~strike~~`, `` `code` `` | Inline formatting                       |
| `[text](https://…)`, or a pasted URL               | Link                                    |
| `$x^2$` (also in chat)                             | Inline formula                          |
| `$$` then Enter, or `$$x^2$$` on its own line      | Display formula                         |

Pasting text that reads as Markdown inserts it formatted; text copied from a web page or another
editor keeps its formatting, and plain sentences stay plain. Images from other sites become links,
since only uploaded files are shown as images. **Copy as Markdown** copies the selection (next to
**Comment on selection**), the whole document (in the document header), or the selection or whole
text of a description or comment (toolbar).

Links are underlined in the link colour. While editing, a click places the cursor in the link and
Ctrl/⌘-click opens it; in reading mode and everywhere text is shown read-only, a click opens it.
Links to pages of audit open in the app; other sites open in a new tab.

Formulas are TeX, rendered with KaTeX. Click a formula (or select it and press Enter) to edit its
source: Enter saves an inline formula, Ctrl/⌘+Enter a display formula (which previews as you type),
Escape cancels, and saving an empty source removes the formula. A formula with a mistake shows its
source in red with the error, and the rest of the document still renders.

Headings and foldable callouts (`> [!note]+`, or `-` to start folded) fold: use the arrow next to
a heading or at the top right of a callout, or press Ctrl+Shift+[ to fold and Ctrl+Shift+] to
unfold the section the cursor is in (⌘+Alt+[ and ⌘+Alt+] on a Mac). A folded heading hides
everything up to the next heading of the same or a higher level. Folds are yours alone: they are
remembered on this device for each document, reading mode keeps them, and nobody else's view
changes.

### Live preview

In a document, the line holding the cursor shows its Markdown around the formatting, as in
Obsidian: `**` around bold, `*` italic, `~~` strike, `==` highlight, `<u>` underline, backticks
around code, `[text](url)` around links, `#`s before a heading, `>` before a quote, `[[Title|alias]]`
around wikilinks and `$` around formulas. The syntax hides again when the cursor leaves the line or
the editor loses focus. It is only drawn for you: nothing is saved and other people editing the
document do not see it.

Edit the syntax as text with the keyboard:

- **← / →** step over a marker, so the cursor can sit just inside or just outside the formatting
  (`**bold|**` or `**bold**|`) and typing continues on that side.
- **Backspace** just after a marker, or **Delete** just before one, removes the formatting (both
  of its markers). At the start of a heading, Backspace removes one `#` (the last one turns the
  heading into a paragraph); at the start of a quoted line, it takes the line out of the quote.
- Stepping into a link's `(url)`, or into a wikilink, opens its source in a small field (clicking
  the address or the `[[ ]]` does the same). Arrowing past either end or Enter saves it, Escape
  cancels. An empty address removes the link, an unsafe one is refused. In a wikilink, changing
  only the alias or heading keeps the linked item; a different title becomes an unresolved link to
  that title, and an empty source removes the link. A heading link shows the heading's current
  text (`[[Roadmap#Next steps]]`); typing another heading's text links to that heading, and the
  link keeps following it when the heading is renamed. The source names the linked item by its
  current title; a link to something you cannot see keeps its "Restricted item" chip between the
  brackets and has no source to edit.
- A formula is edited as above: → selects it, then Enter opens its TeX.

### Source mode

Source mode edits a document as plain Markdown in a code editor, with syntax highlighting, `[[`
completion for links and, if you turn them on, Vim keys. It is off until an admin turns it on for
the workspace (**Admin → Workspace → Editor**) and you opt in (**Settings → Editor**); then the
document header shows **Source** next to **Edit** and **Read**, per tab.

- The text is the lossless form of the [Markdown dialect](./markdown.md), so the document comes
  back exactly as it was. The `<!--audit:…-->` comments that carry link ids are hidden, and the
  cursor steps over them; block ids (`^a1b2c3`) are shown dimmed at the end of their line.
- Before the first change you make in source mode is saved, a named version, **Before source
  mode**, is saved, so you can restore the document if something goes wrong. Until that version
  is saved, your changes wait (and it is retried); opening source mode just to read creates no
  version.
- Changes that cannot be saved yet are never dropped. If the version keeps failing, or the
  Markdown cannot be saved, they are kept in this browser, also when you leave source mode, close
  the tab or reload, and the document says so with **Retry**, **Copy the text** and **Discard**
  (which asks twice). Retry saves them on top of whatever changed since.
- **Copy as Markdown** and the **AI** menu work in source mode too: they copy the document as it
  reads in the editor, and rewrite or insert at the selected Markdown.
- Your edits are saved after a short pause, block by block: blocks you did not change are left
  alone, so people editing in live preview keep typing undisturbed and see your changes as they
  land. If someone else changed the block you edited in the last 2 seconds, saving waits until
  they pause (at most 10 seconds), then compares again. Their edits appear in your text as they
  arrive, without moving your cursor.
- Text that cannot be saved (for example, too deeply nested) is kept in the editor with a notice
  until you fix it.
- When the workspace switch is turned off, every open source-mode tab returns to live preview.

## Links between documents

Type `[[` to link a document, task, person, channel or event. `[[Doc#` lists that document's
headings and `[[Doc#^` its blocks; `[[#` and `[[#^` list the headings and blocks of the document
you are in, `[[@` people and `[[~` channels. `|` sets the text the link shows: `[[Roadmap|the plan]]`.

Links show the target's current title (and `Title › Heading` for a heading), so renaming a
document or a heading never breaks them. Hovering a document link previews the linked section.
A target you cannot open shows **Restricted item**. Clicking a link opens the document at the
heading or block; a link within the same document scrolls to it.

A link to a document that does not exist yet (`[[Not yet written]]`) is dimmed. In a document you
can edit, click it and choose **Create “Not yet written”**: audit links an existing document with
that title or alias if you can see one (nearest folder first), otherwise creates it next to the
current document, and then resolves every such link in the documents you can edit.

**Aliases**, set in the properties panel (comma-separated, up to 20), are other names a document
answers to: `[[Alias]]` finds it in the `[[` menu, the quick switcher and on import, and the link
keeps the document's real title.

## Tags

Docs and tasks share one tag space. Type `#` and a name (`#release`, nested as `#area/sub-tag`)
in a doc or a task description: it becomes a tag once you type a space or punctuation, and while
you type, tags already in use are offered (Enter or a click picks one). Tags are lowercase letters,
digits, `_` and `-`, with `/` between levels; a tag cannot be only digits. Click a tag to open it.

- **A doc** carries the `#tags` in its text and the tags of its `tags` property (a list in the
  properties panel; Markdown import reads front matter `tags` into it and export writes it back).
- **A task** carries its description's `#tags` and the tags in its **Tags** field, as one set:
  writing `#x` in the description adds `x`; deleting the description's last `#x` removes it;
  adding a tag in the field leaves the description alone; removing a tag in the field also turns
  its `#x` in the description into plain text. Comments, events and chat do not tag.
- **Tags** in the sidebar lists every tag with how many docs and tasks carry it (a parent counts
  its nested tags). Opening a tag lists every doc and task carrying it or a tag nested under it.
  Counts and lists include only what you can see: a tag used only on items hidden from you does
  not appear at all.
- `tag:area/sub` filters search, the quick switcher (`Ctrl/⌘ O`) and the task list and board
  search boxes; the list and board also have a tag filter, kept in saved filters.

### Embeds

Type `![[` (or choose **Embed doc or section** in the slash menu) to embed a document in another,
read-only. The picker lists documents, tasks, people, channels and events; `![[Doc#` lists that
document's headings and `![[Doc#^` its blocks, so you can embed one section (a heading and what
follows it up to the next heading of the same level) or one block. Tasks, events, people and
channels embed as cards, and an uploaded image (`![[photo.png]]` from an import) shows as the image.

An embed shows the target as it is now: when someone edits the target, every open embed of it
updates. The header opens the target at the embedded heading or block. Each reader sees only what
they may open: a document they cannot see, and one that does not exist or was deleted, both read
**Restricted item**. Embeds inside embeds render three levels deep, then show a link instead; a
document that embeds itself, directly or through another document, shows a notice rather than
repeating. Embeds and their targets appear in the backlinks panel. Chat shows an embed as a link.

## Organizing

The document tree shows nested documents. Reorder with move up and move down, nest or un-nest, or
drag and drop. The backlinks panel lists documents and tasks that link to the current document,
each once, with how it refers to it (for example "links, embeds") and the count per section.

## Comments

Select text and add a comment. Comments stay attached to that text as it changes. Replies are
threaded. You can resolve, reopen, edit or delete comments.

## Versions

Versions are numbered per document, with three kinds:

- **auto**: written when the AI applies an approved edit, and when stored updates are compacted.
- **named**: created explicitly with a label (1–120 characters).
- **restore**: written when you restore an older version.

Saving content alone does not create a version. Open the versions panel to compare a version with
the current text (line diff) and to restore it.

## Freshness review

A document can have a review interval of 1–3650 days in its settings. When the interval passes
since the last verification, the document is marked due and its owner receives a
"document review due" notification (at most once per interval). Select **Mark verified** to reset
the timer.

## Export

Export a document as Markdown or HTML from its menu. Markdown export is portable by default, for
Obsidian and other tools; `?mode=lossless` on the export URL keeps every link target and block id
so a re-import gives back the same document. Its aliases and properties are written as YAML front
matter, and a Markdown import reads them back; anything the import cannot carry over (an invalid
value, a link to something you cannot see) is listed after the import. See
[Markdown dialect](./markdown.md#front-matter) for the syntax.

## Obsidian vaults

**Import vault** (in the docs tree, or a folder's menu) takes an Obsidian vault `.zip` and imports
it in the background under that folder as one doc named after the vault: folders become docs,
notes become docs (a note named like its folder, `Folder/Folder.md` or `Folder.md` beside it, is
that folder's text), front matter becomes aliases, tags and typed properties, `#tags` tag the
docs, and attachments become files (each under the workspace upload limit, all under its storage
quota). Links (`[[Note]]`, `[[Note#Heading]]`, `[[Note#^block]]`, `![[embeds]]`, images and
relative Markdown links) resolve inside the vault first, as Obsidian does (a path, then a note's
name or title, then an alias; in a tie the note in the same folder, then the shortest path), then
against the docs you can see. A dialog shows progress and, at the end, a report: the counts, and
every link left unresolved or ambiguous and everything skipped (hidden `.obsidian/` files,
invalid front matter values). Limits: 5,000 notes, 20,000 entries, 1 GiB zipped and 2 GiB
unzipped, 32 folder levels. A zip with a path leaving the vault, or an entry that inflates past
its declared size, is refused whole and nothing is imported. The trail records the import as one
entry on the new doc with the counts.

**Export as vault** (a doc's menu, a project's docs, or the whole workspace) downloads a `.zip`
holding only the docs and files you can read: each doc a note, a doc with children a folder with
its own note inside, attachments under `attachments/`, front matter with its aliases and
properties, and links rewritten to the vault's notes. _Portable_ is for Obsidian; _lossless_ adds
`audit.id` (and `audit.title` when the file name differs) so importing it back gives the same docs.

## AI

With AI enabled for the workspace and the editor feature on, the document menu offers rewrite,
summarize, translate (English, Portuguese (Brazil), Spanish) and fix grammar. Results appear in a
dialog; nothing changes until you copy or apply them. **Link unlinked mentions** proposes turning
the mentions listed in the doc's unlinked-mentions section into links; see
[AI assistant](./assistant.md#one-shot-actions).

When the document upkeep feature is on, linked tasks, messages and events that change can produce
suggested text fixes as AI-tagged comments. The person who last edited the doc also gets each fix
as a proposal aimed at the block (paragraph, heading, list item) holding the quoted text, by its
block id. Approving it changes that block only; if the block was edited or deleted since, approval
answers that the paragraph changed and nothing is written. Once the edit is applied, its suggestion
comment is resolved.
