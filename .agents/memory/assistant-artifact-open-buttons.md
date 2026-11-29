---
name: Assistant-created artifacts need an open button in the answer
description: Append a deterministic [[artifact:kind:id|title]] token to assistant answers; the renderer turns it into a clickable open link.
---

When the assistant creates a board/document/spreadsheet/whiteboard/calendar, the answer must include a clickable way to open it — not just the id.

**Why:** the model typically answers with a bare id, which the admin cannot use. Tool results reach the model but not the user verbatim, and the custom markdown renderer only supports http(s)/mailto//api/storage links.

**How to apply:** in `runAssistantTools`, detect `create_*` artifact results, collect `[[artifact:<kind>:<id>|<title>]]` into `imageMarkdown` (which every answer path already appends), dedupe it, and propagate tokens from nested script runs. In `App.tsx` `renderInlineMarkdown`, recognize that token and render an `Open <title>` link to `/chat?artifact=<kind>:<id>`; `InterviewChatPanel` reads `?artifact=` and calls `openMentionedObject`, which opens the existing modals. Accumulate tokens across tool rounds and append once at final save (per-round `answer` assignments get overwritten by follow-up completions).
