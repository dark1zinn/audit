# Install on Coolify

The repository includes `deploy/coolify.yml`, a Docker Compose resource for Coolify. It runs the
published, signed release image `ghcr.io/dark1zinn/audit` and uses Coolify's generated `SERVICE_*`
values, so you do not manage secrets by hand. `deploy/coolify.build.yml` is the same resource built
from source; see [Build from source](#build-from-source).

## 1. Create the resource

1. In Coolify, create a **Docker Compose** resource from this repository.
2. Set the compose file path to `deploy/coolify.yml`.
3. Assign a domain to the `app` service. Coolify sets `SERVICE_URL_APP` from it.

## 2. Values Coolify generates

| Variable            | Source                                                           |
| ------------------- | ---------------------------------------------------------------- |
| `AUDIT_URL`         | `${SERVICE_URL_APP}` (the assigned domain, HTTPS)                |
| `AUDIT_SECRET_KEY`  | `${SERVICE_PASSWORD_64_AUDIT}` (64 generated characters)         |
| `POSTGRES_PASSWORD` | `${SERVICE_PASSWORD_POSTGRES}`                                   |
| `APP_DB_PASSWORD`   | `${SERVICE_PASSWORD_APPDB}` (the app database login `audit_app`) |

`LOG_LEVEL` defaults to `info`. To change it, set `LOG_LEVEL` in the resource environment.

The proxy reaches the app over Coolify's network, so by default the app is published only on a
random port on `127.0.0.1`: nothing is exposed and nothing can clash. To reach it directly on the
host, set `AUDIT_PORT` (for example `3000`) in the resource environment; it binds to `127.0.0.1`
unless you set `AUDIT_BIND` (for example `0.0.0.0`).

## 3. Deploy

Deploy the resource. The `app` service pulls `ghcr.io/dark1zinn/audit:2`, waits for the `postgres`
service to be healthy, and starts `audit serve`. The app health check calls `/readyz`.

Postgres creates the `audit_app` login from `APP_DB_PASSWORD` when its volume is first
initialized. If that did not happen (a volume created by an earlier template, or an init script the
platform skipped), `audit serve` gives `audit_app` its login and the password from `DATABASE_URL`
through the owner login at startup, and logs a warning saying so.

Open the assigned domain and complete setup as described in [Docker Compose install](/install/docker#3-build-and-start).

## Choose the image version

By default the resource runs the tag `2`, which always points at the newest 2.x.y release; redeploy
to pull it. To stay on one release, set `AUDIT_IMAGE_TAG` in the resource environment:

| `AUDIT_IMAGE_TAG` | Runs                                |
| ----------------- | ----------------------------------- |
| `2` (default)     | the newest 2.x.y release            |
| `2.0`             | the newest 2.0.x patch release      |
| `2.0.0`           | exactly 2.0.0; change it to upgrade |

Every release is listed on the [GitHub releases page](https://github.com/dark1zinn/audit/releases)
with its image digest and the command that verifies the image signature. Take a backup before
moving to a new minor or major version; see [backups and upgrades](/operations/backups-and-upgrades).

## Build from source

To run your own changes, or a commit that has no release, set the compose file path to
`deploy/coolify.build.yml` instead. It defines the same services, values, ports and volumes, but
the `app` service builds `deploy/Dockerfile` from the repository on every deploy, which runs the
web build and `bun build --compile` on the Coolify server: slower and memory-heavy.
`AUDIT_IMAGE_TAG` has no effect there. Switching between the two files keeps the `pgdata` and
`files` volumes.

## Notes

- Coolify terminates TLS. Keep `AUDIT_URL` on `https://`.
- If Coolify's proxy sets `x-forwarded-for` and you rely on client IPs for rate limits, set
  `TRUST_PROXY=true` in the resource environment. Leave it unset otherwise.
- Volumes `pgdata` and `files` persist across deploys. Use Coolify's backup features or
  `audit backup` for application-level backups; see [backups and upgrades](/operations/backups-and-upgrades).
