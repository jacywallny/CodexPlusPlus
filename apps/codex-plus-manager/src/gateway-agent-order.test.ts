import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { moveAgent, orderedAgents, loadAgentOrder, saveAgentOrder } from "./gateway-agent-order.ts";

const agents = ["codex", "claude", "agy", "grok", "opencode"].map((agent, index) => ({ agent, enabled: index % 2 === 0 }));

test("接入页在零接入和单 Agent 时也默认收起，主动接入弹窗保留添加入口", () => {
  const source = readFileSync(new URL("./GatewayAgents.tsx", import.meta.url), "utf8");
  assert.match(source, /showDisconnectedInitially = false/);
  assert.match(source, /\[othersShown, setOthersShown\] = useState\(showDisconnectedInitially\)/);
  assert.match(source, /solo && connected\.length \? list\(connected\)/);
  assert.match(source, /setOthersShown\(!othersShown\)/);
  assert.match(source, /othersShown \? list\(others\) : null/);
  assert.match(source, /<AgentsView showDisconnectedInitially/);
});

test("拖动只移动同组行，跨组、原位及过期目标均忽略", () => {
  const order = moveAgent(agents, "opencode", "codex");
  assert.deepEqual(order, ["opencode", "claude", "codex", "grok", "agy"]);
  const sorted = orderedAgents(agents, order!);
  assert.deepEqual(moveAgent(sorted, "claude", "grok"), ["opencode", "grok", "codex", "claude", "agy"]);
  assert.deepEqual(agents.map((item) => item.agent), ["codex", "claude", "agy", "grok", "opencode"]);
  for (const [from, to] of [["agy", "claude"], ["agy", "agy"], ["missing", "agy"], ["agy", "missing"]]) {
    assert.equal(moveAgent(agents, from, to), null);
  }
});

test("重读排序保留已知顺序，新 Agent 按后端顺序追加，异常存储安全降级", (context) => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
    getItem: (key: string) => storage.get(key) ?? "invalid",
    setItem: (key: string, value: string) => storage.set(key, value),
  } } });
  context.after(() => Reflect.deleteProperty(globalThis, "window"));
  assert.deepEqual(loadAgentOrder(), []);
  saveAgentOrder(["agy", "missing", "codex"]);
  assert.deepEqual(orderedAgents(agents, loadAgentOrder()).map((item) => item.agent), ["agy", "codex", "claude", "grok", "opencode"]);
  Reflect.deleteProperty(globalThis, "window");
  assert.doesNotThrow(() => saveAgentOrder(["codex"]));
  assert.deepEqual(loadAgentOrder(), []);
});
