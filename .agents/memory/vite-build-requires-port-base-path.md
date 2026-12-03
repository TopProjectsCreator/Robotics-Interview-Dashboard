---
name: Vite build requires PORT and BASE_PATH
description: Every Vite package in this repo throws at config-load unless PORT and BASE_PATH env are set; use PORT=5173 BASE_PATH=/.
---

Any production `vite build` in this repo fails before transforming with `Error: PORT environment variable is required but was not provided.` (and `Invalid PORT value` if non-numeric) when `PORT` is unset, and mockup-sandbox/robotics-chat-tutorial throw similarly. Both `PORT` and `BASE_PATH` are required per `replit.md` ("The Vite build requires both `PORT` and `BASE_PATH`; managed workflows supply them automatically"). 

**Why:** Each artifact's `vite.config.ts` reads `process.env.PORT`/`BASE_PATH` at config-load and `throw`s if absent; managed Replit workflows normally inject them, so a bare shell `pnpm build` hits it. `start-servers.sh` exports `PORT=8080` (API) / `PORT=5173 BASE_PATH=/` (web); `replit.md` gives `PORT=5173 BASE_PATH=/ pnpm run build`. 

**How to apply:** Run `PORT=5173 BASE_PATH=/ pnpm build` (build never binds the port; any positive int works). Vite packages needing it in this repo: `artifacts/robotics-interview-dashboard`, `artifacts/mockup-sandbox`, `artifacts/robotics-chat-tutorial`. Not a code/type error; retry with env, no code change. Combine with `NODE_OPTIONS=--max-old-space-size=...` for the dashboard OOM (see [Dashboard build memory](dashboard-build-memory.md)).
