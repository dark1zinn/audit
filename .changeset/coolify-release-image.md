---
"@audit/server": patch
---

The Coolify template (`deploy/coolify.yml`) now pulls the signed release image `ghcr.io/dark1zinn/audit:2` instead of building on the server; set `AUDIT_IMAGE_TAG` to pin a release. `deploy/coolify.build.yml` keeps the build-from-source setup.
