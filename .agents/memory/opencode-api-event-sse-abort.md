---
name: OpenCode /api/event SSE aborts are benign
description: /api/event is a long-lived SSE stream; net::ERR_ABORTED after a 200 is reconnect/close noise, not a failure.
---

`GET /api/event` (`event.subscribe`, `text/event-stream`, `security: []` in OpenAPI) is a long-lived Server-Sent Events stream. Browsers report `net::ERR_ABORTED` (Puppeteer `requestfailed`) when it's aborted to reconnect or closed, typically after a `200`, often twice. It is not a failed request and no HTTP error/`badResponses`/console error accompanies it. `networkidle2` can still resolve because SSE doesn't block it. Also, reading an SSE body to completion (`await r.text()`) hangs forever; read one chunk with a reader + timeout and cancel.

**Why:** In headless verification, naive "any `requestfailed` = fail" checks fail on a healthy stream. A truly unauthenticated `/api/event` returns `401 UnauthorizedError`, which IS a real failure before login.

**How to apply:** Whitelist `/api/event` + `net::ERR_ABORTED` as benign (require a preceding 200); keep it visible in a separate `benignAborts` list. Count 4xx/5xx, page errors, console errors, and non-SSE `requestfailed` as real. Verify the stream separately: `response` 200 + `content-type: text/event-stream`, and optional first-chunk read.
