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

function track(counter, route = 8, fallback = 5, total = size, until = 360) {
  const watch = watchTransfer(total, route, fallback);
  for (let seconds = 5; seconds <= until; seconds += 5) {
    const reason = watch(counter(seconds), seconds * 1000);
    if (reason) return { reason, seconds };
  }
  return null;
}

test("启动缓慢、无法测量、计数器停用与无可靠备线时不抢停", () => {
  for (const counter of [() => null, () => 0, () => 700_000, () => size, () => NaN,
    seconds => Math.min(seconds * 10000, 256 * 1024 - 1),
    seconds => seconds % 20 === 0 ? null : seconds * 10000,
    seconds => seconds % 20 * 120000,
    seconds => seconds < 50 ? 0 : (seconds - 50) * 900000]) {
    assert.equal(track(counter), null);
  }
  for (const backup of [null, NaN, Infinity, 0, -1, 0.2, 0.4]) {
    assert.equal(track(seconds => Math.min(seconds, 15) * 500000, 8, backup), null);
  }
  assert.equal(track(seconds => seconds * 50000, 8, 8, size, 55), null);
});

test("有效读数连续 150 秒完全没有增长才切线，整包重传须留出 15 秒且备线速率按六折计", () => {
  const stopped = seconds => Math.min(seconds, 20) * 400000;
  const expected = { reason: "上传停滞切换备用线路", seconds: 170 };
  assert.deepEqual(track(stopped), expected);
  const minimum = size * 8 / ((1200 - 15) * 0.6 * 1e6);
  assert.equal(track(stopped, 8, minimum - 0.001), null);
  assert.deepEqual(track(stopped, 8, minimum + 0.001), expected);
  assert.deepEqual(track(s => Math.min(s * 32768, 256 * 1024)), { ...expected, seconds: 160 });
});

test("已读到 70% 时即使停滞也保留原连接", () => {
  const boundary = size * 0.70;
  const plateau = bytes => seconds => seconds < 20 ? seconds * mib : bytes;
  assert.equal(track(plateau(boundary - 1)).seconds, 170);
  for (const bytes of [boundary, boundary + 1, size - 1, size]) {
    assert.equal(track(plateau(bytes)), null);
  }
});

test("复现上轮 ZIP 两次慢速增长，1 MiB 初筛较快也不抢停", () => {
  // 只知道日志中的整数百分比。在两个事件之间按 5 秒间隔补齐相同读数。
  const total = 59_511_174;
  const traces = [
    { route: 1.08, fallback: 1.02, until: 88, events: [[8, 1], [23, 2], [43, 4], [63, 5], [78, 7]] },
    { route: 1.02, fallback: 0.99, until: 106, events: [[6, 0], [21, 1], [36, 2], [51, 3], [66, 5], [81, 6], [96, 7]] },
  ];
  for (const { route, fallback, until, events } of traces) {
    const watch = watchTransfer(total, route, fallback);
    for (let s = events[0][0]; s <= until; s += 5) {
      const pct = events.findLast(([at]) => at <= s)[1];
      assert.equal(watch(Math.ceil(total * pct / 100), s * 1000), null);
    }
  }
  assert.equal(track(s => s * 40000), null);
  assert.equal(track(s => mib + s), null);
  assert.equal(track(s => s * 600000), null);
});

test("短暂停顿后即使只恢复一字节，也从最后一次增长重新计时", () => {
  const paused = seconds => Math.min(seconds, 20) * 400000 + Number(seconds >= 165);
  assert.deepEqual(track(paused), { reason: "上传停滞切换备用线路", seconds: 315 });
  assert.equal(track(s => paused(s) + Math.max(0, s - 165)), null);
});

test("恰好相隔十二秒的读数仍有效，停滞不足 150 秒时不抢停", () => {
  const watch = watchTransfer(size, 8, 5);
  assert.equal(watch(0, 5000), null);
  for (let ms = 10000; ms <= 154000; ms += 12000) assert.equal(watch(mib, ms), null);
  assert.equal(watch(mib, 159999), null);
  assert.equal(watch(mib, 160000), "上传停滞切换备用线路");
});

test("计数回退、缺测、乱序和超过十二秒的间隔使旧停滞窗口失效", () => {
  for (const [bytes, at] of [[null, 160], [NaN, 160], [-1, 160], [size + 1, 160],
    [mib - 1, 160], [mib, 155], [mib, 154], [mib, 168]]) {
    const watch = watchTransfer(size, 8, 5);
    for (let s = 5; s <= 155; s += 5) assert.equal(watch(s < 10 ? 0 : mib, s * 1000), null);
    assert.equal(watch(bytes, at * 1000), null);
    // 恢复采样后始终是该次读数，不能把启动时的固定值算作二次有效增长。
    const value = bytes === mib - 1 ? mib - 1 : mib;
    for (let s = at > 165 ? 170 : 165; s <= 340; s += 5) assert.equal(watch(value, s * 1000), null);
    assert.equal(watch(value + mib, 345000), null);
    for (let s = 350; s < 495; s += 5) assert.equal(watch(value + mib, s * 1000), null);
    assert.equal(watch(value + mib, 495000), "上传停滞切换备用线路");
  }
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
  for (let i = 5; i <= 165; i += 5) run.sample(i, Math.min(i, 20) * 400000);
  assert.equal(run.kills(), 0);
  run.sample(170, 8000000);
  assert.equal(run.kills(), 1);
  await assert.rejects(run.result, /上传停滞/);
  assert.equal(run.kills(), 1);
  assert.equal(run.progress.length, 34);
  assert.deepEqual(run.progress.at(-1), { total: size, bytes: 8000000, ms: 170000 });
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
