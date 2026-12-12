import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../../../assets/inject/floating-panel/stepwise/generation.js", import.meta.url), "utf8");
const overloaded = { status: "failed", error: '下一步建议上游 503：{"error":{"message":"Model overloaded"}}' };
const ok = { status: "ok", items: ["next"] };

async function generate(first: object, second: object = ok, change = "", timeoutMs = 30000) {
  let now = 0;
  let enabled = true;
  const state = {
    bridgeCache: new Map(), bridgeActiveKey: "answer", bridgeRequestSequence: 0,
    activeContext: { assistantMessageId: "a" }, settings: { timeoutMs }, settingsFingerprint: "settings",
  };
  const calls: { retryBudgetMs?: number; timeout?: number }[] = [];
  await new Promise<void>((resolve) => {
    runInNewContext(script + '\nrequestBridgeStepwise("answer", "user", "reply");', {
      state, BRIDGE_TIMEOUT_MS: 26000, document: {}, location: { href: "local" },
      stepwiseEnabled: () => enabled, stepwiseGenerationMode: () => "auto",
      normalizeGenerationMode: String, contextSnapshot: () => ({ ...state.activeContext }),
      contextMatches: () => true, chatBusy: () => false, renderFloat() {}, pushDiagnostic() {},
      payloadPrompts: () => ok.items, payloadItems: () => [], normalizeText: String,
      scheduleScan: resolve, triggerCompletionBeam() {}, Date: { now: () => now },
      window: {
        setTimeout(callback: () => void, ms: number) {
          now += ms;
          if (change === "disabled") enabled = false;
          if (change === "switched") state.activeContext.assistantMessageId = "b";
          if (change === "settings") state.settingsFingerprint = "changed";
          if (change === "suspended") now += 30000;
          callback();
        },
      },
      async bridgeCall(_route: string, payload: { retryBudgetMs?: number }, timeout?: number) {
        calls.push({ retryBudgetMs: payload.retryBudgetMs, timeout });
        now += 2000;
        return calls.length === 1 ? first : second;
      },
    });
  });
  return { calls, status: state.bridgeCache.get("answer")?.status };
}

test("next-step retries an explicit 503 overload once within the original deadline", async () => {
  const recovered = await generate(overloaded);
  assert.equal(recovered.status, "ok");
  assert.deepEqual(recovered.calls[1], { retryBudgetMs: 23000, timeout: 23000 });
  const failed = await generate(overloaded, overloaded, "", 8000);
  assert.equal(failed.calls.length, 2);
  assert.equal(failed.calls[1].retryBudgetMs, 5000);
  assert.equal(failed.status, "failed");
});

test("next-step skips retries on other results, disabled or stale turns and exhausted budgets", async () => {
  for (const result of [ok, { error: "page bridge timed out" }, { ...overloaded, disabled: true },
    { ...overloaded, error: "下一步建议上游 503：maintenance" },
    { ...overloaded, error: "下一步建议上游 429：overloaded" }]) {
    assert.equal((await generate(result)).calls.length, 1);
  }
  for (const change of ["disabled", "switched", "settings", "suspended"]) {
    assert.equal((await generate(overloaded, ok, change)).calls.length, 1);
  }
  assert.equal((await generate(overloaded, ok, "", 3000)).calls.length, 1);
});
