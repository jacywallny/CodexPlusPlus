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
