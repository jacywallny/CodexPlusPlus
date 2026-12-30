import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runWithUploadNodes, withUploadNodes } from "../jacy-upload-nodes.mjs";

const frame = JSON.stringify({ total: 3, live: 2, routes: [
  { node: 1, port: "45000", ignored: "private" }, { node: 2, port: "45001" },
] }) + "\n";

function fixture({ output = frame, stuck = false, refusesKill = false } = {}) {
  const events = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new EventEmitter(), stdout: new EventEmitter(), exitCode: null, signalCode: null,
    finish() {
      child.exitCode = 0;
      events.push("close");
      child.emit("exit", 0);
      child.emit("close", 0);
    },
    kill(signal) {
      events.push(signal);
      if (!refusesKill) child.finish();
      return !refusesKill;
    },
    unref() { events.push("unref"); },
  });
  child.stdin.destroy = child.stdout.destroy = () => events.push("destroy");
  child.stdin.end = () => {
    events.push("eof");
    if (!stuck && child.exitCode === null) child.finish();
  };
  const runtime = {
    env: {}, platform: "win32", startupMs: 15, graceMs: 15, killMs: 15,
    launch(exe, args, options) {
      events.push("start");
      Object.assign(runtime, { exe, args, options });
      if (output) queueMicrotask(() => {
        child.stdout.emit("data", output.slice(0, 3));
        child.stdout.emit("data", output.slice(3));
      });
      return child;
    },
  };
  return { events, runtime, child };
}

test("proxy stays local through upload and only anonymous routes leave the helper", async () => {
  const { events, runtime } = fixture();
  runtime.env = Object.freeze({
    SystemRoot: "C:\\Windows", APPDATA: "fixture", TEMP: "staging",
    CODEXPP_UPLOAD_PYTHON: "D:\\python.exe", CODEXPP_MIHOMO: "D:\\core.exe",
    CODEXPP_UPLOAD_PROFILE: "D:\\fixture.yaml", GH_TOKEN: "test", GITHUB_TOKEN: "test",
    gh_enterprise_token: "test", HTTPS_PROXY: "test", PATH: "test", NODE_OPTIONS: "test",
  });
  const result = await runWithUploadNodes({ localOnly: true }, async options => {
    events.push("upload");
    assert.deepEqual(options, { localOnly: true, nodes: [
      { host: "local", mode: "proxy", port: "45000", node: 1 },
      { host: "local", mode: "proxy", port: "45001", node: 2 },
    ] });
    return 42;
  }, runtime);
  assert.equal(result, 42);
  assert.deepEqual(events, ["start", "upload", "eof", "close"]);
  assert.equal(runtime.exe, runtime.env.CODEXPP_UPLOAD_PYTHON);
  assert.deepEqual(runtime.args.slice(0, 2), ["-I", "-B"]);
  assert.deepEqual(runtime.options.env, {
    SystemRoot: "C:\\Windows", APPDATA: "fixture", TEMP: "staging",
    CODEXPP_MIHOMO: "D:\\core.exe", CODEXPP_UPLOAD_PROFILE: "D:\\fixture.yaml",
  });
  assert.equal(runtime.options.windowsHide, true);
  assert.deepEqual(runtime.options.stdio, ["pipe", "pipe", "ignore"]);
});

test("opt out, JACY-only and other platforms never start a helper", async () => {
  const { runtime, events } = fixture();
  const run = ({ nodes }) => assert.deepEqual(nodes, []);
  await withUploadNodes({ jacyOnly: true }, run);
  await runWithUploadNodes({}, run, { ...runtime, platform: "linux" });
  await runWithUploadNodes({}, run, { ...runtime, env: { CODEXPP_UPLOAD_NODES: "0" } });
  assert.deepEqual(events, []);
});

test("a failed upload still closes only its helper and preserves the failure", async () => {
  const { runtime, events } = fixture();
  await assert.rejects(runWithUploadNodes({}, () => { throw new Error("build failed"); }, runtime),
    /build failed/);
  assert.deepEqual(events, ["start", "eof", "close"]);
});

test("an unexpected exit invalidates live routes without rerunning the release", async () => {
  const { runtime, events, child } = fixture();
  const result = await runWithUploadNodes({}, async ({ nodes }) => {
    events.push("upload");
    assert.equal(nodes.length, 2);
    child.finish();
    assert.deepEqual(nodes, []);
    return 7;
  }, runtime);
  assert.equal(result, 7);
  assert.deepEqual(events, ["start", "upload", "close", "eof"]);
});

test("a throwing kill is bounded and cannot clean up unrelated processes", async () => {
  const { runtime, events, child } = fixture({ stuck: true });
  child.kill = () => { throw new Error("gone"); };
  await assert.rejects(runWithUploadNodes({}, () => 1, runtime), /无法确认/);
  assert.deepEqual(events, ["start", "eof", "destroy", "destroy", "unref"]);
});

test("startup timeout reaps the stalled child before the ordinary routes start", async () => {
  const { runtime, events } = fixture({ output: "", stuck: true });
  await runWithUploadNodes({}, ({ nodes }) => {
    assert.deepEqual(nodes, []);
    events.push("baseline");
  }, runtime);
  assert.deepEqual(events, ["start", "eof", "SIGKILL", "close", "baseline"]);
});

test("unconfirmed shutdown is a bounded failure and never calls the fallback", async () => {
  const { runtime, events } = fixture({ output: "", stuck: true, refusesKill: true });
  await assert.rejects(runWithUploadNodes({}, () => assert.fail("unsafe fallback"), runtime), /无法确认/);
  assert.deepEqual(events, ["start", "eof", "SIGKILL", "destroy", "destroy", "unref"]);
});

test("malformed or oversized receipts cannot select a port or leak raw output", async () => {
  for (const output of ["malformed\n", "x".repeat(4097), '{"total":1,"live":1,"routes":[{"node":1,"port":"65536"}]}\n']) {
    const { runtime, events } = fixture({ output });
    await runWithUploadNodes({}, ({ nodes }) => {
      assert.deepEqual(nodes, []);
      assert.equal(events.at(-1), "close");
    }, runtime);
  }
});

test("missing helper and early exit preserve the ordinary routes", async () => {
  const run = ({ nodes }) => assert.deepEqual(nodes, []);
  const { runtime, events, child } = fixture({ output: "" });
  await runWithUploadNodes({}, run, { ...runtime, launch() { throw new Error("missing"); } });
  queueMicrotask(() => child.finish());
  await runWithUploadNodes({}, run, runtime);
  assert.deepEqual(events, ["start", "close", "eof"]);
});

const python = "D:\\Python313\\python.exe";
const helper = fileURLToPath(new URL("../jacy-upload-nodes.py", import.meta.url));
const skip = process.platform !== "win32" || !existsSync(python);

test("private Windows job reaps a synthetic subprocess on abrupt helper exit", { skip }, () => {
  // Only Python fixtures. No real provider, user configuration, proxy, socket or upload.
  const code = String.raw`
import ctypes as ct, os, runpy, subprocess, sys
from ctypes import wintypes as wt
module = runpy.run_path(sys.argv[1])
config = module["isolated_config"]([{"name":"route-1"}], [41234])
assert config["allow-lan"] is False and config["listeners"][0]["listen"] == "127.0.0.1"
assert config["rules"] == ["MATCH,REJECT"] and "external-controller" not in config and "tun" not in config
env = module["core_environment"]("fixture")
assert set(env) <= {"SYSTEMROOT","WINDIR","TEMP","TMP","HOME","USERPROFILE","APPDATA","LOCALAPPDATA"}
assert env["APPDATA"] == "fixture"
child_code = """
import os, runpy, subprocess, sys
runpy.run_path(sys.argv[1])['bind_private_job']()
child = subprocess.Popen([sys.executable, '-I', '-B', '-c', 'import time; time.sleep(8)'],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print(child.pid, flush=True)
sys.stdin.buffer.read(1)
os._exit(10)
"""
with subprocess.Popen([sys.executable, "-I", "-B", "-c", child_code, sys.argv[1]],
                      stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
    try:
        pid = int(child.stdout.readline())
        kernel = ct.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
        kernel.OpenProcess.restype = wt.HANDLE
        kernel.WaitForSingleObject.argtypes = [wt.HANDLE, wt.DWORD]
        kernel.CloseHandle.argtypes = [wt.HANDLE]
        process = kernel.OpenProcess(0x00100000, False, pid)
        assert process, ct.get_last_error()
        try:
            assert kernel.WaitForSingleObject(process, 0) == 258
            child.stdin.close()
            assert child.wait(timeout=3) == 10
            assert kernel.WaitForSingleObject(process, 2500) == 0
        finally:
            kernel.CloseHandle(process)
    finally:
        child.stdin.close()
`;
  const result = spawnSync(python, ["-I", "-B", "-c", code, helper], {
    windowsHide: true, encoding: "utf8", timeout: 15_000,
    env: { SystemRoot: process.env.SystemRoot, GH_TOKEN: "test", HTTPS_PROXY: "fixture" },
  });
  assert.equal(result.status, 0, result.stderr);
});
