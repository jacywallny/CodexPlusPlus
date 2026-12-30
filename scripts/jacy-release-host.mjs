// Sent over stdin to the chosen host. The GitHub login and release binaries stay on that host.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFile, spawn, spawnSync } from "node:child_process";

const repo = "jacywallny/CodexPlusPlus";
const endpoint = "repos/" + repo + "/releases";

// Progress comes from the gh process's file reads. It includes small unrelated reads
// and can run ahead of the server. Only the GitHub receipt confirms an upload.
const maxUploadMs = 20 * 60_000;
const tickMs = 5_000;
const mib = 1024 * 1024;
const rateOk = n => Number.isFinite(n) && n > 0;

export function watchTransfer(total, routeMbps, fallbackMbps) {
  let samples = [], sawReads = false;
  return (bytes, ms) => {
    const last = samples.at(-1);
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > total || !rateOk(fallbackMbps) ||
        bytes >= total * 0.85 || (last && (bytes < last.bytes || ms <= last.ms || ms - last.ms > 12_000))) {
      samples = [];
      sawReads = false;
      return null;
    }
    if (last && bytes > last.bytes && bytes >= 256 * 1024) sawReads = true;
    samples.push({ bytes, ms });
    while (samples[1]?.ms <= ms - 60_000) samples.shift();
    // Do not abandon a file on a missing/constant counter, a slow handshake, or a short dip.
    if (!sawReads || ms < 60_000 || samples.length < 7 || ms - samples[0].ms < 45_000) return null;
    const elapsedRate = (prev) => (bytes - prev.bytes) * 8 / (ms - prev.ms) / 1000;
    const recent = samples.findLast(sample => ms - sample.ms >= 20_000);
    const sustained = samples.findLast(sample => ms - sample.ms >= 45_000);
    const observed = Math.max(elapsedRate(recent), elapsedRate(sustained));
    // A restart costs a full re-upload, plus connection setup and room for probe optimism.
    const restartMs = 15_000 + total * 8 / (fallbackMbps * 0.6 * 1000);
    if (restartMs >= maxUploadMs || fallbackMbps <= 3 * observed) return null;
    if (bytes - sustained.bytes < 64 * 1024) {
      return "上传停滞切换备用线路";
    }
    // A complete recent pause uses the longer stall window above. Otherwise a
    // single retry/backoff at the tail of a fast burst can look like low speed.
    if (bytes === recent.bytes || !rateOk(routeMbps) || observed >= routeMbps / 3) return null;
    const remainingMs = (total - bytes) * 8 / (observed * 1000);
    return remainingMs > restartMs * 1.5 + 30_000 ? "上传持续过慢切换备用线路" : null;
  };
}

function readGhCounter(pid, receive) {
  if (process.platform !== "win32" || !Number.isSafeInteger(pid) || pid <= 0) {
    receive(null);
    return;
  }
  // Query only the gh process started by this node instance. A failed query loses
  // one sample, never cancels the upload. No GitHub or proxy variables go to pwsh.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(systemroot|windir|path|pathext|temp|tmp|userprofile|localappdata|appdata|programfiles|programdata|psmodulepath)$/i.test(key)));
  const command = "$ErrorActionPreference='Stop'; " +
    "$p = Get-CimInstance -ClassName Win32_Process -Property ReadTransferCount -OperationTimeoutSec 3 " +
    '-Filter "ProcessId=' + pid + ' AND ParentProcessId=' + process.pid + ' AND Name=\'gh.exe\'"; ' +
    "if ($null -ne $p.ReadTransferCount) { [Console]::Write($p.ReadTransferCount) }";
  return execFile("pwsh.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    { env, windowsHide: true, timeout: 4_000, maxBuffer: 4096 }, (error, stdout) => {
      const value = !error && /^\d+$/.test(stdout.trim()) ? Number(stdout) : null;
      receive(Number.isSafeInteger(value) ? value : null);
    });
}

const requestError = text => text?.match(/HTTP \d{3}|TLS handshake timeout|EOF|reset|timeout/i)?.[0] || "GitHub 请求失败";

export function uploadFile({ args, env, total, routeMbps, fallbackMbps, report }, {
  launch = spawn, read = readGhCounter, now = () => performance.now(), every = setInterval,
} = {}) {
  return new Promise((resolve, reject) => {
    const start = now();
    const gh = launch("gh", args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const evaluate = watchTransfer(total, routeMbps, fallbackMbps);
    let output = "", errors = "", reason = "", reader, interval, done = false;
    function stop(message) {
      if (done || reason || gh.exitCode !== null || gh.signalCode !== null) return;
      reason = message;
      gh.kill();
    }
    const deadline = setTimeout(() => stop("ETIMEDOUT"), maxUploadMs);
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearInterval(interval);
      reader?.kill();
      if (error) return reject(error);
      try { resolve(JSON.parse(output)); }
      catch { reject(new Error("上传回执格式错误")); }
    }
    gh.stdout.setEncoding("utf8").on("data", chunk => {
      if (output.length + chunk.length > 1_048_576) stop("上传回执过大");
      else output += chunk;
    });
    gh.stderr.setEncoding("utf8").on("data", chunk => { errors = (errors + chunk).slice(-4096); });
    gh.once("error", () => finish(new Error("上传进程异常")));
    gh.once("close", code => finish(reason || code !== 0 ? new Error(reason || requestError(errors)) : null));
    if (total < mib) return;
    interval = every(() => {
      if (reader || done || reason || gh.exitCode !== null || gh.signalCode !== null) return;
      reader = read(gh.pid, count => {
        reader = undefined;
        if (done || reason || gh.exitCode !== null || gh.signalCode !== null) return;
        const ms = Math.round(now() - start);
        const bytes = Number.isSafeInteger(count) && count >= 0 ? Math.min(count, total) : null;
        report({ bytes, total, ms });
        const decision = evaluate(bytes, ms);
        if (decision) stop(decision);
      });
    }, tickMs);
  });
}

function uploadEnv(route) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy|gh_debug)$/i.test(key)) delete env[key];
  }
  if (route.mode === "proxy") env.HTTP_PROXY = env.HTTPS_PROXY = "http://127.0.0.1:" + route.port;
  else env.NO_PROXY = "*";
  return env;
}

function summary(d) {
  const { id, tag_name, target_commitish, draft, name, prerelease, published_at, assets } = d;
  return { id, tag_name, target_commitish, draft, name, prerelease, published_at, body: d.body,
    assets: assets.map(({ name, size, state, digest }) => ({ name, size, state, digest })) };
}

const currentJob = typeof job === "undefined" ? null : job;

async function execute({ tag, head, stage, setupOnly, body, route, op, id, file, fallbackMbps, draftKey, runId }) {
  if (!/^v\d+\.\d+\.\d+(?:\.[1-9]\d*)?$/.test(tag) || !/^[0-9a-f]{40}$/.test(head)) throw new Error("版本或提交格式错误");
  const basename = "CodexPlusPlus-" + tag.slice(1) + "-windows-x64";
  const names = [basename + "-setup.exe", ...(setupOnly ? [] : [basename + ".zip"]), "build-info.json"];
  const title = "Codex++ " + tag + " — Windows x64";
  const describe = name => {
    const path = join(stage, name);
    const before = lstatSync(path);
    if (!before.isFile() || !before.size) throw new Error("构建产物尚未就绪");
    const data = readFileSync(path);
    const after = lstatSync(path);
    if (!after.isFile() || before.size !== data.length || after.size !== data.length || before.mtimeMs !== after.mtimeMs) {
      throw new Error("构建产物读取时发生变化");
    }
    return { name, size: data.length, digest: "sha256:" + createHash("sha256").update(data).digest("hex") };
  };
  if (op === "describe") {
    if (setupOnly || file?.name !== basename + ".zip") throw new Error("便携包名称不匹配");
    return describe(file.name);
  }

  function prepare() {
    const info = JSON.parse(readFileSync(join(stage, "build-info.json"), "utf8"));
    if (info.repository !== repo || info.releaseTag !== tag || info.commit !== head ||
        info.validation?.head !== head || runId && info.validation.runId !== runId || !info.validation.build || !info.validation.frontend || !info.validation.rust) {
      throw new Error("构建和验证记录不匹配");
    }
    const files = names.map(describe);
    const hash = f => f.digest.slice(7);
    writeFileSync(join(stage, "SHA256SUMS.txt"), files.map(f => hash(f) + "  " + f.name + "\n").join(""));
    files.push(describe("SHA256SUMS.txt"));
    const assets = files.map(f => ({
      name: f.name, url: "https://github.com/" + repo + "/releases/download/" + tag + "/" + f.name,
      ...(f.name === "SHA256SUMS.txt" ? {} : { sha256: hash(f) }),
    }));
    const latest = { version: tag, url: "https://github.com/" + repo + "/releases/tag/" + tag, body, assets };
    writeFileSync(join(stage, "latest.json"), JSON.stringify(latest, null, 2) + "\n");
    files.push(describe("latest.json"));
    return files;
  }

  function api(method, url, input) {
    const args = ["api", "--method", method, url];
    if (input) args.push("--input", "-");
    const r = spawnSync("gh", args, { input: input && JSON.stringify(input), env: uploadEnv(route),
      timeout: 30000, windowsHide: true, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(r.error?.code || requestError(r.stderr));
    return JSON.parse(r.stdout);
  }

  if (op === "prepare") return prepare();
  if (op === "find") {
    const drafts = api("GET", endpoint + "?per_page=30").filter(r => r.tag_name === tag);
    return drafts.map(summary);
  }
  if (op === "create" && !/^[a-f0-9-]{36}$/.test(draftKey)) throw new Error("草稿标识无效");
  if (op === "create") return summary(api("POST", endpoint, {
    tag_name: tag, target_commitish: head, draft: true, name: title, body: body + "\n<!-- codexpp-upload:" + draftKey + " -->",
  }));
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("草稿编号无效");
  const url = endpoint + "/" + id;
  if (op === "read") return summary(api("GET", url));
  if (op === "upload") {
    if (![...names, "SHA256SUMS.txt", "latest.json"].includes(file?.name)) throw new Error("附件名称不匹配");
    const local = describe(file.name);
    if (local.digest !== file.digest || local.size !== file.size) throw new Error("上传前附件校验失败");
    const address = "https://uploads.github.com/" + url + "/assets?name=" + encodeURIComponent(file.name);
    const args = ["api", "--method", "POST", address, "-H", "Content-Type: application/octet-stream",
      "--input", join(stage, file.name)];
    const asset = await uploadFile({ args, env: uploadEnv(route), total: local.size, routeMbps: route.mbps, fallbackMbps,
      report: progress => process.stdout.write(JSON.stringify({ progress }) + "\n"),
    });
    return { name: asset.name, digest: asset.digest, size: asset.size, state: asset.state };
  }
  if (op === "publish") return summary(api("PATCH", url, { draft: false, make_latest: "true", body }));
  throw new Error("未知操作");
}

if (currentJob) {
  try {
    process.stdout.write(JSON.stringify({ value: await execute(currentJob) }) + "\n");
  } catch (e) {
    const safe = /^(HTTP \d{3}|TLS handshake timeout|EOF|reset|timeout|ETIMEDOUT|[\u4e00-\u9fff]+)$/.test(e.message);
    process.stdout.write(JSON.stringify({ error: safe ? e.message : "主机请求或文件检查失败" }) + "\n");
  }
}
