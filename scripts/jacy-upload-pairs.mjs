import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

const source = readFileSync(new URL("./jacy-upload-sample.mjs", import.meta.url), "utf8");

// Both workers use the gh account of their own host. Neither sees the other host's credentials.
export async function sampleAsync(route, draft, transport, size) {
  const { host, mode, port } = route;
  const remote = host === "jacy";
  if (!["jacy", "local"].includes(host) || !["direct", "proxy"].includes(mode) ||
      !/^[1-9]\d{0,4}$/.test(port) || +port > 65535 || ![1, 2, 5, 8].includes(size) ||
      !Number.isSafeInteger(draft.id) || draft.id < 1 || !/^codexpp-route-probe-[a-f0-9]{24}$/.test(draft.tag)) {
    throw new Error("无效并发测速参数");
  }
  const name = "speed-" + host + "-" + mode + "-" + randomBytes(12).toString("hex") + ".bin";
  draft.names.add(name);
  const args = ["--input-type=module", "-", String(draft.id), draft.tag, name, mode, port, String(size)];
  const command = remote ? [...transport.commonArgs, "-o", "BatchMode=yes", "-o", "ServerAliveInterval=12",
    "-o", "ServerAliveCountMax=8", transport.target, "node " + args.join(" ")] : args;
  return new Promise(resolve => {
    const fail = error => resolve({ ...route, error });
    const child = spawn(remote ? "ssh" : process.execPath, command, {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true, timeout: size === 1 ? 85000 : 195000,
    });
    let data = "";
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8").on("data", s => { if (data.length < 4096) data += s; });
    child.once("error", () => fail("采样进程启动失败"));
    child.once("close", code => {
      if (code !== 0) return fail("采样进程退出");
      let r;
      try { r = JSON.parse(data); } catch { return fail("采样回执无效"); }
      if (r.name !== name || r.size !== size * 1048576 || !Number.isSafeInteger(r.ms) || r.ms < 1 ||
          !/^sha256:[0-9a-f]{64}$/.test(r.digest)) return fail(r.error || "采样校验失败");
      resolve({ ...route, size, ms: r.ms, mbps: r.size * 8 / r.ms / 1000, digest: r.digest });
    });
    child.stdin.end(source);
  });
}

export async function measurePair(label, routes, draft, transport, size, run = sampleAsync) {
  if (routes.length !== 2) throw new Error("必须指定两条并发上传线路");
  const start = performance.now();
  // Always wait for both writers before removing the draft, including on partial failure.
  const results = await Promise.allSettled(routes.map(async r => run(r, draft, transport, size)));
  const wallMs = Math.ceil(performance.now() - start);
  const streams = results.map((r, i) => r.status === "fulfilled" ? r.value : { ...routes[i], error: "测速异常" });
  const failed = streams.some(r => r.error || r.size !== size || !Number.isSafeInteger(r.ms) || r.ms < 1);
  const ms = failed ? null : Math.max(...streams.map(r => r.ms));
  const mbps = failed ? null : size * 2 * 8388.608 / ms;
  const result = { label, size, streams, wallMs, ms, mbps };
  console.error("[jacy-dev] " + label + " 2 × " + size + " MiB  " +
    (failed ? "未通过" : mbps.toFixed(2) + " Mbps") + "  全程 " + wallMs + " ms");
  return result;
}

export function comparePairs(rounds) {
  const total = label => {
    const valid = rounds.filter(r => r.label === label);
    if (!valid.length || valid.some(r => !r.ms || r.size !== rounds[0].size)) return null;
    const payloadMiB = valid.length * rounds[0].size * 2;
    const wallMs = valid.reduce((s, r) => s + r.wallMs, 0);
    const transferMs = valid.reduce((s, r) => s + r.ms, 0);
    return { count: valid.length, payloadMiB, wallMs, transferMs,
      wallMbps: payloadMiB * 8388.608 / wallMs, mbps: payloadMiB * 8388.608 / transferMs };
  };
  const single = total("single"), split = total("split");
  if (!single || !split || single.count !== split.count) return null;
  return { single, split, timeSaved: 1 - split.wallMs / single.wallMs,
    speedGain: split.wallMbps / single.wallMbps - 1 };
}

export async function benchmarkPairs({ single, local, jacy, transport, size = 2 }, draft, run = sampleAsync) {
  const rounds = [];
  for (const label of ["single", "split", "split", "single"]) {
    const lanes = label === "single" ? [single, single] : [local, jacy];
    rounds.push(await measurePair(label, lanes, draft, transport, size, run));
  }
  return { rounds, comparison: comparePairs(rounds) };
}

// Measure the two hosts together to include any shared uplink bottleneck. The slower
// member of a pair determines completion. Prefer the single host for marginal gains.
export async function chooseLanes(options, draft, candidates, run = sampleAsync) {
  const { transport, setupOnly, localOnly, jacyOnly } = options;
  const samples = [];
  for (let i = 0; i < candidates.length; i += 2) {
    const batch = candidates.slice(i, i + 2);
    const results = await Promise.allSettled(batch.map(r => run(r, draft, transport, 1)));
    results.forEach((out, j) => {
      const r = out.status === "fulfilled" ? out.value : { ...batch[j], error: "采样失败" };
      samples.push(r);
      console.error("[jacy-dev] " + r.host + "/" + (r.node ? "node-" + r.node : r.mode) +
        " " + (r.error || r.mbps.toFixed(2) + " Mbps"));
    });
  }
  const ranked = samples.filter(r => !r.error && r.mbps > 0 && Number.isFinite(r.mbps))
    .sort((a, b) => b.mbps - a.mbps || Number(b.host === "jacy") - Number(a.host === "jacy"));
  if (!ranked.length) throw new Error("没有通过校验的上传线路");
  const winner = ranked[0];
  const other = ranked.find(r => r.host !== winner.host);
  const result = { samples, ranked, winner };
  if (setupOnly || localOnly || jacyOnly || !other) return result;
  const rounds = [];
  // 两台主机初筛接近或速度偏低时，即使 ZIP 已就绪也保留较长样本。
  const zipWaiting = options.packSignal && Atomics.load(new Int32Array(options.packSignal), 0) === 1;
  const clearLead = winner.mbps >= other.mbps * 1.2 && other.mbps >= 2;
  const size = options.pairSize ?? (zipWaiting && clearLead ? 1 : 2);
  const lanes = [winner, other];
  const single = await measurePair("single", [winner, winner], draft, transport, size, run);
  const split = await measurePair("split", lanes, draft, transport, size, run);
  rounds.push(single, split);
  const comparison = comparePairs(rounds);
  // 选大包线路只比较两条 POST 都完成的时间，避免 SSH 启动和草稿查询干扰。
  if (comparison) comparison.transferTimeSaved = (single.ms - split.ms) / single.ms;
  const useSplit = split.ms && (!single.ms || comparison.transferTimeSaved >= 0.1);
  result.rounds = rounds;
  result.comparison = comparison;
  const rest = ranked.filter(r => !lanes.includes(r));
  // 备线按初筛和成功并发复测的较低单流速率估算，不能用峰值或合计带宽。
  const confirm = (route, checks) => ({ ...route,
    confirmedMbps: Math.min(route.mbps, ...checks.map(s => s.size * 8388.608 / s.ms)) });
  const secondary = split.ms ? confirm(other, [split.streams[1]]) : null;
  if (useSplit) {
    const primary = confirm(winner, [split.streams[0]]);
    // 同一轮分流中实际完成得更快的线路传较大的 ZIP，初筛只影响备线估价。
    const [zip, setup] = split.streams[0].ms <= split.streams[1].ms ? [primary, secondary] : [secondary, primary];
    result.lanes = { zip, setup };
    result.ranked = [zip, setup, ...rest];
  } else if (single.ms) {
    const primary = confirm(winner, single.streams);
    result.ranked = secondary ? [primary, secondary, ...rest] : [primary, ...rest];
  } else {
    if (!rest.length) throw new Error("并发复测未通过，停止发布");
    result.ranked = rest;
  }
  result.winner = result.ranked[0];
  return result;
}
