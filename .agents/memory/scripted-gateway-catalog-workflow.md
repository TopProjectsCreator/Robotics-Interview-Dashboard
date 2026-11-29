---
name: Scripted gateway must make tool discovery and output visible
description: In scripted mode the model only sees returned values; teach return/catalog patterns and resolve unawaited tool promises.
---

`execute_workspace_tools` runs JS in a VM and only surfaces the script's returned value. A script that calls `tools.catalog()` or a tool without returning shows `null`, which makes the model claim the gateway is broken or hallucinate a tool list.

**Why:** observed live when asked to "make a document listing all your tools" — the model printed to undefined `print`, inlined 344 names into a >8 KB script, forgot `await`, and produced an empty document.

**How to apply:** the gateway defines `tools.catalog()` (names), `tools.catalogMarkdown()` (ready-to-paste markdown with short descriptions), `print()`/console capture returned when the script returns nothing, and resolves Promise values found in returned objects/arrays. `MAX_SCRIPT_CHARS` is 32 KB. Prompts/descriptions must explicitly say to `return` values and give the short document pattern: `const doc = await tools.create_document(...); await tools.edit_document({documentId:doc.documentId,mode:'append',content:tools.catalogMarkdown()});`. Verify document content by decoding `yState` with `Y.applyUpdate` and `doc.getXmlFragment('default').toString()`.
