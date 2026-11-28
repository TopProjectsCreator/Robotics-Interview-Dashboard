import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test, { mock } from "node:test";

import { dbMockExports } from "./testDbExports.mjs";
import { applyBoardOperation, initialBoardData } from "./boardOperations.ts";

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

const created = applyBoardOperation(initialBoardData(), {
  operation: "create_card",
  card: { title: "Assemble drivetrain", columnId: "backlog" },
}, "Alex");
assert.equal(created.ok, true);

const board = {
  id: "assistant-board-fixture",
  teamId: "default",
  title: "Season plan",
  data: JSON.stringify(created.data),
  conversationScope: "shared",
  conversationPeer: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

const db = {
  transaction(callback) {
    return callback(this);
  },
  select() {
    const query = {
      from() { return this; },
      where() { return this; },
      limit() { return this; },
      for() { return this; },
      then(resolve, reject) { return Promise.resolve([board]).then(resolve, reject); },
    };
    return query;
  },
  update() {
    const query = {
      set(values) {
        Object.assign(board, values);
        return this;
      },
      where() { return this; },
      returning() { return Promise.resolve([{ title: board.title }]); },
      then(resolve, reject) { return Promise.resolve([board]).then(resolve, reject); },
    };
    return query;
  },
};

mock.module("@workspace/db", {
  namedExports: { ...dbMockExports(), db, DEFAULT_TEAM_ID: "default" },
});
mock.module("./objectStorage", { namedExports: { ObjectStorageService: class {} } });
mock.module("./realtime", { namedExports: { pushRealtimeHint() {} } });

const {
  ASSISTANT_ARTIFACT_TOOLS,
  ASSISTANT_ARTIFACT_TOOL_NAMES,
  runAssistantArtifactTool,
} = await import("./assistantArtifactTools.ts");

const allow = () => true;
const readBoard = () => JSON.parse(board.data);
const firstCardId = () => readBoard().cards[0].id;

function run(name, args) {
  return runAssistantArtifactTool(name, args, "Alex", allow, "default");
}

function result(outcome) {
  const parsed = JSON.parse(outcome.content);
  assert.equal(parsed.ok, true, outcome.content);
  return parsed;
}

test("board subtask, comment, and link tools are declared and registered", () => {
  for (const name of ["edit_board_checklist", "add_board_card_comment", "add_board_card_link"]) {
    assert.ok(ASSISTANT_ARTIFACT_TOOL_NAMES.has(name), `${name} missing from the artifact tool name set`);
  }
  const declarations = new Map(ASSISTANT_ARTIFACT_TOOLS.map((tool) => [tool.function.name, tool]));
  const checklist = declarations.get("edit_board_checklist");
  assert.deepEqual(checklist.function.parameters.required, ["boardId", "cardId", "operation"]);
  assert.deepEqual(
    checklist.function.parameters.properties.operation.enum,
    ["add", "update", "remove"],
  );
  assert.deepEqual(declarations.get("add_board_card_comment").function.parameters.required, ["boardId", "cardId", "text"]);
  assert.deepEqual(declarations.get("add_board_card_link").function.parameters.required, ["boardId", "cardId", "label", "url"]);
  assert.ok(declarations.get("edit_board").function.parameters.properties.operation.properties.card.properties.checklist);
  assert.ok(declarations.get("edit_board").function.parameters.properties.operation.properties.cardPatch.properties.checklist);
  assert.ok(declarations.get("read_collaboration_artifact").function.parameters.properties.includeDetails);
});

test("assistant can add, toggle, and remove card subtasks without dropping other fields", async () => {
  const cardId = firstCardId();
  result(await run("edit_board_checklist", {
    boardId: board.id, cardId, operation: "add", title: "Check encoder direction", completed: false,
  }));
  let card = readBoard().cards.find((item) => item.id === cardId);
  assert.equal(card.checklist.length, 1);
  const itemId = card.checklist[0].id;
  assert.equal(card.checklist[0].title, "Check encoder direction");

  result(await run("edit_board_checklist", {
    boardId: board.id, cardId, operation: "update", itemId, completed: true,
  }));
  card = readBoard().cards.find((item) => item.id === cardId);
  assert.equal(card.checklist[0].completed, true);
  assert.equal(card.checklist[0].title, "Check encoder direction");

  result(await run("edit_board_checklist", {
    boardId: board.id, cardId, operation: "remove", itemId,
  }));
  card = readBoard().cards.find((item) => item.id === cardId);
  assert.equal(card.checklist.length, 0);
});

test("assistant can post a card comment and attach a validated web link", async () => {
  const cardId = firstCardId();
  result(await run("add_board_card_comment", {
    boardId: board.id, cardId, text: "Battery pack is ready for the next run.",
  }));
  result(await run("add_board_card_link", {
    boardId: board.id, cardId, label: "Build spec", url: "https://example.com/spec",
  }));
  const card = readBoard().cards.find((item) => item.id === cardId);
  assert.equal(card.comments.length, 1);
  assert.equal(card.comments[0].author, "AI assistant");
  assert.equal(card.comments[0].text, "Battery pack is ready for the next run.");
  assert.equal(card.attachments.length, 1);
  assert.equal(card.attachments[0].type, "link");
  assert.equal(card.attachments[0].url, "https://example.com/spec");
  assert.equal(card.attachments[0].label, "Build spec");

  const unsafe = await run("add_board_card_link", {
    boardId: board.id, cardId, label: "Bad", url: "javascript:alert(1)",
  });
  assert.match(unsafe.content, /http or https/);
  assert.equal(readBoard().cards.find((item) => item.id === cardId).attachments.length, 1);
});

test("board reads expose subtasks and optional details", async () => {
  const cardId = firstCardId();
  await run("edit_board_checklist", {
    boardId: board.id, cardId, operation: "add", title: "Visible subtask", completed: true,
  });
  await run("add_board_card_comment", { boardId: board.id, cardId, text: "Visible note" });

  const plain = JSON.parse((await run("read_collaboration_artifact", { artifactId: board.id })).content);
  assert.equal(plain.cards[0].checklist[0].title, "Visible subtask");
  assert.equal("comments" in plain.cards[0], false);

  const detailed = JSON.parse((await run("read_collaboration_artifact", {
    artifactId: board.id, includeDetails: true,
  })).content);
  assert.equal(detailed.cards[0].checklist[0].completed, true);
  assert.ok(detailed.cards[0].comments.some((comment) => comment.text === "Visible note"));
  assert.deepEqual(detailed.cards[0].attachments, readBoard().cards[0].attachments);
});

test("the frontend catalog, activity labels, and system prompt mention the new board tools", () => {
  const catalog = readFileSync(
    new URL("../../../robotics-interview-dashboard/src/components/assistantTools.ts", import.meta.url),
    "utf8",
  );
  const app = readFileSync(
    new URL("../../../robotics-interview-dashboard/src/App.tsx", import.meta.url),
    "utf8",
  );
  const prompt = readFileSync(new URL("./assistantPrompts.ts", import.meta.url), "utf8");
  for (const name of ["edit_board_checklist", "add_board_card_comment", "add_board_card_link"]) {
    assert.ok(catalog.includes(`name: "${name}"`), `${name} missing from the frontend tool catalog`);
    assert.ok(app.includes(`tool === "${name}"`), `${name} missing from activity labels`);
    assert.ok(prompt.includes(name), `${name} missing from the system prompt`);
  }
});
