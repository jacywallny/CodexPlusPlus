import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { agentPayload, routingPayload, trayAgents } from "./gateway-scope.ts";
import type { GatewayPayload } from "./gateway-model.ts";

const group = (provider: string, weight: number) => ({
  id: "same", name: "shared", customized: true,
  members: [{ model: provider + "/shared", weight }],
});
const payload = {
  gateway: { bindings: { agy: { poolExclude: ["removed"] } } },
  agents: [{ agent: "codex", enabled: true }, { agent: "claude", enabled: false },
    { agent: "grok", enabled: false }, { agent: "agy", enabled: true }],
  pool: ["codex", "agy", "removed"].map(id => ({
    id, poolOwner: id === "codex" ? "codex" : "agy", models: ["shared"],
  })),
  groups: [group("global", 10)],
  routeViews: {
    agy: { autoModels: false, groups: [group("agy", 3), group("removed", 8)], autoGroups: [group("agy", 9)] },
    codex: { autoModels: true, groups: [group("codex", 2)], autoGroups: [group("codex", 7)] },
  },
} as unknown as GatewayPayload;

test("不同 Agent 的同名组、权重和自动建组独立，编辑器不带上已排除成员", () => {
  const a = routingPayload(payload, "agy")!;
  const c = routingPayload(payload, "codex")!;
  assert.deepEqual(a.pool.map(p => p.id), ["agy"]);
  assert.equal(agentPayload(payload, "agy")!.pool.length, 2);
  assert.deepEqual(a.groups, [group("agy", 3)]);
  assert.deepEqual(c.groups, [group("codex", 2)]);
  assert.deepEqual(a.autoGroups, [group("agy", 9)]);
  assert.deepEqual(c.autoGroups, [group("codex", 7)]);
  assert.equal(a.gateway.autoModels, false);
  assert.equal(c.gateway.autoModels, true);
  assert.deepEqual(payload.groups, [group("global", 10)]);
  const page = readFileSync(new URL("./GatewayPage.tsx", import.meta.url), "utf8");
  assert.match(page, /<AgentRoutes key=\{agent\}.*run=\{scopedRun\}/);
  assert.match(page, /\{ \.\.\.args, agent \}/);
});

test("托盘只列已启用的 Agent，没有接入时隐藏整段", () => {
  assert.deepEqual(trayAgents(payload).map(a => a.agent), ["codex", "agy"]);
  assert.deepEqual(trayAgents({ ...payload, agents: payload.agents.map(a => ({ ...a, enabled: false })) }), []);
  assert.deepEqual(trayAgents(null), []);
  const panel = readFileSync(new URL("./TrayPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /trayAgents\(payload\)/);
  assert.match(panel, /active.length > 0 \? <Section/);
});
