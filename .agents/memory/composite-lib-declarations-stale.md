---
name: Rebuild composite lib declarations before typechecking consumers
description: Dashboard typecheck reads lib/api-client-react/dist/*.d.ts, so generated-client edits need `tsc --build` before errors disappear.
---

When generated client types/hooks are added in `lib/api-client-react/src`, the dashboard's typecheck can still report "no exported member" even though the symbols exist in source.

**Why:** the dashboard references the composite project and resolves `@workspace/api-client-react` through `lib/api-client-react/dist/*.d.ts`. Those ignored declaration outputs can be stale after a concurrent commit or generated-file edit, so consumer typechecking sees the old exports.

**How to apply:** run `pnpm typecheck:libs` (or `tsc --build`) first, then the consumer typecheck. The repo-level `pnpm typecheck` already does this. Verify the rebuilt declaration actually contains the symbol (`grep -c Symbol lib/api-client-react/dist/generated/api.d.ts`) before blaming the source or editing generated files.
