---
name: OpenCode web UI on a cloudflared tunnel
description: How to expose OpenCode's web UI on a cloudflared tunnel and log in; opencode web is not a command in v2.2.6.
---

OpenCode v2.2.6 has no `opencode web` subcommand (it errors `chdir ... -> 'web'`). The web UI is served by `opencode serve` (foreground, `--hostname`/`--port`, `--cors`) or the managed background service `opencode service` (default `http://127.0.0.1:49374`, `opencode service status`). Unauthenticated `/` returns 200 with the app shell; APIs return `401 {"_tag":"UnauthorizedError"}`; the app shows a **Connect to a server** login screen.

**Why:** The web UI is password-protected. Login is either a one-time **pairing link** `https://HOST/auth/connect/<token>` from `opencode pair [--url <external-base>]`, or **Use password** (Basic auth username `opencode`, password from `OPENCODE_PASSWORD` for `serve`, `opencode service set password`, or the generated one). `opencode pair` links work once and expire in 5 minutes; sessions last 30 days; changing the server password signs everyone out. `opencode pair --remote` uses OpenTunnel, NOT cloudflared. `opencode service get` returns `{}` — generated passwords aren't readable; don't `service set password` on a shared/already-running service or you'll sign yourself out.

**How to apply:** For cloudflared, keep the server on loopback and tunnel it: `cloudflared tunnel --url http://127.0.0.1:49374`, then `opencode pair --url https://<tunnel-domain>`. Tunnel the existing managed service instead of starting a second `opencode serve` on the same data dir (SQLite conflicts); don't change a shared service's password. Quick `trycloudflare.com` tunnels are ephemeral (new domain per restart) and require no Cloudflare account. Verify a fresh token, then generate a new one for handoff.
