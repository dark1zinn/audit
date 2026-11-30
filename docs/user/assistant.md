# AI assistant

AI is **off** until an admin enables it, then turns on features one by one. A user can use AI only
if their workspace role is in the allowed roles (default: owner, admin, member; guests are excluded)
and a default provider is configured.

When AI is enabled, text needed for each request is sent to the provider the admin configured. See
[security model](/security#ai-data-handling).

## Assistant panel

The panel holds conversations (50 per page). The assistant answers in your language and can look up
information through read tools:

- search the workspace (documents are searched section by section, cut at headings; answers cite
  the section they used as a `[[Doc#Heading]]` link that opens at that heading)
- list your tasks, get a task, get a document
- list calendar events
- say who you are

Read tools return only what you could see yourself. If you later lose access to an item a past
result was about, that result is hidden in the conversation and is no longer sent to the model.

Each reply can use up to six model steps.

## Changes need your approval

Write tools never change data directly. They create a **proposal**:

- create or update a task, move a task, assign a task
- create a document, propose a document edit
- create a calendar event
- link entities, draft a message

Proposals appear as pending. Approve to run the change with your permissions, or reject it.
Proposals expire after 24 hours. You receive an inbox notification when a proposal is created.

Two tools can be approved automatically if you add them to **Auto-approve tools** in your
preferences: `link_entities` and `draft_message`. All other tools always need your approval.

## Links the assistant writes

The assistant writes its replies, task descriptions, messages and document edits in the
[Markdown dialect](./markdown.md), linking items as `[[Doc title]]`, `[[Doc title#Heading]]`,
`[[ENG-142]]`, `[[@Person]]` or `[[~channel]]`. The server resolves each name among what you can
see (docs: same folder first, then the project, then the workspace), so a link always points at a
real item. A name that matches nothing you can see, or several equally close items, stays an
unresolved link; an id the model wrote itself is kept only when you can see that item. Approving a
document edit checks the links again with your permissions.

## One-shot actions

- **Docs**: rewrite, summarize, translate, fix grammar. Output is text you can copy. **Link unlinked
  mentions** finds other docs you can see and edit that name the doc (its title or an alias) in
  plain text, lets the model drop the ones that mean something else, and proposes each remaining
  one as a link. Approving a proposal links the first mention in that doc, exactly as the doc's
  unlinked-mentions section does, and checks that you may still edit it. Docs you cannot see are
  never read or sent to the model.
- **Chat**: summarize a channel (last 40 messages); draft a reply, which is placed in the composer
  without sending.
- **Board**: backlog triage (suggested moves as proposals), summarize a column, break down a task
  into subtasks.
- **Calendar**: suggest an agenda, summarize the week.

## Digest

Each project may opt in to a weekly digest. It is posted to the project's public channel on Monday
at 09:00 UTC, covering the last seven days, and is marked as generated.

## Usage budget

Admins can set a monthly token budget. When it is used up, AI calls are refused until the next
month. Each call reserves its estimated prompt size before it starts, so calls running at the same
time cannot together go past the budget. A reply you stop, or that fails part-way, still counts the
prompt and what was streamed so far.
