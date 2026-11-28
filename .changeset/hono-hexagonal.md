---
"@audit/server": minor
---

The server now runs on Hono with a layered architecture (domain, contracts, application, infrastructure, presentation). The API contract and the web client are unchanged.

- Typed errors answer their real status (401, 403, 404, 409, 422, 429) instead of 500.
- Writes honour an `Idempotency-Key` header.
- Upload limits apply to chunked uploads, JSON bodies are capped at 16 MiB (413 above), `/rpc` without a WebSocket upgrade answers 426, and shutdown waits at most 10 s for open requests.
- Many access fixes: admins no longer read DMs, nobody learns of items they cannot see, deleted docs close their co-editing sessions, and removing someone from a channel, team or project ends their live access.
- The audit trail records the subject and the changes of every write, refuses rows without a hash, and shows people only entries about what they can see.
- Only the owner manages admins. With email configured, password-reset links are always emailed; without it, only the owner can create one.
- DMs and thread replies notify by default. A migration sets existing DM members to "notify on all" and reopens archived DMs.
- Pending invites stop working once their creator can no longer invite.
- `.ics` imports take at most 1,000 events and 1,000 excluded dates, and a file with an untitled event is refused.
- Private channel names may repeat; public and project channel names stay unique.
- Markdown import runs in linear time, document states over 8 MiB are refused, and restores or AI edits no longer duplicate text in open tabs.
