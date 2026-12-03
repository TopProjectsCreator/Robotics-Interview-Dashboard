---
name: OpenCode CI real findings vs runner stream
description: Proven non-429 defects in the v2 GitHub port + honest limit on proving runner session-failed cause.
---

The "Run opencode failed" in CI was NOT 429/free-quota (checked opencode.db session_v2 token counts + idle outcomes). Proven separately: (1) `set -euo pipefail` silently aborts on `opencode` exit 1 before diagnostics; (2) attachments were scanned on the trigger `userPrompt` only, not issue/PR body + comments; (3) `.opencode/` is gitignored/untracked yet committed `opencode.jsonc` points `instructions` at `.opencode/instructions/memory-filing.md` absent in CI (opencode tolerates missing, exit 0); (4) my local repo's committed-then-untracked `.opencode/plugins/auto-background.ts` (shell→background, subagent→background) is NOT present on the runner. But opencode session `failed→exit1` root in the runner can't be proven without `$RUNNER_TEMP/stream.jsonl`, which wasn't printed/artifacted. My local clean-worktree v2.4.1 repro of issue #27 exits 0 and just runs long doing web research. Not a model/key/npm-postinstall issue.

**How to apply:** capture stderr + `type:"error"` + full stream + idle + upload artifact, `--print-logs --log-level debug --thinking`; scan attachments on trigger+context; don't commit to test.
