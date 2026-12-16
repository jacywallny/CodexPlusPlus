import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { agentPayload, connectedGatewayAgents, routingPayload, trayAgents } from "./gateway-scope.ts";
import { visibleAgents } from "./agent-focus-model.ts";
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

test("路由只列当前模式下已接入的 Agent，断开后保留原分组", () => {
  const connected = connectedGatewayAgents(payload);
  assert.deepEqual(visibleAgents("all", connected).map(a => a.agent), ["codex", "agy"]);
  assert.deepEqual(visibleAgents("codex", connected).map(a => a.agent), ["codex"]);
  const single = { ...payload, agents: payload.agents.map(a => ({ ...a, enabled: a.agent === "grok" })) };
  assert.deepEqual(connectedGatewayAgents(single).map(a => a.agent), ["grok"]);
  assert.deepEqual(visibleAgents("codex", connectedGatewayAgents(single)), []);
  assert.deepEqual(connectedGatewayAgents({ ...payload, agents: [] }), []);
  assert.deepEqual(connectedGatewayAgents(null), []);
  assert.deepEqual(routingPayload(single, "codex")!.groups, [group("codex", 2)]);
  const page = readFileSync(new URL("./GatewayPage.tsx", import.meta.url), "utf8");
  assert.match(page, /visibleAgents\(focus, connectedGatewayAgents\(payload\)\)/);
  assert.match(page, /onConnect=\{\(\) => setTab\("agents"\)\}/);
  assert.match(page, /if \(!agent\) return \([\s\S]*?onClick=\{onConnect\}/);
});

test("托盘只列已启用的 Agent，没有接入时隐藏整段", () => {
  assert.deepEqual(trayAgents(payload).map(a => a.agent), ["codex", "agy"]);
  assert.deepEqual(trayAgents({ ...payload, agents: payload.agents.map(a => ({ ...a, enabled: false })) }), []);
  assert.deepEqual(trayAgents(null), []);
  const panel = readFileSync(new URL("./TrayPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /trayAgents\(payload\)/);
  assert.match(panel, /active.length > 0 \? <Section/);
});

test("路由和总览按接入页偏好显示，隐藏项不恢复且不重排绑定", async () => {
  const { orderedAgents } = await import("./gateway-agent-order.ts");
  const { hubAgents } = await import("./hub-overview-model.ts");
  const order = ["grok", "agy", "codex"];
  const before = JSON.stringify(payload);
  const connected = visibleAgents(null, connectedGatewayAgents(payload));
  assert.deepEqual(orderedAgents(connected, order).map(a => a.agent), ["agy", "codex"]);
  assert.deepEqual(hubAgents(payload, { running: true, providerName: "direct" }, order).filter(a => a.enabled).map(a => a.id), ["agy", "codex"]);
  assert.equal(JSON.stringify(payload), before);
  const page = readFileSync(new URL("./GatewayPage.tsx", import.meta.url), "utf8");
  assert.match(page, /orderedAgents\(agents, order\.length/);
});
