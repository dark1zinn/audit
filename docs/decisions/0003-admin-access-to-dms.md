# 0003 — Admins read private channels, never DMs

Status: accepted · 2026-11-29 (in effect since 2.0.0)

## Context

The original plan let owners and admins read private channels **and** direct messages for
moderation, with every read recorded in the audit trail and members told about it in the app.

During the 2.0.0 review the admin read path (`GET /api/chat/admin/channels/:channelId` and its
`/messages`) turned out to serve DMs and group DMs as well, and the access review showed the titles
and participants of other people's DMs, private channels and personal calendars. The fixes in 2.0.0
closed both: DMs and group DMs answer NotFound on the admin path, before any trail entry is written,
and the access review and the trail listing show admins only what they can see themselves. The
2.0.0 changelog lists this as "admins no longer read DMs", which contradicted the plan. This record
settles it.

## Decision

- Owners and admins (capability `private.read`) can open any **private channel** read-only through
  the admin path. Every open is recorded as `admin.read_private` (with whether the reader is a
  member), and the page says so: "You are reading this private channel as an administrator. Access
  is logged."
- The members page lists a member's private channels for that path
  (`GET /api/chat/admin/members/:userId/channels`, recorded as `admin.private_channels_listed`): exactly
  the channels the path opens, archived ones included.
- **DMs and group DMs are never readable by owners or admins** unless they take part in them. The
  admin path answers NotFound for them, exactly like a missing channel, and the listing never
  includes them. A DM or group DM thread cannot become a doc either.
- Members are told in the app (notification settings, "Who can read what") that owners and admins
  can read private channels, that each read is recorded, and that they cannot read DMs.

The rule lives in `adminAccess` and `adminMemberChannels` in
`packages/application/src/chat/queries.ts`; `packages/application/test/chat.test.ts` covers both.

## Reasons

- DMs are personal conversations between people, not team spaces. Private channels are created for
  a group's work, so moderating them is part of running the workspace.
- It matches the rest of the personal sphere: admins do not see other people's personal calendars,
  and other people's personal activity (read state, saved messages, preferences, AI conversations)
  is kept out of the admin trail.
- Recording a read tells members afterwards that it happened; it does not undo it. Not reading DMs
  at all is the stronger promise, and it is easy to state.

## Consequences

- Abuse reported in a DM is handled by a participant sharing it (for example a screenshot or a
  quote), not by an admin opening the conversation.
- The rule governs the app, not the operator: DMs are stored in the database and its backups, so
  anyone with access to the server, the database or a backup can read them. The workspace export
  is filtered by what the exporting admin can see. See the [security model](../security.md).
- Changing this again needs a new decision record, and the code, the docs and the in-app notice
  must change together.
