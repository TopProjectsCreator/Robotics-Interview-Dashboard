---
name: Local app can share production database
description: Set PRIMARY_DATABASE_URL to Railway proxy and ACTIVE_TEAM_DATABASE=primary in untracked .env; local reads/writes then hit prod.
---

A local API process does not need a clone to match production. `lib/db` uses `PRIMARY_DATABASE_URL || DATABASE_URL`, so setting `PRIMARY_DATABASE_URL=postgresql://postgres:...@roundhouse.proxy.rlwy.net:56522/railway?sslmode=disable` and `ACTIVE_TEAM_DATABASE=primary` in the gitignored `.env`, removing `DATABASE_URL`/`SECONDARY_DATABASE_URL`, and restarting the API makes local reads/writes go to the same prod Railway DB. No sync gap; also no safety gap — local test actions affect production.

**Why:** `.env` can be truncated to 0 bytes on sandbox restart; `DATABASE_URL` may point at a dead Supabase pooler tenant and `SECONDARY_DATABASE_URL` at unresolvable `db.<ref>.supabase.co`; `/api/healthz` still returns 200 because it doesn't query the DB. Production had 6992 `interview_chat_messages`; local effective DB couldn't read any. Build the prod URL from `.dev-secrets/cli-creds/railway_pg_vars.json` (`RAILWAY_TCP_PROXY_DOMAIN/PORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`), never print it.

**How to apply:** edit **environment variables, not code**. Set `PRIMARY_DATABASE_URL` and `ACTIVE_TEAM_DATABASE=primary`, clear `DATABASE_URL`/`SECONDARY_DATABASE_URL`, and restart the local API. `PRIMARY_DATABASE_URL` wins over `DATABASE_URL`. `node --env-file-if-exists=.env` does NOT override variables already in the process environment, and `start-servers.sh` additionally `source`s `.env`; environment variables have precedence over `.env`. Verify `select count(*) from interview_chat_messages` = prod count, an authenticated read returns 200, and a temporary write is visible in prod then cleaned up. `PGHOST/PGUSER/...` are not used unless `PRIMARY_DATABASE_URL`/`DATABASE_URL` are unset. No source-code changes are needed.
