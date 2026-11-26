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

const { combineProductivitySnapshots } = await import("./chatProductivityAggregation.ts");
const breakdown = {
  projectProgress: 5,
  planningCoordination: 6,
  focusDiscipline: 7,
};

function snapshot(score, createdAt) {
  return {
    score,
    summary: "A review.",
    activities: [{ activity: "Tested the robot.", assessment: "productive" }],
    breakdown: { ...breakdown, projectProgress: score },
    periodStart: new Date("2026-11-10T19:30:00.000Z"),
    periodEnd: new Date("2026-11-10T20:00:00.000Z"),
    createdAt: new Date(createdAt),
  };
}

test("combined score averages only selected conversations with a valid scored period", () => {
  const combined = combineProductivitySnapshots([
    { conversationName: "Team conversation", channelId: null, latest: snapshot(5, "2026-11-10T20:00:00.000Z") },
    { conversationName: "Drive team", channelId: "drive", latest: snapshot(6, "2026-11-10T20:00:01.000Z") },
    { conversationName: "Build", channelId: "build", latest: null },
    {
      conversationName: "Empty review",
      channelId: "empty",
      latest: { ...snapshot(10, "2026-11-10T20:00:02.000Z"), periodStart: null, periodEnd: null },
    },
  ]);

  assert.equal(combined?.score, 6);
  assert.equal(combined?.breakdown.projectProgress, 6);
  assert.equal(combined?.summary, "Mean score across 2 conversations with an available assessment. Conversations without a scored review are excluded.");
  assert.equal(combined?.activities.length, 2);
  assert.match(combined?.activities[0]?.activity ?? "", /^Team conversation:/);
  assert.equal(combined?.createdAt.toISOString(), "2026-11-10T20:00:01.000Z");
});

test("combined score is absent when selection has no scored reviews", () => {
  assert.equal(combineProductivitySnapshots([
    { conversationName: "Team conversation", channelId: null, latest: null },
  ]), null);
  assert.equal(combineProductivitySnapshots([]), null);
});
