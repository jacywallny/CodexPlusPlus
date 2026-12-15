import assert from "node:assert/strict";
import test from "node:test";
import { modelFamilies } from "./model-efforts.ts";

test("native menu groups 20 labels into eight families without merging orchestrators", () => {
  const ids = ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Claude Opus 5.5", "Claude Sonnet 5.5"]
    .flatMap((name, i) => (i === 0 || i === 2 ? ["High", "XHigh", "Medium", "Low"] : ["High", "Medium", "Low"])
      .map(level => name + " (" + level + ")"))
    .concat(["Orchestrator (Neon)", "Orchestrator (Carbon)", "Orchestrator (Argon)"]);
  const families = modelFamilies(ids);
  assert.equal(families.length, 8);
  assert.deepEqual(families[0].members.map(member => member.level), ["low","medium","high","xhigh"]);
  assert.deepEqual(families.flatMap(group => group.members.map(m => m.id)).sort(), ids.sort());
});

test("separate tiered, sonar, bare IDs and sparse variants stay addressable", () => {
  const ids = ["gemini-4-hydrogen-high", "gemini-4-hydrogen-tiered-high", "gemini-4-hydrogen",
    "gemini-4-hydrogen-low", "gemini-4-hydrogen-sonar", "other-high", "other-low"];
  const groups = modelFamilies([...ids, ids[0]]);
  assert.equal(groups.length, 5);
  assert.deepEqual(groups[0].members.map(member => member.id), [ids[2], ids[3], ids[0]]);
  assert.deepEqual(groups.flatMap(g => g.members.map(m => m.id)).sort(), ids.sort());
});
