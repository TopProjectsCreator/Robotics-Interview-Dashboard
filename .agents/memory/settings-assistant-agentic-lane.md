---
name: Settings assistant runs on the main agent engine
description: The settings bot must reuse /assistant's streaming engine with a server-enforced settings tool scope, not a separate narrow agent.
---

The Settings assistant now runs through `POST /api/assistant/ask/stream` with `scope: "settings"`; the old `runSettingsAgent` lane is retired.

**Why:** The separate settings agent had only three tools over 16 hard-coded settings, a 6-round cap, no token streaming or conversation persistence, and could not answer "what is the current theme". Users perceived it as doing nothing. A settings lane needs the same tool loop, streaming, model picker, history and activity pills as the main assistant.

**How to apply:** Keep the scope allowlist in `artifacts/api-server/src/lib/assistantSettingsScope.ts` and apply it at declarations, the script catalog and the dispatch set — a client-supplied `disabledTools` list is never sufficient. Force `toolExposure: "direct"`. Inject the browser-local snapshot as prompt context and use `update_local_setting` for reversible personal prefs; require signed HMAC confirmation for team-wide, identity and destructive writes (including member password/role edits). When adding a settings endpoint, add its operation name to the allowlist and update the allowlist test.
