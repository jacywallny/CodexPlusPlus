import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runPackStream } from "../jacy-pack-stream.mjs";

const exe = "a1".repeat(32);
const zip = "b2".repeat(32);
const ready = "JACY_ZIP_READY=" + zip;
const final = "JACY_RELEASE_PACKAGED=" + exe;
const script = "Write-Output '本地仿真'\n#" + "x".repeat(5400);
const transport = { target: "fixture", commonArgs: ["-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=30"] };

// 完全模拟两个进程。这里不执行 ssh、scp 或 PowerShell。
function fixture({ run, output = final, uploadExit = 0, cleanupExit = 0, startError = false } = {}) {
  const calls = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    const commandText = command === "ssh" ? Buffer.from(args.at(-1).split(" ").at(-1), "base64").toString("utf16le") : "";
    const action = command === "scp" ? "upload" : options.stdio[1] === "pipe" ? "build" : "cleanup";
    const source = action === "upload" ? readFileSync(args.at(-2), "utf8") : null;
    calls.push({ action, command, args, options, commandText, source });
    const close = (code = 0) => setImmediate(() => child.emit("close", code));
    setImmediate(() => {
      if (action === "upload") return close(uploadExit);
      if (action === "cleanup") return close(cleanupExit);
      if (startError) {
        child.emit("error", new Error("private simulation text"));
        return close(-1);
      }
      if (run) return run(child, close);
      child.stdout.end(output);
      close();
    });
    return child;
  };
  return { calls, spawn };
}

test("ZIP 分块到达即通知，打包回执和 SSH close 都到达后才成功", async () => {
  let release, finish, notify;
  const announced = new Promise(resolve => { notify = resolve; });
  const staged = new Promise(resolve => { release = resolve; });
  const received = [];
  const f = fixture({ run(child, close) {
    child.stdout.write("noise " + ready + "\n" + "x".repeat(5000));
    child.stdout.write(ready + "\n" + ready.slice(0, 9));
    child.stdout.write(ready.slice(9) + "\r");
    child.stdout.write("\n");
    finish = () => {
      child.emit("exit", 0);
      child.stdout.end(final);
      setImmediate(() => { release(); close(); });
    };
  } });
  let done = false;
  const result = runPackStream({ transport, script, onZipReady(hash) { received.push(hash); notify(); } }, f.spawn)
    .finally(() => { done = true; });
  await announced;
  assert.deepEqual(received, [zip]);
  assert.equal(done, false);
  assert.equal(existsSync(f.calls[0].args.at(-2)), false);
  finish();
  await staged;
  assert.equal(done, false);
  assert.deepEqual(await result, { exeHash: exe, zipHash: zip });
  assert.deepEqual(f.calls.map(c => c.action), ["upload", "build"]);
  const [upload, build] = f.calls;
  assert.equal(upload.source, "\uFEFF" + script + "\n");
  assert.match(upload.args.at(-1), /^fixture:E:\/codexpp-preflight\/jacy-pack-[a-f0-9-]{36}\.ps1$/);
  assert.ok(build.commandText.includes(upload.args.at(-1).slice("fixture:".length)));
  assert.match(build.commandText, /finally .*Remove-Item -LiteralPath/);
  for (const { args, options, commandText } of f.calls) {
    assert.equal(options.windowsHide, true);
    assert.equal(options.stdio[2], "ignore");
    assert.ok(args.includes("BatchMode=yes"));
    assert.ok(args.includes("ConnectTimeout=8"));
    assert.ok(args.includes("ServerAliveCountMax=4"));
    assert.deepEqual(args.filter(a => a.startsWith("ServerAliveInterval")), ["ServerAliveInterval=30"]);
    assert.doesNotMatch(args.join(" ") + commandText, /本地仿真/);
  }
  assert.deepEqual(transport.commonArgs, ["-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=30"]);
});

test("两个仅安装包构建使用独立临时文件，不需要 ZIP 回执", async () => {
  const f = fixture();
  const jobs = [1, 2].map(() => runPackStream({ transport, script: "echo fixture" }, f.spawn));
  for (const result of await Promise.all(jobs)) assert.deepEqual(result, { exeHash: exe, zipHash: null });
  const entries = f.calls.filter(c => c.action === "upload");
  assert.equal(new Set(entries.map(c => c.args.at(-1))).size, 2);
  assert.ok(entries.every(c => !existsSync(c.args.at(-2))));
});

test("仅转发固定阶段摘要，不回显任意构建输出", async t => {
  const log = t.mock.method(console, "error", () => {});
  const timing = "JACY_TIMING frontend=0.1s, parallel=2.0s, cargo-release=1.23s, pack=1s, total=3.1s";
  const f = fixture({ output: ["untrusted output", "[jacy-dev] 启动 rust", timing, timing + " untrusted output", final].join("\r\n") });
  await runPackStream({ transport, script }, f.spawn);
  assert.deepEqual(log.mock.calls.map(c => c.arguments), [["[jacy-dev] 启动 rust"], [timing]]);
});

test("原脚本非零退出时报告尚未完成的并行阶段与退出码", async t => {
  t.mock.method(console, "error", () => {});
  const f = fixture({ run(child, close) {
    child.stdout.end("[jacy-dev] 启动 preflight\n[jacy-dev] preflight 完成 5 ms\n[jacy-dev] 启动 rust\n" +
      "[jacy-dev] 启动 build\n[jacy-dev] build 完成 50000 ms\nother raw content\n");
    close(13);
  } });
  await assert.rejects(runPackStream({ transport, script }, f.spawn), { message: "JACY ssh 失败 (exit 13)（正在执行 rust）" });
});

test("拒绝缺少、重复、乱序和错误格式的回执，不重复触发回调", async () => {
  for (const [output, count] of [
    [final, 0], [ready, 1], [ready + "\n" + ready + "\n" + final, 1],
    [final + "\n" + ready, 0], [ready + "\n" + final + "\n" + final, 1],
    [ready.toUpperCase() + "\n" + final, 0], [ready + "\n" + final + "x", 1],
  ]) {
    let notified = 0;
    const f = fixture({ output });
    await assert.rejects(runPackStream({ transport, script, onZipReady() { notified++; } }, f.spawn), /回执|未返回/);
    assert.equal(notified, count);
  }
});

test("回调异常也等 SSH 收尾且不回显异常原文", async () => {
  const f = fixture({ output: ready + "\n" + final });
  await assert.rejects(runPackStream({ transport, script, onZipReady() { throw new Error("private"); } }, f.spawn),
    { message: "JACY ZIP 就绪回调失败" });
  assert.deepEqual(f.calls.map(c => c.action), ["upload", "build"]);
});

test("传输失败、启动失败或标记后 SSH 非零退出，仅清理本次脚本，绝不重跑", async () => {
  for (const config of [
    { uploadExit: 1 }, { startError: true },
    { run(child, close) { child.stdout.end(ready + "\n" + final); close(255); } },
  ]) {
    const f = fixture(config);
    await assert.rejects(runPackStream({ transport, script, onZipReady() {} }, f.spawn), /^Error: JACY (scp|ssh) /);
    assert.deepEqual(f.calls.map(c => c.action), config.uploadExit ? ["upload", "cleanup"] : ["upload", "build", "cleanup"]);
    const cleanup = f.calls.at(-1).commandText;
    assert.match(cleanup, /Remove-Item -LiteralPath/);
    assert.doesNotMatch(cleanup, /& |private|本地仿真|-Recurse/);
    assert.ok(cleanup.includes(f.calls[0].args.at(-1).slice("fixture:".length)));
    assert.equal(existsSync(f.calls[0].args.at(-2)), false);
  }
});

test("远端清理也失败时报告这次脚本路径，保留人工复查入口", async () => {
  const f = fixture({ uploadExit: 1, cleanupExit: 1 });
  await assert.rejects(runPackStream({ transport, script }, f.spawn), /无法确认临时脚本已清理 E:\/codexpp-preflight\/jacy-pack-.*\.ps1$/);
});
