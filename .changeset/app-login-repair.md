---
"@audit/server": patch
---

A first boot no longer fails with "password authentication failed for user audit_app" when the Postgres init script didn't run (Coolify skipped it): `audit serve` and `audit migrate` give `audit_app` its login and the password from `DATABASE_URL` through the owner login, and the Coolify template creates the login with a bind mount Coolify supports.
