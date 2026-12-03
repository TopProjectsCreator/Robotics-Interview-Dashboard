---
name: Puppeteer web verification harness
description: Headless Puppeteer checks for "link works + login + nothing fails" against an SPA over a tunnel.
---

To verify a web link end-to-end with Puppeteer (user spells it "putpeeter"), install `puppeteer` with `PUPPETEER_SKIP_DOWNLOAD=1` and drive an existing Chromium (here `/repl/tools/bin/chromium`, Chromium 155) via `executablePath`, launch args `--no-sandbox --disable-setuid-sandbox --disable-dev-shm-usage --disable-gpu`. Track `console` (error/warning), `pageerror`, `requestfailed`, and `response` status>=400; `page.goto(..., {waitUntil:'networkidle2'})` + short settle; `page.waitForNetworkIdle`. Also capture in-app success signals (URL after redirect, rendered shell text, `localStorage`, and an app-issued API 200) instead of assuming. Screenshot. Take a `mark` index into the response log to assert only post-action responses.

**Why:** "Nothing fails" needs console + network + page-error + app-level checks; SPAs emit expected 401s before login; my own raw `fetch` can 401 in apps that use bearer/localStorage auth; SSE aborts are noise (see `opencode-api-event-sse-abort`). `networkidle2`+settle is more reliable than `networkidle0`. Console-error counting must ignore the app's own expected pre-auth 401 logs or reset after reaching the login screen.

**How to apply:** Reset error trackers right before the action under test; scope `badResponses` to after the action; treat app-rendered content + app-issued 200s as ground truth. Don't require image viewing (model may not support it); rely on DOM text. Chromium may need `--no-sandbox` as root. Browser-level 401 console lines don't always imply app failure — check app state.
