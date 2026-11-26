import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier);
    } catch (error) {
      if (specifier.startsWith(".") && !specifier.endsWith(".ts") && !specifier.endsWith(".js")) {
        try {
          return nextResolve(`${specifier}.ts`, context);
        } catch {
          return nextResolve(`${specifier}/index.ts`, context);
        }
      }
      throw error;
    }
  },
});

const { parseProductivityChannelIds, resolveProductivitySelection } =
  await import("./chatProductivitySelection.ts");

test("channel selection query parsing supports empty, CSV, and repeated IDs safely", () => {
  assert.deepEqual(parseProductivityChannelIds(undefined), []);
  assert.deepEqual(parseProductivityChannelIds(""), []);
  assert.deepEqual(parseProductivityChannelIds("drive,build"), ["drive", "build"]);
  assert.deepEqual(parseProductivityChannelIds(["drive", "build"]), ["drive", "build"]);
  assert.equal(parseProductivityChannelIds("drive,,build"), null);
  assert.equal(parseProductivityChannelIds("drive,drive"), null);
  assert.equal(parseProductivityChannelIds(["drive", 4]), null);
});

test("selection includes only the requested shared and authorized channels", async () => {
  const selected = await resolveProductivitySelection(true, ["drive"], async (id) => ({
    channelId: id,
    name: "Drive team",
  }));

  assert.deepEqual(selected, [
    { scope: "shared", key: "team", name: "Team conversation", channelId: null },
    { scope: "channel", key: "drive", name: "Drive team", channelId: "drive" },
  ]);
});

test("one inaccessible channel rejects the entire productivity selection", async () => {
  const checked = [];
  const selected = await resolveProductivitySelection(false, ["drive", "private"], async (id) => {
    checked.push(id);
    return id === "drive"
      ? { channelId: id, name: "Drive team" }
      : { error: "You are not a member of this channel.", status: 403 };
  });

  assert.deepEqual(checked, ["drive", "private"]);
  assert.deepEqual(selected, { error: "You are not a member of this channel.", status: 403 });
});
