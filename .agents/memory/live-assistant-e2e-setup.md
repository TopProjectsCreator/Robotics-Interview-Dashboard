---
name: Live assistant E2E test setup on the Replit dev URL
description: Vite serves source live, but the API runs a built dist bundle; rebuild/restart before testing, and use a disposable team for auth.
---

The `*.picard.replit.dev` workspace URL serves the frontend through Vite (source, HMR) but the API from `artifacts/api-server/dist/index.mjs`. Source-only changes do not affect assistant behavior until the API is rebuilt and its process restarted. The API process must be restarted manually (`node --env-file-if-exists=../../.env --enable-source-maps ./dist/index.mjs` with `PORT=8080` from the api-server dir); killing it does not auto-restart.

**Why:** an assistant share still showed the old tool-enumeration behavior after code fixes because the running bundle predated them.

**How to apply:** for end-to-end checks, `pnpm --filter @workspace/api-server run build`, restart the API process, then create a disposable team with `POST /api/auth/teams` (returns `token`, `teamId`, `interviewerId`). That token authorizes `/api/assistant/ask` and team cleanup. `DELETE /api/auth/teams/:teamId` needs a site owner, so temporarily set `is_site_owner = true` on the disposable account via `PRIMARY_DATABASE_URL` (Railway proxy, `ssl: false`) before deleting; team deletion cascades accounts and tiny URLs. Verify cleanup with direct SQL counts.
