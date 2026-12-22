import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("local Codex usage is a separately sourced, consent-gated view", () => {
  const usage = read("./GatewayUsage.tsx");
  const commands = read("../src-tauri/src/gateway_commands.rs");
  const registration = read("../src-tauri/src/lib.rs");

  assert.match(usage, /\[\["gateway", t\("网关统计"\)\], \["local", t\("本机记录"\)\]\]/);
  assert.match(usage, /invoke<LocalUsageResult>\("load_local_usage_history", \{ period: next \}\)/);
  assert.match(usage, /与网关请求统计分开显示/);
  assert.match(usage, /不估算费用/);
  assert.match(commands, /pub async fn load_local_usage_history\(period: String\)/);
  assert.match(commands, /codex_plus_data::usage_history::query_history/);
  assert.match(commands, /"today" \| "week" \| "month" \| "all"/);
  assert.match(registration, /gateway_commands::load_local_usage_history/);
});

import { localUsageTotals, showLocalUsage } from "./local-usage.ts";

test("托盘按 Codex 接入状态展示本机记录，不被其他 Agent 的网关状态遮住", () => {
  assert.equal(showLocalUsage(undefined), false);
  assert.equal(showLocalUsage([]), true);
  assert.equal(showLocalUsage([{ agent: "agy", enabled: true }, { agent: "codex", enabled: false }]), true);
  assert.equal(showLocalUsage([{ agent: "codex", enabled: true }]), false);
  const panel = read("./TrayPanel.tsx");
  assert.match(panel, /tab === "flow" \|\| tab === "usage"/);
  assert.match(panel, /showLocalUsage\(payload\?\.agents\)/);
  assert.match(panel, /load_local_usage_history/);
  assert.match(panel, /result\.enabled === false \? \(result\.message/);
  assert.doesNotMatch(panel, /usageExecutionDetailEnabled\s*:\s*true/);
});

test("本机多日用量以实际总量为准，缓存输入不重复计费", () => {
  assert.deepEqual(localUsageTotals([
    { date: "2026-12-21", recordCount: 2, usage: { inputTokens: 100, cachedInputTokens: 80, outputTokens: 10, totalTokens: 115 } },
    { date: "2026-12-22", recordCount: 1, usage: { inputTokens: 4, outputTokens: 3 } },
  ]), { records: 3, input: 104, cached: 80, output: 13, tokens: 122 });
  assert.equal(localUsageTotals([]).tokens, 0);
});
