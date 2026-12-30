import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { missingFiles, publishRelease, runOnHost } from "../jacy-release-upload.mjs";
import { measureRoutes } from "../jacy-upload.mjs";

const tag = "v1.2.3.4", head = "a".repeat(40);
const ranked = [{ host: "local", mode: "proxy", port: "1234", node: 7 }, { host: "jacy", mode: "direct", port: "7897" }];
const digest = data => "sha256:" + createHash("sha256").update(data).digest("hex");
const files = ["setup.exe", "portable.zip", "build-info.json", "SHA256SUMS.txt", "latest.json"]
  .map(name => ({ name, size: name.length, digest: digest(name) }));

function fixture() {
  let saved;
  const draft = { id: 21, tag_name: tag, target_commitish: head, name: "Codex++ " + tag + " — Windows x64",
    draft: true, prerelease: false, published_at: null, assets: [] };
  const state = { calls: [], draft, created: false };
  const options = {
    tag, head, body: "test", setupOnly: false, ranked, wait: async () => {}, log: () => {},
    journal: { load: () => structuredClone(saved), save: s => { saved = structuredClone(s); } },
    prepare: async () => files,
    request: async (route, op, id, file, fallback, key) => {
      state.calls.push([op, file?.name, route.host]);
      if (op === "find") return state.created ? [draft] : [];
      if (op === "create") {
        assert.equal(state.created, false);
        state.created = true;
        draft.body = "test\n<!-- codexpp-upload:" + key + " -->";
        if (state.lostCreate) throw new Error("network");
        return draft;
      }
      assert.equal(id, draft.id);
      if (op === "read") return structuredClone(draft);
      if (op === "publish") {
        assert.equal(draft.assets.length, files.length);
        if (state.patchFails-- > 0) throw new Error("timeout");
        draft.body = "test";
        draft.draft = false;
        draft.published_at = "2026-02-01";
        if (state.lostPublish) throw new Error("timeout");
        return draft;
      }
      assert.equal(op, "upload");
      if (file.name === "portable.zip" && state.failures-- > 0) throw new Error("offline");
      assert.ok(!draft.assets.some(a => a.name === file.name));
      const asset = { ...file, state: "uploaded" };
      draft.assets.push(asset);
      if (state.lostReceipt) throw new Error("timeout");
      return asset;
    },
  };
  state.forOp = op => state.calls.filter(c => c[0] === op);
  return { state, options };
}

test("only missing ZIP is retried, on the other host, after a readback", async () => {
  const { state, options } = fixture();
  state.failures = 1;
  await publishRelease(options);
  assert.deepEqual(state.forOp("upload").map(c => c[1]), [...files.map(f => f.name), "portable.zip"]);
  assert.equal(state.forOp("upload").at(-1)[2], "jacy");
  assert.equal(state.forOp("publish").length, 1);
  assert.equal(state.forOp("create").length, 1);
});

test("only a confirmed alternative may interrupt the first attempt, errors still get two retries", async () => {
  for (const confirmedMbps of [undefined, 0.76]) {
    const { options, state } = fixture();
    const routes = [{ ...ranked[0], confirmedMbps: 0.9 }, { ...ranked[1], mbps: 2, confirmedMbps }];
    const attempts = [];
    state.failures = 2;
    await publishRelease({ ...options, ranked: routes, request: async (...args) => {
      const [route, op, , file, fallback] = args;
      if (op === "upload" && file.name === "portable.zip") attempts.push([route.host, fallback]);
      return options.request(...args);
    } });
    assert.deepEqual(attempts, [["local", confirmedMbps], ["jacy", undefined], ["local", undefined]]);
    assert.equal(state.forOp("upload").filter(c => c[1] === "setup.exe").length, 1);
  }
});

test("lost create, asset and publish responses never duplicate requests", async () => {
  const { state, options } = fixture();
  state.lostCreate = state.lostReceipt = state.lostPublish = true;
  assert.equal((await publishRelease(options)).draft, false);
  for (const op of ["create", "publish"]) assert.equal(state.forOp(op).length, 1);
  assert.equal(state.forOp("upload").length, files.length);
});

test("failed PATCH is retried only while still draft, without new uploads", async () => {
  const { state, options } = fixture();
  state.patchFails = 1;
  await publishRelease(options);
  assert.equal(state.forOp("publish").length, 2);
  assert.equal(state.forOp("upload").length, files.length);
});

test("restart reuses exact journal, verifies inputs and uploads only the missing file", async () => {
  const { state, options } = fixture();
  state.failures = 3;
  await assert.rejects(publishRelease(options), /仍缺少 portable.zip/);
  assert.equal(state.forOp("publish").length, 0);
  assert.equal(options.journal.load().id, 21);
  await assert.rejects(publishRelease({ ...options, body: "different" }), /当前输入/);
  await assert.rejects(publishRelease({ ...options, prepare: async () => files.slice(1) }), /产物/);
  state.calls = [];
  await publishRelease(options);
  assert.deepEqual(state.forOp("upload"), [["upload", "portable.zip", "local"]]);
  assert.equal(state.forOp("create").length, 0);
});

test("unrelated draft, unverified metadata and foreign assets are never adopted", async () => {
  const { options, state } = fixture();
  state.created = true;
  await assert.rejects(publishRelease(options), /非本次/);
  const receipt = { tag, head, id: 21, files };
  for (const change of [{ target_commitish: "b" }, { id: 23 }, { tag_name: "v1" }, { draft: false },
    { prerelease: true }, { name: "unrelated" }, { assets: [{ name: "unknown" }] }]) {
    assert.throws(() => missingFiles({ ...state.draft, ...change }, receipt));
  }
  for (const change of [{ state: "starter" }, { digest: "bad" }, { size: 0 }]) {
    const asset = { ...files[0], state: "uploaded", ...change };
    assert.throws(() => missingFiles({ ...state.draft, assets: [asset] }, receipt));
  }
});

test("actual host code prepares matching manifests for both packaging modes without network", async t => {
  const stage = mkdtempSync(join(tmpdir(), "codexpp-release-test-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  const info = { repository: "jacywallny/CodexPlusPlus", releaseTag: tag, commit: head,
    validation: { head, build: {}, frontend: {}, rust: {} } };
  const job = { stage, tag, head, op: "prepare", route: ranked[0], body: "中文说明\n引号'\" $HOME" };
  for (const n of ["CodexPlusPlus-1.2.3.4-windows-x64-setup.exe", "CodexPlusPlus-1.2.3.4-windows-x64.zip"]) {
    writeFileSync(join(stage, n), n);
  }
  writeFileSync(join(stage, "build-info.json"), JSON.stringify(info));
  for (const setupOnly of [true, false]) {
    const manifest = await runOnHost(null, { ...job, setupOnly });
    assert.equal(manifest.length, setupOnly ? 4 : 5);
    assert.equal(manifest.some(f => f.name.endsWith(".zip")), !setupOnly);
    for (const f of manifest) assert.equal(digest(readFileSync(join(stage, f.name))), f.digest);
    const latest = JSON.parse(readFileSync(join(stage, "latest.json")));
    assert.equal(latest.body, job.body);
    assert.equal(latest.assets.length, manifest.length - 1);
    assert.equal(latest.assets[0].sha256, manifest[0].digest.slice(7));
  }
  await assert.rejects(runOnHost(null, { ...job, head: "c".repeat(40) }), /不匹配/);
});

test("a bursty winner loses to sustained throughput, and failed retests cannot win", () => {
  const count = {};
  const probe = (route, _draft, _transport, _spawn, size) => {
    const label = route.node || route.mode;
    count[label] = (count[label] || 0) + 1;
    if (label === "direct" && size === 5) return { ...route, error: "EOF" };
    const ms = label === "direct" ? 100 : label === "proxy" ? 1000 : count[label] === 3 ? 5000 : 500;
    return { ...route, ms, size, mbps: size * 8388.608 / ms };
  };
  const options = { localOnly: true, nodes: [ranked[0]], compare: true };
  const result = measureRoutes(options, {}, probe);
  assert.equal(result.winner.node, undefined);
  assert.equal(result.winner.mode, "proxy");
  assert.equal(result.winner.size, 10);
  assert.equal(result.comparison.before.mode, "direct");
  assert.equal(result.comparison.after.mode, "proxy");
  assert.equal(result.comparison.after.size, 8);
  assert.ok(!result.ranked.some(r => r.mode === "direct"));
});

test("split lanes retry only the failed ZIP while the setup stays on its verified host", async () => {
  const { state, options } = fixture();
  state.failures = 1;
  const prepared = [];
  options.prepare = async r => { prepared.push(r.host); return files; };
  await publishRelease({ ...options, lanes: { zip: ranked[1], setup: ranked[0] } });
  assert.deepEqual(prepared, ["local", "jacy"]);
  assert.deepEqual(state.forOp("upload").filter(c => c[1] === "portable.zip").map(c => c[2]), ["jacy", "local"]);
  assert.equal(state.forOp("upload").filter(c => c[1] === "setup.exe").length, 1);
});

test("a pending installer never authorizes a public version or extra files", async () => {
  const { state, options } = fixture();
  const ready = Promise.withResolvers();
  const pending = publishRelease({ ...options, earlyZip: { file: files[1], ready: () => ready.promise } });
  await new Promise(setImmediate);
  assert.deepEqual(state.forOp("upload"), [["upload", "portable.zip", "local"]]);
  assert.equal(state.forOp("publish").length, 0);
  assert.equal(options.journal.load().pendingPack, true);
  ready.reject(new Error("NSIS failed"));
  await assert.rejects(pending, /NSIS failed/);
  assert.equal(state.forOp("publish").length, 0);
  await assert.rejects(publishRelease({ ...options, prepare: async () => files.map(f =>
    f === files[1] ? { ...f, size: 777 } : f) }), /原记录/);
  await publishRelease(options);
  assert.equal(state.forOp("create").length, 1);
  assert.equal(state.forOp("upload").filter(c => c[1] === "portable.zip").length, 1);
  assert.equal(state.forOp("publish").length, 1);
});

test("full package verification must match the exact early ZIP", async () => {
  const { state, options } = fixture();
  await assert.rejects(publishRelease({ ...options,
    earlyZip: { file: { ...files[1], digest: digest("changed") }, ready: async () => {} },
  }), /ZIP 与完整构建不一致/);
  assert.equal(state.forOp("publish").length, 0);
});

test("remote movement at the final gate leaves a verified draft", async () => {
  const { state, options } = fixture();
  await assert.rejects(publishRelease({ ...options, validate() { throw new Error("changed main"); } }), /changed main/);
  assert.equal(state.forOp("publish").length, 0);
  assert.equal(state.forOp("upload").length, files.length);
});

test("a starter asset after cancellation cannot be clobbered or published", async () => {
  const { state, options } = fixture();
  const req = options.request;
  options.request = async (...args) => {
    if (args[1] === "upload" && args[3].name.endsWith(".zip")) {
      state.draft.assets.push({ name: args[3].name, state: "starter" });
      throw new Error("offline");
    }
    return req(...args);
  };
  await assert.rejects(publishRelease(options), /未完成/);
  assert.equal(state.forOp("publish").length, 0);
});

test("a different draft with the same title, tag and commit cannot absorb a lost create", async () => {
  const { state, options } = fixture();
  state.lostCreate = true;
  const old = options.request;
  options.request = async (...args) => {
    if (args[1] === "find" && state.created) return [{ ...state.draft, body: "test" }];
    return old(...args);
  };
  await assert.rejects(publishRelease(options), /标识不匹配/);
  assert.equal(state.forOp("publish").length, 0);
  assert.equal(state.forOp("upload").length, 0);
});

test("journal has the immutable draft ID before the first readback", async () => {
  const { state, options } = fixture();
  const old = options.request;
  options.request = async (...args) => {
    if (args[1] === "read") throw new Error("read failed");
    return old(...args);
  };
  await assert.rejects(publishRelease(options), /read failed/);
  assert.equal(options.journal.load().id, state.draft.id);
  options.request = old;
  await publishRelease(options);
  assert.equal(state.forOp("create").length, 1);
});
