---
name: Treat interviews/tryouts as a legacy dashboard area
description: Assistant prompts must not default to interviews; only use applicant/interview tools on explicit requests or a full feature inventory.
---

The assistant's system prompt must frame interviews/tryouts as a **legacy** area, never as the workspace's main subject or a background assumption. Current areas (parts, CAD, code, boards/documents, chat, custom apps and other named feature tools) come first; the legacy interview/applicant tool list and workflow guidance come last and are marked legacy-only.

**Why:** the old prompt opened with tryouts and always included a large applicant-workflow section, so generic questions risked being answered as interview questions.

**How to apply:** in `assistantPrompts.ts`, keep the `LEGACY area of the dashboard` / `A generic request is never an interview request` lines, put current areas before the legacy area, and prefix the applicant workflow with `LEGACY AREA — Tryouts/interviews`. The scripted-mode override in `robotics.ts` must also say not to surface interview tools unless explicitly asked or asked for the full tool inventory. Test with a generic "What can you help me with?" answer: it should lead with current areas.
