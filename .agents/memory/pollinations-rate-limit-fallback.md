---
name: Fall back to keyless Pollinations text on shared-provider rate limits
description: teamAssistantAI retries shared Kilo 429/402 through Pollinations Classic; BYOK providers never fall back.
---

The assistant's shared provider (Kilo/OpenRouter free) can return 429. `teamAssistantAI` now catches 429/402 for the shared credential only and retries through Pollinations' keyless OpenAI-compatible text endpoint at `https://text.pollinations.ai/openai` using model `openai-fast`. A 60-second "prefer fallback" window avoids paying for repeated rejected primary calls on every follow-up turn.

**Why:** users saw "assistant is busy" errors during Kilo free-tier rate limits even though a keyless fallback existed.

**How to apply:** BYOK provider failures must still surface — never fall back for a configured team provider. Verified by live probe: the keyless endpoint DOES emit OpenAI-style `tool_calls` and accepts `role: "tool"` result messages, so keep `tools`/`tool_choice` in the fallback request; only strip `stream_options`. NEVER retry a tool-bearing request without tools — throw `AssistantToolsUnavailableError` instead, because a text-only answer from an agent that believes it has tools is worse than an explicit error. On a tool-bearing shared-provider rate limit, first try one free tool-capable alternate model from the shared catalog; if it is also limited or absent, fall back to Pollinations with tools. Override via `POLLINATIONS_TEXT_BASE_URL`, `POLLINATIONS_TEXT_MODEL`, `POLLINATIONS_TEXT_API_KEY`. The client reuses the OpenAI SDK instance's constructor rather than adding a new dependency, so test mocks of `@workspace/integrations-openai-ai-server` only need `openai`.
