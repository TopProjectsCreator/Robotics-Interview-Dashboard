---
name: OpenCode CI step swallows the real error
description: `set -euo pipefail` + redirecting `opencode run` stdout hides the actual failure; capture stderr + `type:"error"` events.
---

The `opencode run --format json` CI step failed with a bare `##[error]Process completed with exit code 1.` and no cause, because `set -euo pipefail` aborts the instant `opencode` exits non-zero, `stream.jsonl` is redirected to a file and never inspected, and no `--print-logs` is passed. opencode reports session failure both as exit code 1 and as a `{"type":"error","error":{...}}` NDJSON event (e.g. `APIError`/`FreeUsageLimitError` 429, `data.message`), none of which was printed.

**Why:** Verified locally with a stubbed `opencode` exiting 1 + emitting an error event — `jq` never ran and nothing surfaced. Confirmed `@opencode/cli@2.4.1` works without OPENCODE_API_KEY (free big-pickle) and that npm skipping its postinstall is harmless.

**How to apply:** `set +e` around the call, capture `2> err`, print stderr + `jq`-extracted `error` events, `jq ... || : > file` for robustness, then re-check exit code after diagnostics; pipe `--print-logs --log-level warn`. Likely root cause in CI is free-tier 429; add `OPENCODE_API_KEY` then.
