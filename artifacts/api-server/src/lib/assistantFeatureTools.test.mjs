import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ASSISTANT_FEATURE_TOOL_NAMES,
  featureToolDeclarations,
  listFeatureOperations,
  parseFeatureOperationsFromSpec,
  runAssistantFeatureTool,
} from "./assistantFeatureTools.ts";

const operations = listFeatureOperations();
const declarations = featureToolDeclarations();

function find(name) {
  const operation = operations.find((item) => item.name === name);
  assert.ok(operation, `${name} missing from the generated catalog`);
  return operation;
}

test("every dashboard JSON endpoint becomes a concrete named tool", () => {
  assert.ok(operations.length > 200, `expected broad coverage, got ${operations.length}`);
  assert.equal(new Set(operations.map((item) => item.name)).size, operations.length, "tool names must be unique");
  for (const [name, method, path] of [
    ["create_tiny_url", "POST", "/tiny-urls"],
    ["create_chat_poll", "POST", "/queue/chat/{messageId}/poll"],
    ["vote_chat_poll", "POST", "/queue/chat/{messageId}/poll/vote"],
    ["create_team_assessment", "POST", "/team-assessments"],
    ["publish_team_assessment", "POST", "/team-assessments/{assessmentId}/publish"],
    ["create_feature_request", "POST", "/feature-requests"],
    ["create_scheduled_chat", "POST", "/queue/chat/scheduled"],
    ["create_dashboard_chart", "POST", "/dashboard/charts"],
    ["create_assistant_skill", "POST", "/assistant/skills"],
    ["create_team_role", "POST", "/auth/roles"],
  ]) {
    const operation = find(name);
    assert.equal(operation.method, method, name);
    assert.equal(operation.path, path, name);
  }
  assert.ok(ASSISTANT_FEATURE_TOOL_NAMES.has("create_tiny_url"));
  assert.ok(declarations.some((item) => item.function.name === "create_tiny_url"));
});

test("recursive, infra, and binary endpoints are not exposed", () => {
  assert.ok(!ASSISTANT_FEATURE_TOOL_NAMES.has("ask_assistant"));
  for (const operation of operations) {
    assert.ok(!operation.path.startsWith("/platform"), operation.path);
    assert.ok(!operation.path.startsWith("/health"), operation.path);
    assert.ok(!operation.path.startsWith("/objects"), operation.path);
    assert.ok(!["/assistant/ask", "/assistant/ask/stream"].includes(operation.path), operation.path);
  }
});

test("body schemas carry the real request fields", () => {
  const tinyUrl = find("create_tiny_url");
  assert.deepEqual(tinyUrl.body.required, ["alias", "targetUrl"]);
  assert.equal(tinyUrl.body.properties.alias.type, "string");
  assert.equal(tinyUrl.body.properties.targetUrl.maxLength, 2048);
  const poll = find("create_chat_poll");
  assert.equal(poll.body.properties.options.type, "array");
  assert.equal(poll.body.properties.options.items.type, "string");
  assert.ok(poll.body.properties.options.minItems >= 2);
});

test("runner binds the endpoint, validates inputs, and returns the route result", async () => {
  const seen = [];
  const call = async (request) => {
    seen.push(request);
    return { status: 201, contentType: "application/json", text: JSON.stringify({ alias: "build", url: "https://example.com/build" }) };
  };
  const outcome = await runAssistantFeatureTool("create_tiny_url", {
    alias: "build",
    input: { alias: "build", targetUrl: "example.com/build" },
  }, call);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    method: "POST",
    path: "/tiny-urls",
    query: {},
    body: { alias: "build", targetUrl: "example.com/build" },
  });
  const parsed = JSON.parse(outcome.content);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, 201);
  assert.equal(parsed.result.alias, "build");
  assert.equal(outcome.activity.tool, "create_tiny_url");
});

test("runner substitutes path parameters and query parameters", async () => {
  const seen = [];
  const call = async (request) => {
    seen.push(request);
    return { status: 200, contentType: "application/json", text: "{}" };
  };
  await runAssistantFeatureTool("vote_chat_poll", {
    messageId: "msg-123",
    input: { optionIndex: 2 },
  }, call, { displayName: "Alex" });
  assert.equal(seen[0].path, "/queue/chat/msg-123/poll/vote");
  assert.deepEqual(seen[0].body, { optionIndex: 2 });

  await runAssistantFeatureTool("get_chat_productivity_history", {
    scope: "shared",
    range: "7d",
  }, call);
  assert.equal(seen[1].path, "/queue/chat/productivity/history");
  assert.deepEqual(seen[1].query, { scope: "shared", range: "7d" });
});

test("runner rejects bad input without calling the route", async () => {
  let called = 0;
  const call = async () => { called += 1; return { status: 200, contentType: "application/json", text: "{}" }; };
  const missing = await runAssistantFeatureTool("create_tiny_url", { alias: "build", input: { alias: "build" } }, call);
  assert.match(missing.content, /targetUrl is required/);
  const traversal = await runAssistantFeatureTool("vote_chat_poll", { messageId: "../admin", input: { optionIndex: 0 } }, call);
  assert.match(traversal.content, /single id or name/);
  assert.equal(called, 0);
});

test("runner fills the author from the signed-in display name", async () => {
  const seen = [];
  const call = async (request) => {
    seen.push(request);
    return { status: 200, contentType: "application/json", text: "{}" };
  };
  await runAssistantFeatureTool("toggle_chat_reaction", {
    messageId: "msg-1",
    input: { emoji: ":rover:" },
  }, call, { displayName: "Alex" });
  assert.equal(seen[0].body.author, "Alex");
});

test("runner redacts secrets from route responses", async () => {
  const call = async () => ({
    status: 200,
    contentType: "application/json",
    text: JSON.stringify({ ok: true, apiKey: "secret-123", nested: { password: "hunter2" } }),
  });
  const outcome = await runAssistantFeatureTool("create_tiny_url", {
    alias: "build", input: { alias: "build", targetUrl: "https://example.com" },
  }, call);
  assert.ok(!outcome.content.includes("secret-123"));
  assert.ok(!outcome.content.includes("hunter2"));
  assert.match(outcome.content, /\[redacted\]/);
});

test("settings checkboxes and activity labels cover every generated tool", () => {
  const catalog = readFileSync(
    new URL("../../../robotics-interview-dashboard/src/components/assistantTools.ts", import.meta.url),
    "utf8",
  );
  const generatedCatalog = readFileSync(
    new URL("../../../robotics-interview-dashboard/src/components/assistantGeneratedTools.ts", import.meta.url),
    "utf8",
  );
  const activity = readFileSync(
    new URL("../../../robotics-interview-dashboard/src/components/assistantGeneratedActivity.ts", import.meta.url),
    "utf8",
  );
  const staticNames = new Set([...catalog.matchAll(/name: "([a-z0-9_]+)"/g)].map((match) => match[1]));
  const checkboxNames = new Set([...generatedCatalog.matchAll(/name: "([a-z0-9_]+)"/g)].map((match) => match[1]));
  const activityNames = new Set([...activity.matchAll(/^ {2}"([a-z0-9_]+)":/gm)].map((match) => match[1]));
  for (const declaration of declarations) {
    const name = declaration.function.name;
    if (staticNames.has(name)) continue;
    assert.ok(checkboxNames.has(name), `${name} missing from settings checkboxes`);
    assert.ok(activityNames.has(name), `${name} missing from activity labels`);
  }
  assert.equal(checkboxNames.size, activityNames.size);
});

test("team memory OpenAPI endpoints use dedicated intent-checked assistant tools", () => {
  const spec = readFileSync(new URL("../../../../lib/api-spec/openapi.yaml", import.meta.url), "utf8");
  for (const operationId of [
    "listAssistantTeamMemory",
    "createAssistantTeamMemory",
    "updateAssistantTeamMemory",
    "deleteAssistantTeamMemory",
  ]) assert.ok(spec.includes(`operationId: ${operationId}`), `${operationId} must exist in the API contract`);
  for (const operationName of [
    "list_assistant_team_memory",
    "create_assistant_team_memory",
    "update_assistant_team_memory",
    "delete_assistant_team_memory",
  ]) assert.ok(!declarations.some((item) => item.function.name === operationName), `${operationName} must not expose generic memory CRUD`);
  const routeSource = readFileSync(new URL("../routes/robotics.ts", import.meta.url), "utf8");
  assert.ok(routeSource.includes("requireAssistantTeamMemoryCoordinator"));
  const toolSource = readFileSync(new URL("./assistantWorkspaceTools.ts", import.meta.url), "utf8");
  assert.ok(toolSource.includes("hasExplicitTeamMemoryIntent"));
  const settings = readFileSync(new URL("../../../robotics-interview-dashboard/src/components/assistantTools.ts", import.meta.url), "utf8");
  const activity = readFileSync(new URL("../../../robotics-interview-dashboard/src/App.tsx", import.meta.url), "utf8");
  for (const dedicatedTool of ["list_team_memory", "remember_team_memory", "forget_team_memory"]) {
    assert.ok(settings.includes(`name: "${dedicatedTool}"`), `${dedicatedTool} must have a coordinator setting`);
    assert.ok(activity.includes(`tool === "${dedicatedTool}"`), `${dedicatedTool} needs an activity label`);
  }
});

test("embedded catalog stays in sync with the OpenAPI spec", () => {
  const parsed = parseFeatureOperationsFromSpec();
  assert.equal(parsed.length, operations.length, "regenerate the embedded catalog after spec changes");
  for (const entry of parsed) {
    const embedded = operations.find((item) => item.name === entry.name);
    assert.ok(embedded, `${entry.name} missing from the embedded catalog`);
    assert.equal(embedded.method, entry.method, entry.name);
    assert.equal(embedded.path, entry.path, entry.name);
  }
});

test("scripted mode exposes only the gateway tool", () => {
  const routeSource = readFileSync(new URL("../routes/robotics.ts", import.meta.url), "utf8");
  assert.match(routeSource, /if \(toolExposure === "execute"\) \{[\s\S]{0,240}?activeTools = gateway \? \[gateway\] : \[\];/);
  assert.match(routeSource, /Tool exposure for this session is scripted/);
  const workspaceSource = readFileSync(new URL("./assistantWorkspaceTools.ts", import.meta.url), "utf8");
  assert.match(workspaceSource, /The only tool exposed to you in this mode is this gateway/);
  assert.match(workspaceSource, /Never try to call the individual tool names directly/);
});

test("assistant-created artifacts get an open button in the answer", () => {
  const routeSource = readFileSync(new URL("../routes/robotics.ts", import.meta.url), "utf8");
  assert.match(routeSource, /imageMarkdowns\.push\(`\[\[artifact:\$\{createdKind\}/);
  const appSource = readFileSync(
    new URL("../../../robotics-interview-dashboard/src/App.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(appSource.includes("artifact:(?:board|document|spreadsheet|whiteboard|calendar)"), "artifact open tokens must be rendered");
  assert.match(appSource, /assistant-open-artifact-/);
  assert.match(appSource, /new URLSearchParams\(window\.location\.search\)\.get\("artifact"\)/);
});
