import assert from "node:assert/strict";
import test from "node:test";
import { buildCodexUnifiedProviders, codexItemSupportsDirect } from "./codex-unified-providers.ts";
import type { RelayProfile } from "./App";
import type { GatewayPoolEntry } from "./gateway-model";

test("统一列表只按关联 ID 去重，保留具名 PRO 和原有顺序", () => {
  const profiles = [{ id: "pro", name: "PRO", relayMode: "official" }, { id: "api", name: "API" }] as RelayProfile[];
  const shared = [{ id: "sub", account: "chatgpt" }, { id: "linked", source: "codex:api" }] as GatewayPoolEntry[];
  const rows = buildCodexUnifiedProviders(profiles, shared);
  assert.deepEqual(rows.map(row => row.key), ["relay:pro", "relay:api", "pool:sub"]);
  assert.equal(rows[1].poolEntry, shared[1]);
  assert.equal(rows[0].profile, profiles[0]);
  assert.deepEqual(rows.map(codexItemSupportsDirect), [true, true, false]);
});
