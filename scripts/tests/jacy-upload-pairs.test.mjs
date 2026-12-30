import test from "node:test";
import assert from "node:assert/strict";
import { coordinateRelease, packBlock, recoverPackBlock } from "../jacy-dev.mjs";
import { benchmarkPairs, chooseLanes, comparePairs, measurePair } from "../jacy-upload-pairs.mjs";
import { routes } from "../jacy-upload.mjs";

const [local, proxy, direct, jacy] = routes({}, {});
const receipt = (r, size, ms) => ({ ...r, size, ms, mbps: size * 8388.608 / ms });

test("ABBA uses equal payloads and waits for both uploads even on errors", async () => {
  const calls = [];
  const results = await benchmarkPairs({ single: jacy, local, jacy }, {}, async (route, _, t, size) => {
    calls.push(route.host);
    await new Promise(setImmediate);
    return receipt(route, size, 2500);
  });
  assert.deepEqual(calls, ["jacy","jacy","local","jacy","local","jacy","jacy","jacy"]);
  assert.equal(results.comparison.single.payloadMiB, 8);
  assert.equal(results.comparison.split.payloadMiB, 8);
  let closed = false;
  const failure = await measurePair("split", [local, jacy], {}, null, 2, async r => {
    if (r === local) throw new Error("timeout");
    await new Promise(setImmediate);
    closed = true;
    return receipt(r, 2, 1000);
  });
  assert.equal(closed, true);
  assert.equal(failure.ms, null);
  assert.equal(comparePairs([...results.rounds, failure]), null);
});

test("comparisons use total elapsed time, exclude missing rounds and mismatched sizes", () => {
  const row = { label: "single", size: 2, ms: 1100, wallMs: 2000 };
  const other = { ...row, label: "split", wallMs: 1500 };
  assert.equal(comparePairs([row, other]).timeSaved, 0.25);
  assert.equal(comparePairs([row, other, row]), null);
  assert.equal(comparePairs([row, { ...other, size: 5 }]), null);
});

test("use a proven faster split, stay on one host for ties, failures and setup-only", async () => {
  for (const kind of ["fast", "slow", "failure", "setup"]) {
    let index = 0;
    const result = await chooseLanes({ setupOnly: kind === "setup" }, {}, [local, proxy, direct, jacy],
      async (r, d, t, size) => {
        if (size === 1) return receipt(r, 1, r === jacy ? 400 : 500);
        const split = ++index > 2;
        if (split && kind === "failure") return { ...r, error: "failed" };
        if (!split) return receipt(r, size, kind === "fast" ? 1200 : 950);
        return receipt(r, size, r.host === "local" ? 850 : 1000);
      });
    if (kind === "fast") {
      assert.equal(result.lanes.zip.host, "local");
      assert.equal(result.lanes.setup.host, "jacy");
    } else assert.equal(result.lanes, undefined);
    if (kind === "setup") assert.equal(index, 0);
  }
});

function options(build, upload) {
  return { probeOptions: {}, build, upload, discover: async (opts, run) => run(opts),
    probe: async () => ({ winner: jacy, ranked: [jacy] }) };
}

test("an early ZIP overlaps only the installer, mandatory packaging gate is awaited", async () => {
  const events = [];
  let finish;
  await coordinateRelease(options(async zip => {
    events.push("building");
    zip("abc");
    return new Promise(resolve => { finish = resolve; });
  }, async (_opts, _result, early, ready) => {
    assert.equal(early, "abc");
    events.push("zip");
    finish("ok");
    assert.equal(await ready(), "ok");
    events.push("setup");
  }));
  assert.deepEqual(events, ["building", "zip", "setup"]);
});

test("failed probe cleanup or invalid build stops the publisher, resume never rebuilds", async () => {
  const build = async () => { throw new Error("failed build"); };
  await assert.rejects(coordinateRelease(options(build, assert.fail)), /failed build/);
  const input = options(async zip => zip("hash"), assert.fail);
  await assert.rejects(coordinateRelease({ ...input, probe: async () => ({ error: "cleanup failed" }) }), /cleanup failed/);
  let called = false;
  await coordinateRelease({ ...options(assert.fail, async (o, r, early) => { called = true; assert.equal(early, null); }), resume: true });
  assert.equal(called, true);
});

test("ready ZIP keeps the larger sample on slow or close routes", async () => {
  const packSignal = new SharedArrayBuffer(4);
  Atomics.store(new Int32Array(packSignal), 0, 1);
  for (const [a, b, expected] of [[500, 500, 2], [5000, 8000, 2], [500, 700, 1]]) {
    const result = await chooseLanes({ packSignal }, {}, [local, jacy],
      async (r, d, t, size) => receipt(r, size, r.host === "local" ? a : b));
    assert.deepEqual(result.rounds.map(r => r.size), [expected, expected]);
  }
});

test("retest selects by POST time and a backup cannot inherit the screening peak", async () => {
  for (const [splitMs, useSplit] of [[900, true], [901, false], [null, false]]) {
    const times = [300, 400, 450, 1000, 850, 750, splitMs];
    const result = await chooseLanes({}, {}, [local, jacy, proxy], async (r, d, t, size) => {
      const ms = times.shift();
      return ms ? receipt(r, size, ms) : { ...r, error: "failed" };
    });
    assert.equal(Boolean(result.lanes), useSplit);
    assert.equal(result.ranked.at(-1).confirmedMbps, undefined);
    if (splitMs) {
      assert.equal(result.ranked[1].host, "jacy");
      assert.equal(result.ranked[1].confirmedMbps, 2 * 8388.608 / splitMs);
    } else {
      assert.equal(result.ranked.length, 2);
      assert.equal(result.comparison, null);
    }
    assert.equal(result.winner.confirmedMbps, 2 * 8388.608 / (useSplit ? 750 : 1000));
  }
});

test("failed pair probes never authorize a backup or displace a working split", async () => {
  const choose = (candidates, splitOk) => {
    let n = 0;
    return chooseLanes({}, {}, candidates, async (r, d, t, size) => {
      if (size === 1) return receipt(r, size, r === local ? 200 : r === jacy ? 300 : 400);
      if (++n <= 2 || !splitOk) throw new Error("unreachable");
      return receipt(r, size, r.host === "jacy" ? 500 : 900);
    });
  };
  const split = await choose([local, jacy], true);
  assert.equal(split.lanes.zip.host, "jacy");
  assert.equal(split.lanes.setup.host, "local");
  assert.equal(split.lanes.zip.confirmedMbps, 8388.608 / 300);
  assert.equal(split.comparison, null);
  const rest = await choose([local, jacy, proxy], false);
  assert.equal(rest.ranked.length, 1);
  assert.equal(rest.winner.mode, "proxy");
  assert.equal(rest.winner.confirmedMbps, undefined);
  await assert.rejects(choose([local, jacy], false), /并发复测未通过/);
});

test("recovery checks session, EXE and ZIP before starting only the installer", () => {
  const remoteStage = "E:\\\\artifacts";
  const pack = packBlock({ remoteStage, winVersion: "2.9.27.1", pkgVersion: "2.9.27+1" });
  const script = recoverPackBlock({ ...pack, remoteStage, runId: "a".repeat(36), head: "f".repeat(40), manifest: "write-manifest" });
  assert.match(pack.block, /-RedirectStandardOutput/);
  assert.match(pack.block, /-RedirectStandardError/);
  assert.ok(pack.block.indexOf("pack-input.json") < pack.block.indexOf("JACY_ZIP_READY"));
  assert.ok(script.indexOf("Build session changed") < script.indexOf("Start-Process"));
  assert.ok(script.indexOf("ZIP changed") < script.indexOf("Start-Process"));
  assert.ok(script.indexOf("Start-Process") < script.indexOf("write-manifest"));
  assert.doesNotMatch(script, /tar\.exe|cargo build|release create/);
  assert.throws(() => recoverPackBlock({ runId: "bad" }), /格式错误/);
});
