import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mock, test } from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !specifier.endsWith(".ts") && !specifier.endsWith(".js")) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

let activeProvider;
let sharedCalls = 0;
let sharedRateLimited = false;
let rateLimitedModels = new Set();
let sharedModels = [];
const sharedRequests = [];
let pollinationCalls = 0;
const pollinationRequests = [];
let pollinationRejectsTools = false;
let catalogModels = [];
let adapterError;
const adapterCalls = [];
const model = {
  id: "byok-model",
  name: "BYOK model",
  contextLength: 32000,
  inputModalities: ["text"],
  outputModalities: ["text"],
  toolCalling: true,
  reasoning: false,
};
const defaultClient = {
  chat: {
    completions: {
      async create(request) {
        sharedCalls += 1;
        sharedModels.push(request.model);
        sharedRequests.push(request);
        if (sharedRateLimited || rateLimitedModels.has(request.model)) {
          throw Object.assign(new Error("rate limited"), { status: 429 });
        }
        return { choices: [{ message: { content: "server default" } }], request };
      },
    },
  },
};
class FakeOpenAI {
  constructor(options) { this.options = options; }
  get chat() {
    return { completions: { create: async (request) => {
      pollinationCalls += 1;
      pollinationRequests.push(request);
      if (pollinationRejectsTools && Array.isArray(request.tools) && request.tools.length > 0) {
        throw Object.assign(new Error("tools not supported"), { status: 422 });
      }
      return { choices: [{ message: { content: "pollinations fallback" } }], request };
    } } };
  }
}
Object.defineProperty(defaultClient, "constructor", { value: FakeOpenAI, configurable: true });
mock.module("@workspace/integrations-openai-ai-server", {
  namedExports: { openai: defaultClient },
});
mock.module("./assistantProviderConfiguration", {
  namedExports: {
    getTeamAssistantProvider: async (teamId) => activeProvider?.teamId === teamId ? activeProvider : undefined,
  },
});
mock.module("./assistantProviderSecurity", {
  namedExports: { validateCompatibleEndpoint: async (url) => url },
});
mock.module("./assistantProviderAdapters", {
  namedExports: {
    invokeAssistantProvider: async (...args) => {
      adapterCalls.push(args);
      if (adapterError) throw adapterError;
      throw new Error("Configured provider is unavailable");
    },
  },
});
mock.module("./assistantModel", {
  namedExports: {
    listAssistantProviderModels: async () => catalogModels,
    isFreeAssistantCatalogModel: (model) => model.isFree === true,
  },
});

const { teamAssistantAI, resetAssistantFallbackForTests, AssistantToolsUnavailableError } = await import("./teamAssistantAi.ts");

test("teams without an opt-in configuration retain the server provider, while BYOK errors never fall back", async () => {
  resetAssistantFallbackForTests();
  activeProvider = undefined;
  sharedCalls = 0;
  adapterCalls.length = 0;
  const defaultResponse = await teamAssistantAI("team-default").chat.completions.create({
    model: "server-model",
    messages: [{ role: "user", content: "hello" }],
  });
  assert.equal(defaultResponse.choices[0].message.content, "server default");
  assert.equal(sharedCalls, 1);
  assert.equal(adapterCalls.length, 0);

  activeProvider = {
    teamId: "team-byok",
    providerId: "anthropic",
    providerName: "Anthropic",
    modelId: "byok-model",
    protocol: "anthropic-messages",
    apiKey: "not-returned",
    model,
  };
  await assert.rejects(
    teamAssistantAI("team-byok").chat.completions.create({
      model: "caller-selected-model",
      messages: [{ role: "user", content: "hello" }],
    }),
    /Configured provider is unavailable/,
  );
  assert.equal(sharedCalls, 1);
  assert.equal(adapterCalls.length, 1);
  assert.equal(adapterCalls[0][0].teamId, "team-byok");
  assert.equal(adapterCalls[0][2].model, "byok-model");
  assert.equal(adapterCalls[0][2].messages[0].content, "hello");
});

test("BYOK provider failures are surfaced without any fallback", async () => {
  resetAssistantFallbackForTests();
  activeProvider = {
    teamId: "team-byok",
    providerId: "anthropic",
    providerName: "Anthropic",
    modelId: "byok-model",
    protocol: "anthropic-messages",
    apiKey: "not-returned",
    model,
  };
  adapterError = Object.assign(new Error("BYOK rate limited"), { status: 429 });
  adapterCalls.length = 0;
  sharedCalls = 0;
  pollinationCalls = 0;
  await assert.rejects(
    teamAssistantAI("team-byok").chat.completions.create({
      model: "byok-model",
      messages: [{ role: "user", content: "hello" }],
      tools: [{ type: "function", function: { name: "some_tool", parameters: {} } }],
    }),
    /BYOK rate limited/,
  );
  assert.equal(adapterCalls.length, 1);
  assert.equal(sharedCalls, 0);
  assert.equal(pollinationCalls, 0);
  adapterError = undefined;
  activeProvider = undefined;
});

test("tool-bearing shared-provider rate limits retry a tool-capable catalog model, never Pollinations", async () => {
  resetAssistantFallbackForTests();
  activeProvider = undefined;
  rateLimitedModels = new Set(["server-model"]);
  sharedCalls = 0;
  sharedModels.length = 0;
  sharedRequests.length = 0;
  pollinationCalls = 0;
  catalogModels = [
    { id: "server-model", isFree: true, supported_parameters: ["tools"] },
    { id: "text-only", isFree: true, supported_parameters: [] },
    { id: "paid-tools", isFree: false, supported_parameters: ["tools"] },
    { id: "tool-alternate", isFree: true, supported_parameters: ["tools"] },
  ];
  const tools = [{ type: "function", function: { name: "read_settings", parameters: {} } }];
  const response = await teamAssistantAI("team-tool-fallback").chat.completions.create({
    model: "server-model",
    messages: [{ role: "user", content: "what is my theme?" }],
    tools,
    tool_choice: "auto",
    stream: true,
  });
  assert.equal(response.choices[0].message.content, "server default");
  assert.equal(sharedCalls, 2);
  assert.deepEqual(sharedModels, ["server-model", "tool-alternate"]);
  assert.equal(pollinationCalls, 0);
  assert.deepEqual(sharedRequests[1].tools, tools);
  assert.equal(sharedRequests[1].tool_choice, "auto");
  assert.equal(sharedRequests[1].stream_options.include_usage, true);
  rateLimitedModels = new Set();
});

test("tool-free shared-provider rate limits still fall back to keyless Pollinations text", async () => {
  resetAssistantFallbackForTests();
  activeProvider = undefined;
  sharedRateLimited = true;
  sharedCalls = 0;
  pollinationCalls = 0;
  pollinationRequests.length = 0;
  pollinationRejectsTools = false;
  const response = await teamAssistantAI("team-fallback").chat.completions.create({
    model: "server-model",
    messages: [{ role: "user", content: "hello" }],
  });
  assert.equal(response.choices[0].message.content, "pollinations fallback");
  assert.equal(sharedCalls, 1);
  assert.equal(pollinationCalls, 1);
  assert.equal("tools" in response.request, false, "the text fallback has no tools to strip");
  assert.equal(response.request.model, "openai-fast");
  sharedRateLimited = false;
});
test("a rejected tool-bearing fallback throws AssistantToolsUnavailableError and never retries without tools", async () => {
  resetAssistantFallbackForTests();
  activeProvider = undefined;
  rateLimitedModels = new Set(["server-model"]);
  sharedCalls = 0;
  pollinationCalls = 0;
  pollinationRequests.length = 0;
  pollinationRejectsTools = true;
  catalogModels = [
    { id: "server-model", isFree: true, supported_parameters: ["tools"] },
    { id: "text-only", isFree: true, supported_parameters: [] },
  ];
  const tools = [{ type: "function", function: { name: "read_settings", parameters: {} } }];
  await assert.rejects(
    teamAssistantAI("team-no-tool-fallback").chat.completions.create({
      model: "server-model",
      messages: [{ role: "user", content: "read my settings" }],
      tools,
      tool_choice: "auto",
    }),
    AssistantToolsUnavailableError,
  );
  assert.equal(sharedCalls, 1);
  assert.equal(pollinationCalls, 1, "a rejected tool-bearing fallback must not be retried without tools");
  assert.equal(pollinationRequests.length, 1);
  assert.deepEqual(pollinationRequests[0].tools, tools);
  assert.equal(pollinationRequests[0].tool_choice, "auto");
  pollinationRejectsTools = false;
  rateLimitedModels = new Set();
});

