import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { routeLabel } from "./jacy-upload.mjs";

const source = readFileSync(new URL("./jacy-release-host.mjs", import.meta.url), "utf8");

// Never interpolate paths, release text or credentials into the SSH command.
export function runOnHost(transport, job, log = console.error) {
  const remote = job.route.host === "jacy";
  const args = remote ? [...transport.commonArgs, "-o", "BatchMode=yes", "-o", "ServerAliveInterval=12",
    "-o", "ServerAliveCountMax=8", transport.target, "node --input-type=module -"] : ["--input-type=module", "-"];
  return new Promise((ok, fail) => {
    const child = spawn(remote ? "ssh" : process.execPath, args, {
      windowsHide: true, stdio: ["pipe", "pipe", "ignore"], timeout: job.op === "upload" ? 1230000 : 65000,
    });
    let data = "", result, invalid = false, lastLog = 0;
    function receive(line) {
      if (invalid || !line.trim()) return;
      try {
        const message = JSON.parse(line);
        if (result) throw new Error();
        if (!message.progress) {
          if (!("value" in message || typeof message.error === "string")) throw new Error();
          result = message;
          return;
        }
        const { total, bytes, ms } = message.progress;
        if (job.op !== "upload" || total !== job.file.size || !Number.isSafeInteger(ms) || ms <= 0 ||
            (bytes !== null && (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > total))) throw new Error();
        if (!lastLog || ms - lastLog >= 15000) {
          lastLog = ms;
          const progress = bytes === null ? "等待回执" : "已读约 " + Math.floor(bytes / total * 100) + "%";
          log("[jacy-dev] " + routeLabel(job.route) + " " + job.file.name + " " + progress + " / " + Math.round(ms / 1000) + "s");
        }
      } catch { invalid = true; }
    }
    child.stdout.setEncoding("utf8").on("data", chunk => {
      data += chunk;
      const parts = data.split("\n");
      data = parts.pop();
      for (const line of parts) receive(line);
      if (data.length > 8388608) { invalid = true; data = ""; }
    });
    child.stdin.on("error", () => {});
    child.once("error", () => fail(new Error("上传主机无法启动")));
    child.once("close", code => {
      if (code !== 0) return fail(new Error("上传主机退出 " + code));
      receive(data);
      if (invalid || !result) return fail(new Error("主机未返回有效回执"));
      if (result.error) fail(new Error(result.error));
      else ok(result.value);
    });
    child.stdin.end("const job = " + JSON.stringify(job) + ";\n" + source);
  });
}

export function missingFiles(release, state, allowPublished = false) {
  if (!Number.isSafeInteger(state.id) || state.id < 1 || release?.id !== state.id ||
      release.tag_name !== state.tag || release.target_commitish !== state.head ||
      release.name !== "Codex++ " + state.tag + " — Windows x64" || release.prerelease !== false ||
      !Array.isArray(release.assets) ||
      !(release.draft === true && !release.published_at ||
        allowPublished && release.draft === false && release.published_at)) {
    throw new Error("草稿身份、目标提交或发布状态不匹配，拒绝操作");
  }
  if (state.key) {
    const body = state.body + (release.draft ? "\n<!-- codexpp-upload:" + state.key + " -->" : "");
    const normalize = s => s?.replaceAll("\r\n", "\n").trimEnd();
    if (normalize(release.body) !== normalize(body)) throw new Error("草稿正文或本次上传标识不匹配");
  }
  const missing = new Map(state.files.map(f => [f.name, f]));
  for (const asset of release.assets) {
    const local = missing.get(asset.name);
    if (!local || asset.state !== "uploaded" || asset.size !== local.size || asset.digest !== local.digest) {
      throw new Error("附件冲突、未完成或校验失败，保留原件并停止：" + asset.name);
    }
    missing.delete(asset.name);
  }
  return [...missing.values()];
}

function sameFiles(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((f, i) =>
    f.name === right[i].name && f.digest === right[i].digest && f.size === right[i].size);
}

export function releaseJournal(tag) {
  const path = resolve("dist", "jacy-release", tag, "upload-state.json");
  return {
    load: () => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null,
    save(state) {
      mkdirSync(dirname(path), { recursive: true });
      const pending = path + "." + process.pid + ".tmp";
      writeFileSync(pending, JSON.stringify(state, null, 2) + "\n", { flag: "wx" });
      renameSync(pending, path);
    },
  };
}

// 每个文件只有首次尝试可主动换线。初筛线路仍可在实际失败后用于补传。
export function uploadAttemptPlan(first, ranked, attempt) {
  const order = [first, ...ranked.filter(r => routeLabel(r) !== routeLabel(first))];
  return { route: order[attempt % order.length],
    fallbackMbps: attempt === 0 ? order[1]?.confirmedMbps : undefined };
}

// A ZIP can start after validation while NSIS still runs. The temporary journal
// binds that single file, never authorizes publishing an incomplete release.
export async function publishRelease({ tag, head, body, setupOnly, ranked, lanes, earlyZip,
  prepare, request, validate = () => {}, journal = releaseJournal(tag), wait = delay, log = console.error }) {
  const previous = journal.load();
  if (previous && (previous.tag !== tag || previous.head !== head || previous.setupOnly !== setupOnly ||
      previous.body !== body)) throw new Error("本地发布记录与当前输入不符");
  if (previous?.id != null && (!Number.isSafeInteger(previous.id) || previous.id < 1)) throw new Error("本地草稿编号无效");
  if (!ranked?.length) throw new Error("没有已验证的上传线路");
  if (earlyZip && (previous || setupOnly || !earlyZip.file?.name.endsWith(".zip"))) throw new Error("无效的提前上传参数");
  const primary = ranked[0];
  const zipRoute = lanes?.zip ?? primary;
  const setupRoute = lanes?.setup ?? primary;
  const files = earlyZip ? [earlyZip.file] : await prepare(primary);
  const matchesPartial = (partial, all) => partial.length === 1 && partial[0].name.endsWith(".zip") &&
    sameFiles(partial, all.filter(f => f.name.endsWith(".zip")));
  if (!files?.length || previous && !(previous.pendingPack
    ? matchesPartial(previous.files, files) : sameFiles(previous.files, files))) {
    throw new Error("构建产物与原记录不一致");
  }
  if (previous && !previous.key) throw new Error("缺少本次上传标识，不能自动接管旧草稿");
  const state = { tag, head, body, setupOnly, files, id: previous?.id ?? null,
    key: previous?.key ?? randomUUID(), pendingPack: Boolean(earlyZip) };
  const checked = new Map();
  if (!earlyZip) checked.set(primary.host, Promise.resolve());
  async function ensure(route) {
    if (!checked.has(route.host)) {
      checked.set(route.host, Promise.resolve(prepare(route)).then(other => {
        if (!sameFiles(state.files, other)) throw new Error("备用主机产物不一致");
      }));
    }
    await checked.get(route.host);
  }

  let control = 0;
  const send = op => request(ranked[control % ranked.length], op, state.id, undefined, undefined, state.key);
  async function read(op = "read") {
    for (let i = 0; ; i++) {
      try { return await send(op); } catch (e) {
        if (i >= 2) throw e;
        control++;
        await wait(1000 * (i + 1));
      }
    }
  }
  if (state.id === null) {
    journal.save(state);
    const matches = await read("find");
    if (!previous && matches.length) throw new Error("发现非本次创建的同版本草稿，停止");
    if (matches.length > 1) throw new Error("同版本草稿不唯一");
    let draft = matches[0];
    if (!draft) {
      try { draft = await send("create"); } catch (e) {
        const found = await read("find");
        if (found.length !== 1) throw e;
        draft = found[0];
      }
    }
    state.id = draft.id;
    missingFiles(draft, state);
    journal.save(state);
  }
  const initial = missingFiles(await read(), state);
  journal.save(state);
  log("[jacy-dev] 已锁定发布草稿 " + state.id);
  const active = new Set();
  async function verifiedMissing() {
    // A sibling may still have a GitHub starter entry while uploading. Only its
    // own in-flight marker is tolerated here, never at the final publish gate.
    for (let i = 0; ; i++) {
      const remote = await read();
      const assets = remote.assets.filter(a => !(a.state === "starter" && active.has(a.name)));
      if (i < 2 && assets.some(a => a.state === "starter")) {
        await wait(1500 * (i + 1));
        continue;
      }
      return missingFiles({ ...remote, assets }, state);
    }
  }
  async function transfer(file, first, prechecked = false) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { route, fallbackMbps } = uploadAttemptPlan(first, ranked, attempt);
      if (attempt) {
        await wait(1000 * attempt);
        if (!(await verifiedMissing()).some(f => f.name === file.name)) return;
        log("[jacy-dev] 补传 " + file.name + " 改用 " + routeLabel(route));
      }
      if (!prechecked || attempt) {
        if (state.pendingPack) await complete;
        if (!checked.has(route.host)) await ensure(route);
        else if (route.host !== primary.host) await checked.get(route.host);
      }
      log("[jacy-dev] " + routeLabel(route) + " 上传 " + file.name);
      active.add(file.name);
      try {
        const result = await request(route, "upload", state.id, file, fallbackMbps);
        if (result?.name !== file.name || result.state !== "uploaded" || result.size !== file.size ||
            result.digest !== file.digest) throw new Error("回执不匹配");
        log("[jacy-dev] 已核验 " + file.name);
        return;
      } catch (error) {
        log("[jacy-dev] " + file.name + " " + error.message + "，复查同一草稿");
      } finally { active.delete(file.name); }
    }
    if ((await verifiedMissing()).some(f => f.name === file.name)) throw new Error("保留草稿，仍缺少 " + file.name);
  }
  const complete = earlyZip ? (async () => {
    await earlyZip.ready();
    const full = await prepare(primary);
    if (!matchesPartial(files, full)) throw new Error("提前上传的 ZIP 与完整构建不一致");
    state.files = full;
    state.pendingPack = false;
    checked.set(primary.host, Promise.resolve());
    journal.save(state);
  })() : Promise.resolve();
  const tasks = [];
  if (earlyZip && initial.length) tasks.push(transfer(files[0], zipRoute, true));
  tasks.push((async () => {
    await complete;
    const pending = earlyZip ? state.files.filter(f => f.name !== earlyZip.file.name) : initial;
    const large = pending.filter(f => /\.(exe|zip)$/.test(f.name));
    const small = pending.filter(f => !large.includes(f));
    const jobs = large.map(file => transfer(file, file.name.endsWith(".zip") ? zipRoute : setupRoute));
    jobs.push((async () => { for (const file of small) await transfer(file, primary); })());
    await drain(jobs);
  })());
  await drain(tasks);
  for (let i = 0; i < 3; i++) {
    const pending = missingFiles(await read(), state);
    if (pending.length || state.pendingPack) throw new Error("保留草稿，仍缺少 " + pending.map(f => f.name).join(", "));
    await validate();
    try { await send("publish"); } catch { log("[jacy-dev] 公开请求未确认，正在复查原草稿"); }
    const result = await read();
    if (missingFiles(result, state, true).length) throw new Error("发布时附件发生变化");
    if (!result.draft) return result;
    control++;
    await wait(2000 * (i + 1));
  }
  throw new Error("未确认发布，保留已上传的附件和草稿编号");
}

async function drain(jobs) {
  const failed = (await Promise.allSettled(jobs)).find(r => r.status === "rejected");
  if (failed) throw failed.reason;
}
