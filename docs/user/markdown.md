# Markdown dialect

audit documents are stored as an editor document (ProseMirror JSON, kept live in Yjs). Markdown is a
view of that document: importing Markdown builds the document, exporting writes it back. The dialect
is GFM plus Obsidian syntax, with one audit addition: HTML comments that carry ids.

There are two export modes:

- **Portable** (the default) is plain Markdown that Obsidian, GitHub and other tools read. Links are
  written as `[[Title]]` with the target's current title and heading text (a task's key), mentions
  as `@name`, and block ids only when something links to them. A link to something you cannot see
  keeps the title stored in the doc.
- **Lossless** adds `<!--audit:…-->` comments with every id. Importing lossless output gives back
  exactly the same document, and exporting that document again gives the same bytes.

`GET /api/docs/:docId/export/md?mode=portable|lossless` exports a doc; importing a Markdown file
(**New doc → Import**) reads both modes.

## Syntax

Each row lists the portable form and, where it differs, the lossless form. Every row survives an
export and import unchanged; property tests cover random documents over the whole schema.

| Element            | Editor node or mark                                                                                               | Portable                                                                                                                                                    | Lossless                                                                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Heading            | `heading` (level 1–6)                                                                                             | `## Title`                                                                                                                                                  | same                                                                                                                                        |
| Paragraph          | `paragraph`                                                                                                       | text, blank line between blocks                                                                                                                             | same                                                                                                                                        |
| Empty paragraph    | `paragraph` with no content                                                                                       | `<p></p>`                                                                                                                                                   | same                                                                                                                                        |
| Hard line break    | `hardBreak`                                                                                                       | `\` at the end of the line; `<br>` at the end of a paragraph, in headings and in table cells                                                                | same                                                                                                                                        |
| Bold, italic       | `bold`, `italic`                                                                                                  | `**bold**`, `*italic*` (`_italic_` is read too)                                                                                                             | same                                                                                                                                        |
| Strikethrough      | `strike`                                                                                                          | `~~text~~`                                                                                                                                                  | same                                                                                                                                        |
| Underline          | `underline`                                                                                                       | `<u>text</u>`                                                                                                                                               | same                                                                                                                                        |
| Highlight          | `highlight`                                                                                                       | `==text==`                                                                                                                                                  | same                                                                                                                                        |
| Inline code        | `code`                                                                                                            | `` `code` `` (longer fences when the code holds backticks)                                                                                                  | same                                                                                                                                        |
| Link               | `link`                                                                                                            | `[text](https://…)`, `[text](</path with spaces>)`                                                                                                          | same                                                                                                                                        |
| Autolink           | `link` whose text is its URL                                                                                      | `<https://…>`; bare `https://…` is read as a link                                                                                                           | same                                                                                                                                        |
| Bullet list        | `bulletList` / `listItem`                                                                                         | `- item`, nested items indented 2 spaces                                                                                                                    | same                                                                                                                                        |
| Ordered list       | `orderedList` (`start`)                                                                                           | `1. item`, nested items indented by the marker width (3 for `1. `)                                                                                          | same                                                                                                                                        |
| Task list          | `taskList` / `taskItem` (`checked`)                                                                               | `- [ ] open`, `- [x] done`                                                                                                                                  | same                                                                                                                                        |
| Quote              | `blockquote`                                                                                                      | `> text`                                                                                                                                                    | same                                                                                                                                        |
| Callout            | `callout` (`type`, `title`, `foldable`, `folded`)                                                                 | `> [!type] Title`; `> [!type]+ Title` foldable and open; `> [!type]- Title` folded                                                                          | same                                                                                                                                        |
| Table              | `table` (column `align`)                                                                                          | GFM table, `:---`, `:---:`, `---:` for alignment                                                                                                            | GFM table; merged cells, widths, several paragraphs in a cell or a table without a header row add `<!--audit:table:{…}-->` before the table |
| Code block         | `codeBlock` (`language`)                                                                                          | fenced, ` ```ts `; ` ```mermaid ` for diagrams                                                                                                              | same                                                                                                                                        |
| Divider            | `horizontalRule`                                                                                                  | `---` (`***` when it is the first block, so it is not read as front matter)                                                                                 | same                                                                                                                                        |
| Footnote reference | `footnoteRef` (`id`)                                                                                              | `[^id]`                                                                                                                                                     | same                                                                                                                                        |
| Footnotes          | `footnotes` → `footnote` (`id`)                                                                                   | `[^id]: text` at the end; more blocks indented 4 spaces                                                                                                     | same                                                                                                                                        |
| Inline math        | `mathInline` (`latex`)                                                                                            | `$x^2$`                                                                                                                                                     | same                                                                                                                                        |
| Display math       | `mathBlock` (`latex`)                                                                                             | `$$` lines around the TeX; `$$x$$` on one line is read too                                                                                                  | same                                                                                                                                        |
| Wikilink           | `wikilink`                                                                                                        | `[[Title]]`, `[[Title\|alias]]`, `[[Title#Heading]]`, `[[Title#^block-id]]`, `[[#Heading]]`, `[[#^block-id]]`, `[[ENG-142]]`, `[[@person]]`, `[[~channel]]` | the same text followed by `<!--audit:type:id#anchor-->`                                                                                     |
| Embed              | `embed`                                                                                                           | `![[Title]]`, `![[Title#Heading]]`, `![[Title#^block-id]]`, `![[file.png]]` on their own line                                                               | followed by `<!--audit:type:id#anchor-->`                                                                                                   |
| Tag                | `tag` (`path`)                                                                                                    | `#tag`, `#area/sub-tag`                                                                                                                                     | same                                                                                                                                        |
| Mention            | `mention`                                                                                                         | `@name` (read back as text)                                                                                                                                 | `[@name](audit:user/<id>)`                                                                                                                  |
| Task embed         | `taskEmbed`                                                                                                       | `[task:<id>]` on its own line                                                                                                                               | same                                                                                                                                        |
| Image              | `image` (stored files only)                                                                                       | `![alt](/files/<id> "title")`, `![alt\|300](…)` or `![alt\|300x200](…)` for the size                                                                        | same                                                                                                                                        |
| Attachment         | `fileAttachment`                                                                                                  | `[name](/files/<id>)` on its own line                                                                                                                       | followed by `<!--audit:file:<size>-->`                                                                                                      |
| Block id           | `id` on headings, paragraphs, quotes, list and task items, callouts, code blocks, tables, display math and embeds | `^id` at the end of the block, only for ids passed as linked                                                                                                | always written                                                                                                                              |

### Wikilinks

A wikilink stores the target's type and id, an optional anchor and alias, and the target's last
known title. The visible text is the title (or the alias in the editor), so a renamed doc never
breaks a link.

- `[[Title]]` links to a doc; `[[Title#Heading]]` to a heading; `[[Title#^id]]` to a block.
- `[[#Heading]]` and `[[#^id]]` link to a heading or block in the same doc, as in Obsidian. On
  import, save and approved AI edits they become links to the doc they sit in, with a heading's text
  replaced by its id when the heading has one. Portable export writes links into the exported doc
  this way.
- `[[ENG-142]]` (a task key) links to a task, `[[@name]]` to a person, `[[~name]]` to a channel,
  and a title with a file extension (`[[report.pdf]]`) to a file. A doc title starting with `@` or
  `~` is written with a backslash before it.
- Imported without the lossless comment, a wikilink is unresolved: it has no target id, and the
  anchor holds the heading text until links are resolved.
- The lossless comment is `<!--audit:` type `:` id `#` anchor `-->`. The id is empty for an
  unresolved link, and the anchor is URI-encoded and present only when the link has one. When the
  comment is present it decides the type, id and anchor; the visible text gives the title and alias.

### Block ids

Block ids are letters, digits and `-` (as in Obsidian), at most 64 characters. The doc editor gives
every heading and block a six-character id (`a1b2c3`) when it is created; a doc written before ids
existed gets them on its next edit. A split, pasted or duplicated block whose id is already taken
gets a new one, and ids never change after that, so heading and block links keep working when the
text changes.

- Headings and paragraphs end with ` ^id`. A list or task item's id ends its first line.
- In lossless mode, the id of an item's first paragraph (rare; the item's own id is the usual
  one) is written as `<!--audit:^id-->` before the item's ` ^id`.
- Quotes, callouts, code blocks, tables and display math take `^id` on its own line after the
  block, separated by a blank line.
- Embeds end with ` ^id` on the same line.

### Callouts

The type is kept as written, lowercased. Obsidian's types are `note`, `abstract`, `info`, `todo`,
`tip`, `success`, `question`, `warning`, `failure`, `danger`, `bug`, `example` and `quote`. Aliases
(`summary`, `tldr`, `hint`, `important`, `check`, `done`, `help`, `faq`, `caution`, `attention`,
`fail`, `missing`, `error`, `cite`) look like their type, and unknown types look like `note`. The
title is plain text, and an empty title means the default one.

## Escaping

Export escapes a character with a backslash wherever it would otherwise become syntax, and import
removes the escape. Each rule applies to text only, never to code.

| Character                   | Escaped when                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------ |
| `\` `` ` `` `*` `[` `]` `$` | always                                                                               |
| `_`                         | unless between two letters or digits (`snake_case` stays as it is)                   |
| `~` `=`                     | next to the same character (`~~`, `==` would be strike or highlight)                 |
| `<`                         | before a letter, `/`, `!` or `?`                                                     |
| `!`                         | before `[`                                                                           |
| `#`                         | before a letter, digit, `_`, `-` or `/` (so it is not a tag)                         |
| `^`                         | at the start of a word, or after `[`                                                 |
| `&`                         | before `#` or a letter (so it is not a character reference)                          |
| `:`                         | before `/` (so `https://` in text stays text)                                        |
| `>` `+` `-` `\|`            | at the start of a line                                                               |
| `#`                         | at the start of a line before a space, and in a trailing run at the end of a heading |
| `1.` `1)`                   | the `.` or `)` after a number at the start of a line                                 |

Other rules:

- Spaces and tabs at the start or end of a line, or just inside emphasis delimiters, are written as
  character references (`&#32;`, `&#9;`). Line breaks inside text are written as `&#10;`.
- An empty comment, `<!---->`, separates syntax that would otherwise join. Examples are a tag right
  after a word (`word<!---->#tag`), a digit right after inline math, emphasis that would not open or
  close under CommonMark's flanking rules, and a line that would start a code fence.
- In table cells, every `|` is written as `\|`, including the one in `[[Title\|alias]]`.

Import also reads the numeric character references `&#NN;` and `&#xHH;`, the named references
`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;` and `&nbsp;`, CommonMark soft line breaks (read as a
space), and two trailing spaces as a hard break. Other HTML comments are dropped.

## Front matter

A YAML block between `---` lines at the start of a file holds the doc's properties, not its body.
Export writes the doc's aliases, its `tags` property and its other typed properties there, and
import reads them back. The `parseFrontMatter` and `writeFrontMatter` helpers in
`@audit/editor/frontmatter` read and write the flat subset Obsidian uses:

| Key                 | Value                                                                                        |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `aliases` (`alias`) | list of other names for the doc                                                              |
| `tags` (`tag`)      | list of tag paths, without `#`: the doc's `tags` property, which tags the doc                |
| any other key       | a typed property: text, number, `true`/`false`, a date as `YYYY-MM-DD`, a list, or a link    |
| `audit.*`           | audit's own keys, written in lossless mode only (`audit.text`)                               |

Import infers each property's type from its value: `true`/`false` is a checkbox, a number a
number, `YYYY-MM-DD` a date, `"[[Title]]"` a link, a list a list, other text text. A link property
resolves to the doc with that title or alias the importer can see (nearest folder first); lossless
export adds `<!--audit:link:<id>-->` after the title, and import keeps that id when the importer
may read it. Lossless export also lists in `audit.text` the text properties that would otherwise
read back as a date or a link, so they stay text.

Nothing is dropped silently. The import answers with an issue for each value it could not carry
over: a property name that is not one (letters, digits, spaces, `_` and `-`, at most 64), an
invalid value (text over 2,000 characters, a list over 50 items or with an item over 200), an
empty value, more than 50 properties, an alias that is no valid title or repeats another, more
than 20 aliases, a tag that is no tag path, and a link property that names nothing the importer
can see (kept as text). An alias equal to the title is simply left out.

Lists can be written as block lists (`- item` lines) or flow lists (`[a, b]`). Nested maps and
multi-line strings are skipped. Values are quoted only when YAML would otherwise read them as
something else.

## Limits

- Imported Markdown can be at most as long as a stored document (1 MiB of text).
- Quotes, callouts, list items and footnotes nest at most 16 levels. Deeper markers stay text.
- Import takes time linear in the input.
- Marks on wikilinks, tags, math and mentions are not stored, so they are not written either.
- An ordered list's numbering style (`a.`, `i.`) is not part of the dialect.

## For developers

The dialect lives in `packages/editor` and is shared by the server and the web app.

| Module                      | Export                                                                                                                               | Purpose                                                                                                                                                                                                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@audit/editor/markdown`    | `markdownToJson(md, { keepFrontMatter? })`                                                                                           | Markdown to editor JSON. Front matter is skipped unless `keepFrontMatter` is set.                                                                                                                                                                                                                                                           |
|                             | `jsonToMarkdown(doc, { mode?, resolveTitle?, resolveAnchor?, blockIds?, docId? })`                                                   | Editor JSON to Markdown. `mode` is `"portable"` (default) or `"lossless"`. `resolveTitle({ targetType, targetId })` and `resolveAnchor({ targetType, targetId, anchor })` supply current titles and heading text for portable output, `blockIds` lists the ids portable output writes, and links to `docId` are written as same-note links. |
|                             | `MAX_NESTING`, and the types `MarkdownMode`, `MarkdownImportOptions`, `MarkdownExportOptions`, `LinkTarget`                          | Nesting cap and option types.                                                                                                                                                                                                                                                                                                               |
| `@audit/editor/frontmatter` | `parseFrontMatter(md)` → `{ data, body }`, `writeFrontMatter(data, body)`, `FrontMatterValue`                                        | The YAML front matter subset.                                                                                                                                                                                                                                                                                                               |
| `@audit/editor/links`       | `extractLinks(doc)`, `extractAnchors(doc)`, `mapLinks(doc, change)`, `linkTargetOf(node)`                                            | The wikilinks and embeds of a doc (the server stores them in `references`, unresolved ones by title) and its headings and blocks with ids (stored in `doc_anchors`).                                                                                                                                                                        |
| `@audit/editor/extensions`  | `extensions`, `Callout`, `Footnotes`, `Footnote`, `FootnoteRef`, `MathInline`, `MathBlock`, `Wikilink`, `Embed`, `Tag`, `BlockId`    | The shared schema. The web app adds node views only.                                                                                                                                                                                                                                                                                        |
|                             | `CALLOUT_TYPES`, `CALLOUT_ALIASES`, `calloutKind(type)`, `WIKILINK_TARGETS`, `BLOCK_ID_TYPES`                                        | Callout kinds, wikilink targets and the block types that carry an id.                                                                                                                                                                                                                                                                       |
| `@audit/editor/sanitize`    | `sanitizeRichDoc`, `isValidRichDoc`, `isSafeHref(href)`, `isTagPath(path)`, `BLOCK_ID`, `FOOTNOTE_ID`, `TAG_PATH`, `RICH_DOC_LIMITS` | Server-side validation of every node, mark and attribute.                                                                                                                                                                                                                                                                                   |
