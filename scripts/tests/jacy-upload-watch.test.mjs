import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import test from "node:test";
import { uploadFile, watchTransfer } from "../jacy-release-host.mjs";

const mib = 1024 * 1024;
const size = 60 * mib;
const digest = data => "sha256:" + createHash("sha256").update(data).digest("hex");

function track(counter, route = 8, fallback = 5, total = size, until = 90) {
  const watch = watchTransfer(total, route, fallback);
  for (let seconds = 5; seconds <= until; seconds += 5) {
    const reason = watch(counter(seconds), seconds * 1000);
    if (reason) return { reason, seconds };
  }
  return null;
}

test("启动缓慢、无法测量、计数器停用与无可靠备线时不抢停", () => {
  for (const counter of [() => null, () => 0, () => 700_000, () => size, () => NaN,
    seconds => seconds % 20 === 0 ? null : seconds * 10000,
    seconds => seconds % 20 * 120000,
    seconds => seconds < 50 ? 0 : (seconds - 50) * 900000]) {
    assert.equal(track(counter), null);
  }
  for (const backup of [null, NaN, 0, -1, 0.2, 0.4]) {
    assert.equal(track(seconds => Math.min(seconds, 15) * 500000, 8, backup), null);
  }
  assert.equal(track(seconds => seconds * 50000, 8, 8, size, 55), null);
});

test("中途停滞满四十五秒，只有实测备线能承担重传时才切换", () => {
  const stopped = seconds => Math.min(seconds, 20) * 400000;
  assert.deepEqual(track(stopped), { reason: "上传停滞切换备用线路", seconds: 65 });
  assert.equal(track(stopped, 8, 0.5), null);
  assert.equal(track(seconds => size * 0.85 + 10000 * seconds), null);
});

test("持续显著慢于实测值且计入整包重传仍划算才换线，保留正在恢复的传输", () => {
  const slow = seconds => seconds * 40000;
  assert.deepEqual(track(slow), { reason: "上传持续过慢切换备用线路", seconds: 60 });
  assert.equal(track(slow, 0.5, 5), null);
  assert.equal(track(slow, 8, 0.9), null);
  assert.equal(track(slow, 8, 5, 4 * mib), null);
  assert.equal(track(s => slow(s) + Math.max(0, s - 40) * mib), null);
  assert.equal(track(s => s * 600000), null);
});

function fakeUpload({ total = size, backup = 5 } = {}) {
  const gh = new EventEmitter();
  Object.assign(gh, { pid: 47, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough() });
  let elapsed = 0, pendingRead = null, tick = null, kills = 0;
  const progress = [];
  gh.kill = () => {
    kills++;
    gh.signalCode = "SIGTERM";
    gh.emit("close", null);
  };
  const result = uploadFile({
    args: ["api", "--input", "fixture"], env: {}, total, routeMbps: 8, fallbackMbps: backup,
    report: row => progress.push(row),
  }, {
    launch: (exe, args, options) => {
      assert.equal(exe, "gh");
      assert.equal(options.windowsHide, true);
      assert.deepEqual(args, ["api", "--input", "fixture"]);
      return gh;
    },
    now: () => elapsed,
    every(fn, ms) { assert.equal(ms, 5000); tick = fn; },
    read(pid, cb) { assert.equal(pid, gh.pid); pendingRead = cb; return { kill() {} }; },
  });
  return {
    result, progress, kills: () => kills,
    sample(seconds, counter) {
      elapsed = seconds * 1000;
      pendingRead = null;
      tick?.();
      pendingRead?.(counter);
    },
    close(code, text = "{}", err = "") {
      gh.stdout.write(text);
      gh.stderr.write(err);
      gh.exitCode = code;
      gh.emit("close", code);
    },
  };
}

test("只结束本次创建的 gh，并等待进程关闭后向上层返回补传原因", async () => {
  const run = fakeUpload();
  for (let i = 5; i <= 70; i += 5) run.sample(i, Math.min(i, 20) * 400000);
  await assert.rejects(run.result, /上传停滞/);
  assert.equal(run.kills(), 1);
  assert.equal(run.progress.length, 13);
  assert.deepEqual(run.progress.at(-1), { total: size, bytes: 8000000, ms: 65000 });
});

test("文件预读完不代表 GitHub 已成功，计数不可用时报告未知并等最终回执", async () => {
  const run = fakeUpload();
  run.sample(5, null);
  for (let seconds = 10; seconds <= 90; seconds += 5) run.sample(seconds, size + 68000);
  assert.deepEqual(run.progress[0], { total: size, bytes: null, ms: 5000 });
  assert.equal(run.progress.at(-1).bytes, size);
  assert.equal(run.kills(), 0);
  run.close(0, '{"state":"uploaded"}');
  assert.deepEqual(await run.result, { state: "uploaded" });
});

test("小附件不轮询，错误仅返回允许的状态，忽略 gh 原始输出", async () => {
  const run = fakeUpload({ total: 2048 });
  run.sample(5, 100);
  assert.equal(run.progress.length, 0);
  run.close(1, "", "fixture private path... HTTP 503 ... fixture private data");
  await assert.rejects(run.result, { message: "HTTP 503" });
  const malformed = fakeUpload();
  malformed.close(0, "fixture private response");
  await assert.rejects(malformed.result, { message: "上传回执格式错误" });
});

const source = readFileSync(new URL("../jacy-release-host.mjs", import.meta.url), "utf8");
const zip = "CodexPlusPlus-1.2.3.4-windows-x64.zip";
const input = { tag: "v1.2.3.4", head: "1".repeat(40), stage: "fixture", op: "describe", file: { name: zip } };

// Exercise the same self-contained stdin entrypoint used over SSH. Never invoke gh or write files.
function stdinJob(job, bytes = "ZIP", changed = false) {
  const fixtures = [
    'import fs from "node:fs"; import cp from "node:child_process";',
    'import { syncBuiltinESMExports } from "node:module";',
    'cp.spawn = cp.spawnSync = () => { throw new Error("network forbidden"); };',
    'const data = Buffer.from(' + JSON.stringify(bytes) + ');',
    'let stamp = 0;',
    'fs.readFileSync = () => data;',
    'fs.lstatSync = () => ({ isFile: () => true, size: data.length, mtimeMs: ' + (changed ? 'stamp++' : 'stamp') + ' });',
    'syncBuiltinESMExports();',
    'const job = ' + JSON.stringify(job) + ';',
  ];
  const proc = spawnSync(process.execPath, ["--input-type=module", "-"], {
    input: fixtures.join("\n") + "\n" + source, encoding: "utf8", windowsHide: true, timeout: 10_000,
    env: { SystemRoot: process.env.SystemRoot || "" },
  });
  assert.equal(proc.status, 0, proc.stderr);
  const lines = proc.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  return JSON.parse(lines[0]);
}

test("远端 stdin 单独读取同版本 ZIP，无需安装包或完整清单", () => {
  assert.deepEqual(stdinJob(input), { value: { name: zip, size: 3, digest: digest("ZIP") } });
  for (const name of ["../../fixture.zip", "build-info.json", zip.replace("1.2", "3.4")]) {
    assert.match(stdinJob({ ...input, file: { name } }).error, /名称不匹配/);
  }
  assert.match(stdinJob({ ...input, setupOnly: true }).error, /名称不匹配/);
  assert.match(stdinJob(input, "").error, /尚未就绪/);
  assert.match(stdinJob(input, "ZIP", true).error, /读取时发生变化/);
});

test("上传前复核文件摘要和大小，不一致时不启动 gh", () => {
  const current = { name: zip, size: 3, digest: digest("ZIP") };
  for (const patch of [{ size: 5 }, { digest: digest("other") }]) {
    const reply = stdinJob({ ...input, op: "upload", id: 1, route: { mode: "direct" }, file: { ...current, ...patch } });
    assert.match(reply.error, /上传前附件校验失败/);
  }
});

test("stdin 模拟 Windows 子进程读数，进度独立成行且结束时只给原始回执字段", () => {
  const file = { name: zip, size: mib, digest: digest(Buffer.alloc(mib)) };
  const job = { ...input, op: "upload", id: 1, route: { mode: "direct" }, file };
  const fixtures = [
    'import fs from "node:fs"; import cp from "node:child_process";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { EventEmitter } from "node:events"; import { PassThrough } from "node:stream";',
    'import assert from "node:assert/strict";',
    'const job = ' + JSON.stringify(job) + ';',
    'Object.defineProperty(process, "platform", { value: "win32" });',
    'const gh = Object.assign(new EventEmitter(), { pid: 9305, exitCode: null, signalCode: null,',
    '  stdout: new PassThrough(), stderr: new PassThrough() });',
    'cp.spawnSync = () => { throw new Error("network forbidden"); };',
    'cp.spawn = exe => { assert.equal(exe, "gh"); return gh; };',
    'cp.execFile = (exe, args, opts, cb) => {',
    '  assert.equal(exe, "pwsh.exe"); assert.equal(opts.windowsHide, true);',
    '  assert.ok(args.at(-1).includes("ProcessId=9305 AND ParentProcessId=" + process.pid));',
    '  assert.ok(args.at(-1).includes("ReadTransferCount"));',
    '  assert.ok(args.at(-1).includes("gh.exe"));',
    '  assert.equal(opts.env.GH_TOKEN, undefined);',
    '  queueMicrotask(() => { cb(null, "123456");',
    '    gh.stdout.write(JSON.stringify({ ...job.file, state: "uploaded", privateField: "ignored" }));',
    '    gh.exitCode = 0; gh.emit("close", 0); });',
    '  return { kill() {} };',
    '};',
    'fs.readFileSync = () => Buffer.alloc(job.file.size);',
    'fs.lstatSync = () => ({ isFile: () => true, size: job.file.size, mtimeMs: 0 });',
    'globalThis.setInterval = fn => { queueMicrotask(fn); };',
    'syncBuiltinESMExports();',
  ];
  const proc = spawnSync(process.execPath, ["--input-type=module", "-"], {
    input: fixtures.join("\n") + "\n" + source, encoding: "utf8", windowsHide: true, timeout: 10_000,
    env: { SystemRoot: process.env.SystemRoot || "", GH_TOKEN: "fixture" },
  });
  assert.equal(proc.status, 0, proc.stderr);
  const rows = proc.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].progress, { bytes: 123456, total: mib, ms: rows[0].progress.ms });
  assert.ok(Number.isInteger(rows[0].progress.ms));
  assert.deepEqual(rows[1], { value: { ...file, state: "uploaded" } });
});
