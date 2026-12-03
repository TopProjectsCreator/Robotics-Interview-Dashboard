---
name: git skip-worktree to keep tracked file but ignore changes
description: For a generated tracked file whose local edits keep dirtying the tree, use `git update-index --skip-worktree`, NOT `.gitignore` + `git rm --cached`.
---

To keep `artifacts/mockup-sandbox/src/.generated/mockup-components.ts` **in the repo + on disk** but have git **ignore local changes** (e.g. generated order keeps changing), run `git update-index --skip-worktree <file>`. 

**Why:** `.gitignore` has **no effect on already-tracked files**, and `git rm --cached` would **untrack** it (user: "we want that file still there"). skip-worktree keeps it tracked + present but stops reporting worktree modifications (`git status` clean; `git ls-files -v` shows `S`). (Alternative `--assume-unchanged`, but skip-worktree is stronger + persistent.) Caveat: if a `git pull`/checkout updates that file upstream, skip-worktree can keep your local version / need `--no-skip-worktree` to sync. 

**How to apply:** `git update-index --skip-worktree artifacts/mockup-sandbox/src/.generated/mockup-components.ts`. Verify `git ls-files -v` → `S`, file exists, not in `git status`. To undo: `git update-index --no-skip-worktree <file>`. (Do NOT use gitignore; NOT untrack.) Separately, `git pull` is safe with uncommitted changes when incoming commits don't overlap (see git-pull-dirty-tree-fast-forward.md); here `origin/main == main`, pull = "Already up to date."
