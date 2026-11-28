---
name: Scope typecheck failures in a multi-agent worktree
description: A red repo-wide typecheck does not mean your change broke it; confirm with git status and grep the error filenames before reverting anything.
---

This repo often has uncommitted or unpushed commits from other agents (e.g. productivity/channel work) while you edit unrelated files. During the board-tool work, both API and dashboard typechecks failed, but every error was in `routes/robotics.ts` or `ChatProductivityMeter.tsx`/`ProductivityHistoryPanel.tsx` from those commits; `git status --short` showed only my own files modified.

**Why:** reverting or "fixing" those errors would overwrite another agent's in-progress work, and reporting a red typecheck as your own regression is misleading. One committed test mock also failed (`assistantToolExposure.test.mjs` missing `getWorkspaceVisualTools`) with no local modification to either file.

**How to apply:** run the full typecheck, filter errors to the files you touched, and check `git status --short <paths>` for each failing file. Scope functional verification to focused test files you control, and report unrelated failures separately instead of changing them. Only push/deploy after the user explicitly authorizes it.
