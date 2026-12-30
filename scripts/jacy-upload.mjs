import { chooseLanes } from "./jacy-upload-pairs.mjs";
export { withUploadNodes } from "./jacy-upload-nodes.mjs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Worker, parentPort, workerData } from "node:worker_threads";

const releases = "repos/jacywallny/CodexPlusPlus/releases";
const code = readFileSync(new URL("./jacy-upload-sample.mjs", import.meta.url), "utf8");
const nonce = () => randomBytes(12).toString("hex");

export function routes({ localOnly = false, jacyOnly = false } = {}, env = process.env) {
  if (localOnly && jacyOnly) throw new Error("不能同时指定两个上传主机");
  return (localOnly ? ["local"] : jacyOnly ? ["jacy"] : ["local", "jacy"]).flatMap(host => {
    const port = String(env[host.toUpperCase() + "_UPLOAD_PROXY_PORT"] || "7897");
    if (!/^[1-9]\d{0,4}$/.test(port) || +port > 65535) throw new Error("Invalid upload proxy port");
    return ["direct", "proxy"].map(mode => ({ host, mode, port }));
  });
}

export function uploadEnv(route, base = process.env) {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|gh_debug)$/i.test(key)) delete env[key];
  }
  if (route.mode === "proxy") env.HTTP_PROXY = env.HTTPS_PROXY = "http://127.0.0.1:" + route.port;
  else env.NO_PROXY = "*";
  return env;
}

export function remoteUploadEnv(route) {
  return [
    "$env:HTTP_PROXY=$env:HTTPS_PROXY=$env:ALL_PROXY=$env:NO_PROXY=$env:GH_DEBUG=$null",
    route.mode === "proxy" ? "$env:HTTP_PROXY=$env:HTTPS_PROXY='http://127.0.0.1:" + route.port + "'" : "$env:NO_PROXY='*'",
  ].join("\n");
}

function api(method, path, fields = []) {
  const r = spawnSync("gh", ["api", "--method", method, path, ...fields], {
    windowsHide: true, timeout: 25000, encoding: "utf8", env: { ...process.env, GH_DEBUG: "" },
  });
  if (r.status !== 0) {
    const error = new Error("测速草稿 " + method + " 失败 " + (r.error?.code || r.stderr?.match(/HTTP \d+/)?.[0] || ""));
    error.notFound = /HTTP 404/.test(r.stderr || "");
    throw error;
  }
  try { return r.stdout.trim() ? JSON.parse(r.stdout) : null; }
  catch { throw new Error("测速草稿响应解析失败"); }
}

export function assertDraft(draft, tag, id, names) {
  if (!/^codexpp-route-probe-[0-9a-f]{24}$/.test(tag) || !Number.isSafeInteger(id) || id <= 0 ||
      draft?.id !== id || draft.tag_name !== tag || draft.name !== tag || draft.draft !== true ||
      draft.published_at != null || !Array.isArray(draft.assets) || draft.assets.some(a => !names.has(a.name))) {
    throw new Error("测速草稿身份或附件不匹配，拒绝操作 " + tag);
  }
}

// Only touch the exact draft returned by this run. Never remove a tag or an individual release asset.
export function withProbeDraft(run, request = api) {
  const tag = "codexpp-route-probe-" + nonce();
  const names = new Set();
  console.error("[jacy-dev] 测速草稿 " + tag);
  let draft;
  try {
    draft = request("POST", releases, ["-f", "tag_name=" + tag, "-f", "name=" + tag,
      "-F", "draft=true", "-f", "target_commitish=main"]);
  } catch (error) {
    // A lost POST response must never trigger another create.
    for (const delayMs of [0, 750, 2000]) {
      if (delayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      let matches;
      try { matches = request("GET", releases + "?per_page=30").filter(d => d.tag_name === tag); }
      catch { continue; }
      if (matches.length > 1) throw new Error("测速草稿身份不唯一 " + tag);
      if (matches.length === 1) { draft = matches[0]; break; }
    }
    if (!draft) throw error;
  }
  const id = draft?.id;
  assertDraft(draft, tag, id, names);
  const endpoint = releases + "/" + id;
  function cleanup() {
    let cleaned = false;
    let deleteAttempted = false;
    for (let i = 0; i < 2 && !cleaned; i++) {
      try {
        const current = request("GET", endpoint);
        assertDraft(current, tag, id, names);
        deleteAttempted = true;
        request("DELETE", endpoint);
      } catch (error) {
        if (!error.notFound && i === 1) throw new Error(tag + " 清理失败 " + error.message);
      }
      try { request("GET", endpoint); }
      catch (error) { cleaned = deleteAttempted && error.notFound === true; }
    }
    if (!cleaned) throw new Error("无法确认测速草稿已删除 " + tag);
    console.error("[jacy-dev] 测速草稿已清理 " + tag);
  }
  let result;
  try { result = run({ id, tag, names }); }
  catch (error) { cleanup(); throw error; }
  if (result && typeof result.then === "function") return Promise.resolve(result).finally(cleanup);
  cleanup();
  return result;
}

export function sample(route, draft, transport, execute = spawnSync, size = 1) {
  const { host, mode, port } = route;
  if (!["local", "jacy"].includes(host) || !["direct", "proxy"].includes(mode) ||
      !/^[1-9]\d{0,4}$/.test(port) || +port > 65535 || ![1, 5, 8].includes(size)) throw new Error("无效测速参数");
  const name = "speed-" + host + "-" + mode + "-" + nonce() + ".bin";
  draft.names.add(name);
  const args = ["--input-type=module", "-", String(draft.id), draft.tag, name, mode, port, String(size)];
  const remote = host === "jacy";
  const r = execute(remote ? "ssh" : process.execPath, remote
    ? [...transport.commonArgs, "-o", "BatchMode=yes", transport.target, "node " + args.join(" ")]
    : args, { input: code, encoding: "utf8", windowsHide: true, timeout: size === 1 ? 85000 : 195000 });
  if (r.status !== 0) return { ...route, error: r.error?.code || "采样进程失败" };
  let result;
  try { result = JSON.parse(r.stdout); } catch { return { ...route, error: "采样数据不可读" }; }
  if (result?.name !== name || !Number.isSafeInteger(result.ms) || result.ms < 1 || result.size !== size * 1048576) {
    return { ...route, error: result?.error || "采样校验失败" };
  }
  return { ...route, size, ms: result.ms, mbps: result.size * 8 / result.ms / 1000 };
}

function rank(samples) {
  return samples.filter(r => !r.error && Number.isFinite(r.mbps) && r.mbps > 0)
    .sort((a, b) => b.mbps - a.mbps || Number(b.host === "jacy") - Number(a.host === "jacy"));
}

export function selectRoute(samples) {
  const ranked = rank(samples);
  if (!ranked.length) throw new Error("没有可用的上传线路，未发布");
  return ranked[0];
}

export const routeLabel = r => r.host + "/" + (r.node ? "node-" + r.node : r.mode);

export function measureRoutes(options, draft, fn = sample) {
  const original = routes(options);
  const extra = options.jacyOnly ? [] : options.nodes ?? [];
  const measure = (route, size) => {
    const { host, mode, port, node } = route;
    const r = fn({ host, mode, port, ...(node ? { node } : {}) }, draft, options.transport, spawnSync, size);
    console.error("[jacy-dev] " + routeLabel(r) + " " + size + " MiB " +
      (r.error || (r.mbps.toFixed(2) + " Mbps (" + r.ms + " ms)")));
    return r;
  };
  const samples = [...original, ...extra].map(route => measure(route, 1));
  const shortlist = rank(samples).slice(0, 3);
  const finals = shortlist.map(route => measure(route, 5));
  const baseline = rank(samples.slice(0, original.length))[0];
  const confirmed = rank(finals);
  // Reverse the order on a second pass. Prefer total time over either short-lived peak.
  const checks = confirmed.slice(0, 2).reverse().map(route => measure(route, 5));
  const sustained = checks.flatMap(check => {
    if (check.error) return [];
    const first = confirmed.find(r => routeLabel(r) === routeLabel(check));
    const ms = first.ms + check.ms;
    return [{ ...check, size: 10, ms, mbps: 10 * 8388608 / ms / 1000 }];
  });
  const ranked = [...rank(sustained), ...confirmed.slice(2), ...rank(samples).slice(3)];
  if (!ranked.length) throw new Error("没有可用的复测线路，未发布");
  const winner = ranked[0];
  const result = { samples, finals, checks, ranked, winner };
  if (options.compare) {
    if (baseline) {
      console.error("[jacy-dev] 同期复核，旧策略与新策略各传独立的 8 MiB 样本");
      result.comparison = { before: measure(baseline, 8), after: measure(winner, 8) };
    }
  }
  return result;
}

export function startProbes(options) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { jacyProbe: true, options } });
  return new Promise(resolve => {
    let result;
    worker.on("message", msg => { result = msg; });
    worker.on("error", err => { result = { error: err.message }; });
    worker.on("exit", status => resolve(status === 0 && result ? result : { error: result?.error || "测速进程失败" }));
  });
}

export async function buildWithProbes(options, build, start = startProbes) {
  routes(options); // Validate both ports and any host override before starting work.
  const pending = start(options);
  let failure;
  try { await build(); } catch (e) { failure = e; }
  const result = await pending;
  if (result.error) {
    const error = new Error(result.error);
    if (failure) throw new AggregateError([failure, error], "构建和测速均失败");
    throw error;
  }
  if (failure) throw failure;
  return result;
}

if (parentPort && workerData?.jacyProbe) {
  try {
    const { options } = workerData;
    const result = await withProbeDraft(draft => options.paired
      ? chooseLanes(options, draft, [...routes(options), ...(options.jacyOnly ? [] : (options.nodes || []).slice(0, 2))])
      : measureRoutes(options, draft));
    parentPort.postMessage(result);
  } catch (error) { parentPort.postMessage({ error: error.message }); }
}
