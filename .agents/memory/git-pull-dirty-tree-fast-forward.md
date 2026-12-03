---
name: Pull with dirty tree fast-forwards when files don't overlap
description: git pull succeeds with uncommitted changes when incoming commits don't touch locally-modified files; check overlap first, stash if unsure.
---

`git pull --no-rebase origin main` with a dirty working tree does a **fast-forward** (or merge) without touching your uncommitted edits as long as no incoming commit modifies a file you have locally modified. Git only aborts with "Your local changes to the following files would be overwritten by merge" when incoming changes collide with local edits. There are no merge conflicts when the changed-file sets are disjoint; `git diff --check` afterwards confirms no conflict markers.

**Why:** Local `main` was behind `origin/main` by 2 while three files were modified and ten were untracked; incoming commits touched only `README.md`, `artifacts/api-server/...`, and `artifacts/robotics-interview-dashboard/...` — disjoint from local edits — so the pull fast-forwarded `0b3d0113..10ee4f0f` cleanly and local changes survived.

**How to apply:** Before pulling on a dirty tree, compare `git diff --name-only main origin/main` (incoming) with `git diff --name-only` (local). If disjoint, pull directly. If overlapping or unsure, `git stash push` (tracked; untracked don't block), pull, `git stash pop`, then resolve. Verify with `git status -sb` and `git diff --check`. Untracked files are never blocked unless the remote adds a file with the same name.
