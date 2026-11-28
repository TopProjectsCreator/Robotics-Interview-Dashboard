---
name: Assistant board feature tools need six registration surfaces
description: Adding an assistant board tool requires name set, declarations, runner, frontend catalog, activity labels, and system prompt; board reads must expose ids with includeDetails.
---

The assistant originally could not see or write task-board subtasks, comments, or link attachments even though the board API and UI fully supported them. The fix was three focused tools (`edit_board_checklist`, `add_board_card_comment`, `add_board_card_link`) plus an `includeDetails` flag on `read_collaboration_artifact` that returns full descriptions, comments, attachments, and covers; subtasks are always returned.

**Why:** a tool declared only in the server runner is invisible to the model and to the settings UI, and a checklist read that truncates descriptions and omits subtasks leaves the model without the card/item ids needed for a safe read-modify-write. `ASSISTANT_ARTIFACT_TOOL_NAMES` is the single set used by the dispatcher allowlists (`robotics.ts` around 2404/2454/2617/3479), so adding a name there auto-covers execution — but not discovery or display.

**How to apply:** when adding an assistant tool, update all six surfaces: (1) `ASSISTANT_ARTIFACT_TOOL_NAMES`, (2) `ASSISTANT_ARTIFACT_TOOLS` declarations with explicit `required` fields, (3) `runAssistantArtifactTool` branch, (4) `components/assistantTools.ts` gear-menu catalog, (5) `App.tsx` `activityMeta` labels/icons, (6) `assistantPrompts.ts` guidance. Tell the model to read with `includeDetails=true` before touching subtasks or comments. Prefer dedicated ops over replacing an entire checklist so concurrent edits are not lost.
