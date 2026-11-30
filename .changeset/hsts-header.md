---
"@audit/server": patch
---

Responses now carry `Strict-Transport-Security: max-age=31536000; includeSubDomains` when `AUDIT_URL` starts with `https://` (never on plain HTTP). Set `HSTS=false` when your reverse proxy already sets it, or when a subdomain must stay reachable over plain HTTP.
