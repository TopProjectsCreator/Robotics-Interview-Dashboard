---
name: Never strip tools in a provider fallback
description: A keyless/plain-text fallback must not be used for tool-bearing requests; guard it or surface a typed error.
---

Fallback model clients must never silently remove `tools`/`tool_choice` from a request.

**Why:** The shared-provider 429/402 fallback to Pollinations deleted tool definitions. Tool-calling agents then received plain-text completions, made zero tool calls, and confidently answered "I can't change that" — the exact symptom of a settings bot that "can't do anything" and is "extremely dumb" with basic questions.

**How to apply:** In `teamAssistantAi.ts`, gate the text-only fallback on requests with no tools; for tool-bearing requests try one tool-capable alternate model or throw `AssistantToolsUnavailableError`. Stream routes must surface that message in the SSE error frame instead of a generic 503. Recheck this whenever adding a provider fallback.
