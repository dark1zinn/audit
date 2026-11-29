# audit

A free, open-source (Apache 2.0), self-hostable team platform: kanban boards, channels and threads,
live co-edited docs and calendars in one workspace, where every item can link to every other.

- **One install, one workspace** for teams of 5–200 people: one container plus PostgreSQL behind
  one domain.
- **Fine-grained permissions** with project-scoped teams, and every change recorded in a
  tamper-evident audit log.
- **Optional AI** that uses your own provider keys, acts with the requesting user's permissions and
  never writes without approval.

## Status

Version 2.0. What changed in each release, with upgrade notes, is in
[`apps/server/CHANGELOG.md`](apps/server/CHANGELOG.md).

## Features

- **Projects and boards**: kanban and list views, subtasks, relations, labels, filters, saved views
  and bulk actions.
- **Docs**: live co-editing, templates, Markdown import and export, comments anchored to text,
  versions and backlinks.
- **Chat**: public and private channels, DMs and group DMs, threads, pins, and messages turned into
  tasks.
- **Calendars**: personal and project calendars, recurrence, attendees with RSVP, reminders, `.ics`
  import and export, and iCal feeds.
- **Inbox and search**: notifications by push and email with quiet hours; a command palette and
  full-text search across everything you can see.
- **Administration**: roles and teams, two-factor authentication and passkeys, a hash-chained audit
  trail, retention, backups and restore.
- **AI assistant** (off by default): summaries, drafts and triage with OpenAI, Anthropic, Google,
  OpenRouter or any OpenAI-compatible provider.
- English, Spanish and Brazilian Portuguese.

| Board                                       | Docs                                              |
| ------------------------------------------- | ------------------------------------------------- |
| ![Board](docs/assets/screenshots/board.png) | ![Docs editor](docs/assets/screenshots/docs.png)  |
| **Chat**                                    | **Calendar**                                      |
| ![Chat](docs/assets/screenshots/chat.png)   | ![Calendar](docs/assets/screenshots/calendar.png) |

## Quick start with Docker Compose

```sh
git clone https://github.com/dark1zinn/audit.git
cd audit
cat > deploy/.env <<EOF
AUDIT_URL=https://audit.example.com
AUDIT_SECRET_KEY=$(openssl rand -base64 48)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
APP_DB_PASSWORD=$(openssl rand -hex 24)
EOF
docker compose -f deploy/compose.yml up --build -d
docker compose -f deploy/compose.yml exec app cat /data/setup-link
```

Open the setup link to create the owner account. Put an HTTPS reverse proxy in front of port 3000;
keep `AUDIT_SECRET_KEY` safe, as backups cannot be restored usefully without it. The full guide is
[Install with Docker Compose](docs/install/docker.md); to deploy on Coolify, see
[Install with Coolify](docs/install/coolify.md).

## Documentation

The documentation lives in [`docs/`](docs/index.md): installation, configuration, operations, the
admin console, user guides, the security model, the API reference and the
[decision records](docs/decisions/). A hosted docs site is not published yet.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) to run audit locally, the checks to run and the conventions.
Report security issues as described in the [security model](docs/security.md#reporting).

## Licence

Apache License 2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
