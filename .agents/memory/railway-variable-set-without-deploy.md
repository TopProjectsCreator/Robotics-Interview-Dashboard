---
name: Set Railway secrets via stdin without deploying
description: Use railway variable set KEY --stdin --skip-deploys and pipe values from CLI JSON so secrets never appear in commands or output.
---

Setting Railway variables can trigger a deploy, and the list/JSON commands print raw secret values. Use stdin with deploys skipped when changing credentials.

**Why:** on 2026-11-29 bucket credentials had to be copied into the app service. `railway variables --kv` and `--json` print raw values, `--set KEY=VALUE` embeds secrets in the command string, and a plain set would deploy the older prod code before the storage change was ready.

**How to apply:** pipe `railway bucket credentials --bucket <name> --json` into a node script that, for each key, spawns `railway variable set KEY --stdin --service <service> --skip-deploys --json` with the value as child stdin. Print only the key name and ok/FAILED. Mirror the same values into the untracked `.env` so local and prod use the identical bucket.
