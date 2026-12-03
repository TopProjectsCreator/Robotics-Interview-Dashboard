---
name: OpenCode pairing token is base64url
description: Pairing tokens contain '-' and '_'; truncated extraction shows "expired or was already used"; verify app-level auth, not a cookie name.
---

`opencode pair` tokens are base64url, so they can contain `-` and `_`, and length varies. Extracting with `grep -oE '...[A-Za-z0-9]+'` silently truncates the token; the web UI then shows **"This pairing link expired or was already used. Run opencode pair to get a new one."** Use `[A-Za-z0-9_-]+` (and `[^[:space:]]+`, not `[^ ]+`, for greedy-host matching). Consumed/expired tokens are one-shot; generate a fresh `opencode pair` per test.

**Why:** OpenCode v2.2.6 web UI has two login modes that leave different session state. Direct navigation to `/auth/connect/<token>` sets an httpOnly `opencode_session` cookie; the in-UI **Pairing link + Connect** paste flow instead calls `GET /auth/connect/<token>` (200), then `/api/info` (200) and `/api/event` (200), and stores `opencode.global.dat:server` in **localStorage** with a per-session `password`, sending Basic auth itself. A raw `fetch('/api/info', {credentials:'include'})` can return 401 in the localStorage mode even though the app is logged in. Verifying a hardcoded cookie name produces false negatives.

**How to apply:** Verify login at app level: `/auth/connect/*`→200, app-issued `/api/info`→200, `/api/event`→200, left `Connect to a server`, app shell rendered, no 4xx-after-login. Expected 401s on `/api/info`+`/api/event` before pairing on the unauthenticated screen are not failures. Expect `net::ERR_ABORTED` on `/api/event` (SSE; see separate note).
