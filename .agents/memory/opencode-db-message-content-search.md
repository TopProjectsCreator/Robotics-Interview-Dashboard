---
name: OpenCode DB message-content search
description: Search session text in session_message.data, not session_part; match on raw JSON.
---

When grepping an OpenCode session for content (e.g. finding which session touched a file like `.github/workflows/opencode.yml`), scan `session_message.data`, not `session_part`. Session titles live in `session_v2.title`.

**Why:** In this DB `session_part` holds ordered parts but carries no searchable text — `SELECT COUNT(*) FROM session_part WHERE data LIKE '%opencode%'` returns 0 while `session_message` has dozens of `%opencode.yml%` hits. Full-text `LIKE` on `session_message.data` is the reliable filter. JSON shape differs by message type: `type='user'` stores text at `$.text`; `type='assistant'` stores a `$.content` array of `{type:text|tool|reasoning}`; `type='synthetic'` shell results store `$.text`. `sqlite3 -readonly` keeps it safe; don't edit the live DB.

**How to apply:** `SELECT s.id, s.title FROM session_message m JOIN session_v2 s ON s.id=m.session_id WHERE m.data LIKE '%<needle>%' GROUP BY s.id`. Symptom: a content query against `session_part` returns nothing even though `session_message` clearly contains the term. When searching for a PRIOR session, exclude your current session id (`AND s.id<>'<current>'`) — your own question (and any `@file` attachment) is stored as a `user` message and will match your own keywords. Example: the `.github/workflows/opencode.yml` v1→v2 port happened in session titled `opencode release notes update` (`ses_df411b651ffe2H1BSyG1bBiNmh`), user asked "tell me the exact yml file you would do if i must move to v2". Existing related memories: `opencode-db-compaction-history.md`, `opencode-v2-github-port-gh-token.md`.
