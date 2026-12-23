import assert from "node:assert/strict";
import test from "node:test";
import { providersForPoolOwner, type GatewayPoolEntry } from "./gateway-model.ts";

const provider = (id: string, poolOwner?: GatewayPoolEntry["poolOwner"]): GatewayPoolEntry => ({
  id,
  name: id,
  baseUrl: "https://example.invalid/v1",
  protocol: "responses",
  official: false,
  models: ["model"],
  keyCount: 1,
  poolOwner,
});

test("AGY pool view shows only AGY-owned providers and preserves the general pool", () => {
  const agy = provider("agy-account", "agy");
  const codex = provider("codex-account", "codex");
  const shared = provider("shared-account", null);
  const all = [agy, codex, shared];

  assert.deepEqual(providersForPoolOwner(all, "agy"), [agy]);
  assert.deepEqual(providersForPoolOwner(all), [codex, shared]);
  assert.deepEqual(providersForPoolOwner(all, "codex"), [codex, shared]);
});
