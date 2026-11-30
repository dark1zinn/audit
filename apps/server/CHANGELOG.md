# @audit/server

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
