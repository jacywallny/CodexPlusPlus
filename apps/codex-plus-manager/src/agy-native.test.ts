import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
const ui = read("./AgyNative.tsx");

test("AGY 原生账号直接使用内置命令，不要求 Prism 或网关订阅", () => {
  assert.match(read("./AgentProviders.tsx"), /agyDirect && client.agyDirectState === "native" \? <AgyNative/);
  assert.match(ui, /agy_native_manage/);
  assert.match(ui, /agy_native_accounts/);
  assert.doesNotMatch(ui, /Prism|access_token|refresh_token|gateway_login|save_gateway_binding/);
  assert.match(ui, /manage\("cancel"\)/);
});

test("AGY 切号确认草稿并核对目标身份和新会话", () => {
  assert.match(ui, /await appConfirm/);
  assert.match(ui, /已保存草稿/);
  assert.match(ui, /snapshot.state !== "ready"/);
  assert.match(ui, /next.active !== id/);
  assert.match(ui, /next.session === snapshot\?\.session/);
  assert.match(ui, /隔离模式已禁用真实账号操作/);
});
