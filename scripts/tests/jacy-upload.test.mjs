import assert from "node:assert/strict";
import test from "node:test";
import { assertDraft, buildWithProbes, measureRoutes, remoteUploadEnv, routes, sample, selectRoute,
  uploadEnv, withProbeDraft } from "../jacy-upload.mjs";

function github() {
  const state = { calls: [], deleted: false };
  const request = (method, path, fields) => {
    state.calls.push(method);
    if (method === "POST") {
      assert.ok(fields.includes("draft=true"));
      const tag = fields.find(v => v.startsWith("tag_name=")).slice(9);
      state.draft = { id: 34, draft: true, name: tag, tag_name: tag, assets: [] };
      return state.draft;
    }
    assert.equal(path, "repos/jacywallny/CodexPlusPlus/releases/34");
    if (state.deleted) throw Object.assign(new Error("HTTP 404"), { notFound: true });
    if (method === "DELETE") state.deleted = true;
    return state.draft;
  };
  return { state, request };
}

test("all four routes by default, explicit host only restricts candidates", () => {
  assert.deepEqual(routes({}, {}).map(r => r.host + "/" + r.mode), [
    "local/direct", "local/proxy", "jacy/direct", "jacy/proxy",
  ]);
  assert.deepEqual(routes({ localOnly: true }).map(r => r.host), ["local", "local"]);
  assert.deepEqual(routes({ jacyOnly: true }).map(r => r.host), ["jacy", "jacy"]);
  assert.throws(() => routes({ localOnly: true, jacyOnly: true }));
  assert.throws(() => routes({}, { JACY_UPLOAD_PROXY_PORT: "7897; exit" }));
  assert.throws(() => routes({}, { LOCAL_UPLOAD_PROXY_PORT: "65536" }));
});

test("proxy overrides and bypass stay scoped to the selected child", () => {
  const base = { https_proxy: "old", Http_Proxy: "old", NO_PROXY: "*", ALL_PROXY: "old", PATH: "x", GH_DEBUG: "api" };
  const [direct, proxy] = routes({}, { LOCAL_UPLOAD_PROXY_PORT: "9020" });
  assert.deepEqual(uploadEnv(direct, base), { PATH: "x", NO_PROXY: "*" });
  assert.deepEqual(uploadEnv(proxy, base), { PATH: "x", HTTP_PROXY: "http://127.0.0.1:9020", HTTPS_PROXY: "http://127.0.0.1:9020" });
  assert.equal(base.ALL_PROXY, "old");
  assert.match(remoteUploadEnv(proxy), /127\.0\.0\.1:9020/);
  assert.match(remoteUploadEnv(direct), /NO_PROXY='\*'/);
});

test("each host can win despite LAN, errors and bogus speeds cannot win", () => {
  for (const fastest of routes()) {
    const result = measureRoutes({ transport: { isLan: true } }, {}, (r, _d, _t, _e, size) =>
      ({ ...r, size, ms: r.host === fastest.host && r.mode === fastest.mode ? 1000 : 5000,
        mbps: r.host === fastest.host && r.mode === fastest.mode ? 10 : 2 }));
    assert.equal(result.winner.host, fastest.host);
    assert.equal(result.winner.mode, fastest.mode);
  }
  assert.equal(selectRoute([{ error: "EOF", mbps: 10 }, { mbps: 1 }]).mbps, 1);
  assert.throws(() => selectRoute([{ mbps: Infinity }, { error: "timeout" }, { mbps: 0 }]));
});

test("SSH passes only the sample script and non-secret parameters, rejects invalid receipts", () => {
  const draft = { id: 34, tag: "codexpp-route-probe-" + "1".repeat(24), names: new Set() };
  const transport = { target: "jacy", commonArgs: [] };
  for (const route of routes()) {
    const good = sample(route, draft, transport, (exe, args, options) => {
      assert.equal(exe, route.host === "jacy" ? "ssh" : process.execPath);
      assert.match(options.input, /asset\.digest !== hash/);
      const name = [...draft.names].at(-1);
      assert.ok(args.join(" ").includes(name));
      return { status: 0, stdout: JSON.stringify({ name, ms: 1000, size: 1048576 }) };
    });
    assert.equal(good.mbps, 8.388608);
  }
  assert.equal(draft.names.size, 4);
  for (const bad of [{ status: 1 }, { status: 0, stdout: "oops" }, { status: 0, stdout: '{"name":"stale"}' }]) {
    assert.ok(sample(routes()[0], draft, transport, () => bad).error);
  }
});

test("draft identity, assets and unpublished state are mandatory before deletion", () => {
  for (const mutate of [{ draft: false }, { published_at: "today" }, { tag_name: "v2.0.0" },
    { name: "other" }, { id: 55 }, { assets: [{ name: "other.bin" }] }]) {
    const { state, request } = github();
    assert.throws(() => withProbeDraft(() => Object.assign(state.draft, mutate), request));
    assert.ok(!state.calls.includes("DELETE"));
  }
  assert.throws(() => assertDraft({ id: 34, draft: true, tag_name: "v1", name: "v1", assets: [] }, "v1", 34, new Set()));
});

test("delete and verify exactly our draft even when all samples fail", () => {
  const { state, request } = github();
  assert.throws(() => withProbeDraft(({ names }) => {
    names.add("probe.bin");
    state.draft.assets.push({ name: "probe.bin" });
    throw new Error("sample error");
  }, request), /sample error/);
  assert.deepEqual(state.calls, ["POST", "GET", "DELETE", "GET"]);
});

test("ambiguous create response is resolved by nonce with no second creation", () => {
  const { state, request } = github();
  const result = withProbeDraft(() => "ok", (method, path, fields) => {
    if (path.endsWith("?per_page=30")) return [state.draft];
    const data = request(method, path, fields);
    if (method === "POST") throw new Error("lost response");
    return data;
  });
  assert.equal(result, "ok");
  assert.equal(state.calls.filter(m => m === "POST").length, 1);
  assert.equal(state.deleted, true);
});

test("wait for cleanup on build failure and stop on probe failure", async () => {
  const events = [];
  let release;
  const probe = () => new Promise(resolve => { release = resolve; events.push("started"); });
  const result = buildWithProbes({}, () => { events.push("build"); throw new Error("build failed"); }, probe);
  assert.deepEqual(events, ["started", "build"]);
  release({ winner: {} });
  await assert.rejects(result, /build failed/);
  await assert.rejects(buildWithProbes({}, () => {}, async () => ({ error: "cleanup failed" })), /cleanup failed/);
  const pass = { winner: { mode: "direct" } };
  assert.equal(await buildWithProbes({}, () => {}, async () => pass), pass);
});

test("a real worker runs the complete four-route protocol with fake network and an occupied main thread", async () => {
  const { Worker } = await import("node:worker_threads");
  const source = new URL("../jacy-upload.mjs", import.meta.url).href;
  const js = `
    import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { workerData } from "node:worker_threads";
    let draft, count = 0, deleted = false;
    const ok = obj => ({ status: 0, stdout: JSON.stringify(obj), stderr: "" });
    cp.spawnSync = (exe, args) => {
      if (exe === "gh" && args[0] === "api") {
        if (args[2] === "POST") {
          const tag = args.find(v => v.startsWith("tag_name=")).slice(9);
          draft = { id: 34, name: tag, tag_name: tag, draft: true, assets: [] };
          return ok(draft);
        }
        if (args[2] === "DELETE") {
          if (count !== 9) throw new Error("early cleanup");
          deleted = true;
          return ok(null);
        }
        return deleted ? { status: 1, stderr: "gh: Not Found (HTTP 404)" } : ok(draft);
      }
      const name = args.join(" ").split(" ").find(v => v.startsWith("speed-"));
      if (!name) throw new Error("forbidden command");
      draft.assets.push({ name });
      count++;
      const size = Number(args.join(" ").split(" ").at(-1));
      const speed = name.startsWith("speed-jacy-proxy") ? 1 : 3;
      return ok({ name, size: size * 1048576, ms: speed * 1000 * size });
    };
    syncBuiltinESMExports();
    Atomics.store(new Int32Array(workerData.ready), 0, 1);
    Atomics.notify(new Int32Array(workerData.ready), 0);
    await import(${JSON.stringify(source)});
  `;
  const ready = new SharedArrayBuffer(4);
  const worker = new Worker(new URL("data:text/javascript," + encodeURIComponent(js)), {
    workerData: { ready, jacyProbe: true, options: { transport: { commonArgs: [], target: "mock" } } },
    env: { PATH: "" },
  });
  const result = new Promise((resolve, reject) => {
    worker.on("message", resolve);
    worker.on("error", reject);
    worker.on("exit", () => reject(new Error("No result")));
  });
  assert.notEqual(Atomics.wait(new Int32Array(ready), 0, 0, 5000), "timed-out");
  const data = await result;
  assert.equal(data.error, undefined);
  assert.equal(data.samples.length, 4);
  assert.equal(data.winner.host, "jacy");
  assert.equal(data.winner.mode, "proxy");
});

test("losing access before delete is not a cleanup receipt", () => {
  const { state, request } = github();
  assert.throws(() => withProbeDraft(() => "ok", (method, path, fields) => {
    if (method === "GET") throw Object.assign(new Error("HTTP 404"), { notFound: true });
    return request(method, path, fields);
  }), /无法确认/);
  assert.equal(state.deleted, false);
});
