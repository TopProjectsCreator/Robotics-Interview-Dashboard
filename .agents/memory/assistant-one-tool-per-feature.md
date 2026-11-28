---
name: Assistant coverage uses one named tool per feature, never a generic API tool
description: User rejected a call_workspace_api bridge; each dashboard capability must be its own concrete named tool with a fixed endpoint.
---

When expanding `/assistant` coverage, do not expose a generic "call the workspace API" tool that takes a method and path. The user explicitly rejected that. Generate/declare one concrete tool per capability instead (e.g. `create_tiny_url`, `create_chat_poll`, `create_team_assessment`, `create_scheduled_chat`), each with a baked-in method/path and tight argument schema.

**Why:** a generic bridge gives the model arbitrary reach and no explicit affordance per feature, while named tools make capabilities discoverable and individually disableable in the settings checkboxes. It also lets the scripted (beta) `execute_workspace_tools` mode carry hundreds of tools without flooding the direct-mode model context.

**Default:** tool exposure is scripted (`execute_workspace_tools`) for new users; direct mode is an explicit opt-in in Assistant settings. In scripted mode the provider must receive **only** the gateway tool — no individual tools alongside it — including the mcpOnly/automation path, and `tool_choice` must not force a tool that is not in that list. The gateway description should tell the model to discover tools via `tools.catalog()`/`tools.help(name)` rather than listing hundreds of names it might try to call directly. The generic system prompt also names many tools for workflow context; without an explicit override placed **last** among system messages, the model enumerates those names as if callable and complains they are "disabled". Both client and server must send `toolExposure` explicitly on assistant requests once the default is not "direct", otherwise an explicit direct choice falls back to the server default.

**How to apply:** derive the tool catalog from `lib/api-spec/openapi.yaml` operationIds, but keep the endpoint fixed inside each tool implementation. Bind calls to the verified account's session and live DB instance so the route's own role gates still decide authorization. Skip recursive `/assistant/ask`, infra, and multipart-only operations. Keep the frontend `ASSISTANT_GENERATED_TOOL_GROUPS` and `GENERATED_ACTIVITY_LABELS` generated from the same catalog so every checkbox and activity pill exists.
