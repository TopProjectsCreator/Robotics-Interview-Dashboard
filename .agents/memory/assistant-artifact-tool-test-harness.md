---
name: Functional tests for assistant artifact tools without a database
description: Mock @workspace/db plus objectStorage/realtime and drive runAssistantArtifactTool directly; BoardCard dates are Date objects and link attachments have no createdAt.
---

`assistantArtifactTools.test.mjs` only covered whiteboard helper functions, so tool wiring changes were invisible to tests. A focused test file can import `assistantArtifactTools.ts` directly if it registers a relative-import resolver and mocks three modules: `@workspace/db` (spread `dbMockExports()` then override `db` with a tiny `transaction`/`select`/`update` fake), `./objectStorage` (constructor runs at module scope), and `./realtime`. Then `runAssistantArtifactTool(name, args, displayName, allow, teamId)` can be exercised end-to-end.

**Why:** the test file loads with `node --experimental-transform-types --experimental-test-module-mocks`, and a bare import fails with `Directory import ... lib/db/src/schema is not supported` without the resolver. `initialBoardData()` has zero cards, so a card must first be created with `applyBoardOperation(..., "create_card", ...)`; otherwise `cards[0]` is undefined.

**How to apply:** generated `BoardCard` fields `createdAt`/`updatedAt` and `BoardCardComment.createdAt` are `Date` objects (not ISO strings), while `BoardCardLinkAttachment` has no `createdAt` field at all — assigning one triggers TS2353. Check `lib/api-zod/src/generated/types/` before writing board JSON by hand. Comments may come back in insertion order, so assert `some(...)` for a newly added comment rather than assuming index 0.
