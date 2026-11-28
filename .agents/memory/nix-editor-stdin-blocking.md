---
name: nix-editor blocks on stdin
description: Bare nix-editor waits for stdin instead of exiting; wrap it or supply an operation.
---

`nix-editor` is a stdin-driven stdio tool, not a normal one-shot CLI: with no operation flags it calls `read(0, ...)`, so running it bare in an interactive terminal hangs forever. With stdin closed or piped it exits immediately; `-g`, `-a`, `-r`, and `echo '{"op":"get"}' | nix-editor` all work.

**Why:** strace of a PTY run ends at a blocked `read(0, ...)`. PID 1 also starts `nix-editor --return-output` as a long-lived IDE service whose stdin pipe is intentionally held open; that process is not a stuck invocation and should not be killed as a "fix".

**How to apply:** Verify with `timeout 3 nix-editor </dev/null` (exits 0) versus a PTY-spawned bare run (blocks). To make interactive use safe, shadow it with `~/.local/bin/nix-editor` that redirects stdin from `/dev/null` only when there are no args and stdin is a TTY, then let `~/.profile` / workspace `.config/bashrc` put that directory first on PATH. Leave piped JSON and flag-based usage unchanged.
