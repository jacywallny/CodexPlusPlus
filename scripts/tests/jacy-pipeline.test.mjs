import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { VERSION_FILES } from "../release-meta.mjs";
import { pipelineBlock } from "../jacy-dev.mjs";
import {
  assertCheckout, isFullJacyTest, isReusable, releaseBuildArgs, runStages, rustCommands, sameInputs,
} from "../jacy-pipeline.mjs";

const before = "1".repeat(40);
const head = "2".repeat(40);
const files = VERSION_FILES.filter(v => !v.cargoWorkspace);
function diff({ extra = [], mutate = (_, s) => s, next = "2.9.20+5" } = {}) {
  const originals = new Map(files.map(entry => {
    const body = readFileSync(new URL("../../" + entry.file, import.meta.url), "utf8");
    return [entry.file, entry.bump(body, entry.read(body), "2.9.20+4")];
  }));
  return (op, ...args) => {
    if (op === "merge-base") return "";
    if (op === "diff") return ["CHANGELOG.md", ...originals.keys(), ...extra].join("\0") + "\0";
    assert.equal(op, "show");
    const [commit, file] = args[0].split(":");
    const old = originals.get(file);
    if (commit === before) return old;
    return mutate(file, files.find(e => e.file === file).bump(old, "2.9.20+4", next));
  };
}

test("only exact release.mjs substitutions in all application metadata files and changelog qualify", () => {
  assert.equal(sameInputs(before, head, diff()), true);
  assert.equal(sameInputs(before, head, op => op === "diff" ? "CHANGELOG.md\0" : ""), true);
  assert.equal(sameInputs(before, before, () => assert.fail("unneeded git subprocess")), true);
  assert.equal(sameInputs(before, head, diff({ next: "2.9.21+1" })), false);
  for (const file of ["Cargo.lock", "Cargo.toml", "src/lib.rs", "scripts/test.mjs", ".config/nextest.toml", "assets/inject.js"]) {
    assert.equal(sameInputs(before, head, diff({ extra: [file] })), false, file);
  }
  for (const { file } of files) {
    assert.equal(sameInputs(before, head, diff({ mutate: (name, text) => name === file ? text + " " : text })), false, file);
  }
  assert.equal(sameInputs(before, head, diff({ mutate: (name, text) => name.endsWith("package-lock.json")
    ? text.replace('"integrity": "', '"integrity": "changed-') : text })), false);
  assert.equal(sameInputs(before, head, () => { throw new Error("missing ancestor"); }), false);
  assert.equal(sameInputs("-invalid", head), false);
});

test("a partial, failed, expired, malformed or cross-toolchain record never qualifies", () => {
  const now = 2 * 86400000;
  const options = { stage: "rust", head, toolchain: "one", now };
  const record = { schema: 1, stage: "rust", commit: head, finished: now - 1, passed: true, scope: "full", toolchain: "one" };
  assert.equal(isReusable(record, options), true);
  assert.equal(isReusable(null, options), false);
  for (const delta of [{ scope: "packages" }, { finished: 1 }, { finished: now + 1 }, { finished: null },
    { passed: false }, { schema: 0 }, { commit: "--help" }, { stage: "frontend" }, { toolchain: "two" }]) {
    assert.equal(isReusable({ ...record, ...delta }, options), false);
  }
});

test("only unfiltered jacy-ci workspace test runs create a Rust record", () => {
  const args = ["--profile", "jacy-ci", "--workspace"];
  assert.equal(isFullJacyTest(args), true);
  assert.equal(isFullJacyTest([...args, "--status-level", "fail"]), true);
  for (const flags of [[], ["--workspace"], [...args, "--partition", "count:1/2"], [...args, "-p", "one"],
    [...args, "--cargo-test"], [...args, "filter"], [...args, "--", "--ignored"]]) assert.equal(isFullJacyTest(flags), false);
  assert.deepEqual(rustCommands(true), [["nextest", "run", "--profile", "jacy-ci", "--workspace", "--locked"]]);
  assert.deepEqual(rustCommands(false)[1], ["test", "--locked", "-p", "codex-plus-data", "--", "--test-threads=1"]);
  assert.deepEqual(releaseBuildArgs, ["build", "--release", "--locked", "-p", "codex-plus-manager", "--bin", "codex-plus-plus"]);
});

function fixture() {
  const calls = [];
  const task = name => async overlap => { calls.push([name, overlap]); };
  const tasks = { frontend: task("frontend"), rust: task("rust"), build: task("build") };
  return { mode: "release", head, calls, tasks, records: new Map(), toolchain: "one", check() {}, log() {} };
}

test("verified hotfix reuses both checks but always builds a fresh release executable", async () => {
  const f = fixture();
  await runStages({ ...f, mode: "verify", head: before });
  assert.deepEqual(f.calls.map(c => c[0]), ["frontend", "rust"]);
  f.calls.length = 0;
  const result = await runStages({ ...f, compare: (a, b) => sameInputs(a, b, diff()) });
  assert.equal(result.frontend.testedCommit, before);
  assert.equal(result.rust.testedCommit, before);
  assert.deepEqual(f.calls, [["build", false]]);
  assert.equal(f.records.get("rust").commit, before);
  f.calls.length = 0;
  await runStages({ ...f, fresh: true });
  assert.deepEqual(f.calls.map(c => c[0]), ["frontend", "rust", "build"]);
});

test("only a full rust pass can suppress that stage, frontend remains independent", async () => {
  const f = fixture();
  await runStages({ ...f, mode: "rust" });
  f.calls.length = 0;
  await runStages(f);
  assert.deepEqual(f.calls, [["frontend", false], ["build", false]]);
  await runStages({ ...f, packages: ["codex-plus-manager"] });
  assert.equal(f.records.get("rust").passed, false);
  f.calls.length = 0;
  await runStages(f);
  assert.deepEqual(f.calls, [["rust", true], ["build", true]]);
});

test("tests and compiler overlap, wait for all children and block packaging on any failed stage", async () => {
  for (const failing of ["rust", "frontend", "build"]) {
    const f = fixture();
    const originalTasks = { ...f.tasks };
    await runStages({ ...f, mode: "verify" });
    const barrier = Promise.withResolvers();
    const reached = [];
    const finished = [];
    for (const stage of Object.keys(f.tasks)) f.tasks[stage] = async () => {
      reached.push(stage);
      if (stage === failing) throw new Error(stage + " error");
      await barrier.promise;
      finished.push(stage);
    };
    let packed = false;
    const job = runStages({ ...f, fresh: true }).then(() => { packed = true; });
    assert.deepEqual(reached, ["frontend", "rust", "build"]);
    barrier.resolve();
    await assert.rejects(job, new RegExp(failing + " error"));
    assert.equal(finished.length, 2);
    assert.equal(packed, false);
    for (const stage of ["rust", "frontend"]) {
      const record = f.records.get(stage);
      assert.equal(record.passed, failing !== stage);
      if (record.passed) assert.equal(isReusable(record, { ...f, stage }), true);
    }
    // 同输入重试只补失败的测试，EXE 仍要由 Cargo 校验，测试回执不可延长。
    const original = new Map(f.records);
    f.calls.length = 0;
    const retried = await runStages({ ...f, tasks: originalTasks });
    assert.deepEqual(f.calls.map(c => c[0]), failing === "build" ? ["build"] : [failing, "build"]);
    for (const stage of ["rust", "frontend"]) {
      assert.equal(retried[stage].reused, stage !== failing);
      if (stage !== failing) assert.equal(f.records.get(stage), original.get(stage));
    }
  }
});

test("independent passes still require the original toolchain, matching source and a valid time", async () => {
  for (const change of ["toolchain", "source", "expired"]) {
    const f = fixture();
    await assert.rejects(runStages({ ...f, mode: "verify", tasks: { ...f.tasks,
      frontend: async () => { throw new Error("broken"); } } }), /broken/);
    const rust = f.records.get("rust");
    assert.equal(rust.passed, true);
    if (change === "toolchain") f.toolchain = "changed";
    if (change === "source") { f.head = before; f.compare = () => false; }
    if (change === "expired") rust.finished -= 86400001;
    f.calls.length = 0;
    await runStages(f);
    assert.deepEqual(f.calls.map(c => c[0]), ["frontend", "rust", "build"]);
  }
});

test("a failed Release check is never cached, full tests can be reused on its retry", async () => {
  const f = { ...fixture(), mode: "verify", verify: { warm: true, build: true } };
  f.tasks.releaseTests = async () => { throw new Error("failed optimized test"); };
  await assert.rejects(runStages(f), /failed optimized test/);
  assert.deepEqual([...f.records.keys()], ["frontend", "rust"]);
  f.calls.length = 0;
  f.tasks.releaseTests = async () => f.calls.push(["special"]);
  const result = await runStages(f);
  assert.deepEqual(f.calls, [["build", false], ["special"]]);
  assert.ok(result.frontend.reused && result.rust.reused);
  assert.equal(result.releaseTests.reused, false);
});

test("partial passes never become full after build failure and fresh runs still run everything", async () => {
  const f = fixture();
  const broken = { ...f.tasks, build: async () => { throw new Error("link failure"); } };
  await assert.rejects(runStages({ ...f, packages: ["codex-plus-core"], tasks: broken }), /link failure/);
  assert.equal(f.records.get("frontend").passed, true);
  assert.equal(f.records.get("rust").passed, false);
  f.calls.length = 0;
  await runStages({ ...f, fresh: true });
  assert.deepEqual(f.calls.map(c => c[0]), ["frontend", "rust", "build"]);
});

test("no new pass on checkout drift, even when another task fails first", async () => {
  const f = fixture();
  let checks = 0;
  f.check = () => { if (++checks > 1) throw new Error("checkout drift"); };
  f.tasks.rust = async () => { throw new Error("rust test failure"); };
  await assert.rejects(runStages(f), /rust test failure[\s\S]*checkout drift/);
  assert.equal(checks, 2);
  assert.ok([...f.records.values()].every(r => !r.passed));
});

test("write failures still block delivery and do not erase the other stage's valid pass", async () => {
  const f = fixture();
  const set = f.records.set.bind(f.records);
  f.records.set = (stage, record) => {
    if (stage === "frontend" && record.passed) throw new Error("disk full");
    return set(stage, record);
  };
  await assert.rejects(runStages(f), /disk full/);
  assert.equal(f.records.get("frontend").passed, false);
  assert.equal(f.records.get("rust").passed, true);
});

test("checkout drift and dirty trees stop the run before a reusable pass can be written", async () => {
  assert.throws(() => assertCheckout(head, () => before));
  assert.throws(() => assertCheckout(head, key => key === "status" ? "?? loose.rs" : head));
  const f = fixture();
  let count = 0;
  f.check = () => { if (++count === 2) throw new Error("drift"); };
  await assert.rejects(runStages(f), /drift/);
  for (const record of f.records.values()) assert.equal(record.passed, false);
});

test("generated release PowerShell blocks packaging when the validation subprocess fails", {
  skip: process.platform !== "win32",
}, () => {
  const block = pipelineBlock({ mode: "release", head, fingerprint: "test" });
  const script = [
    "$ErrorActionPreference='Stop'",
    "$preflightRoot=$repoDir=(Get-Location).Path",
    "function git { $global:LASTEXITCODE=0; return '" + head + "' }",
    "function node { $global:LASTEXITCODE=0; if ($args[0] -eq 'scripts/jacy-pipeline.mjs') { $global:LASTEXITCODE=37 } }",
    // 模拟 dist 命中。此处不编译、不写文件、不访问网络。
    "function Test-Path { return $true }",
    "function Get-Content { return 'test' }",
    "function Set-Content { throw 'unexpected filesystem write' }",
    block, "throw 'packaging reached'",
  ].join("\n");
  const out = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { encoding: "utf8", windowsHide: true });
  assert.equal(out.status, 37, out.stderr);
});

test("PowerShell accepts a matching run ID and rejects a stale pass for the same commit", {
  skip: process.platform !== "win32",
}, () => {
  const block = pipelineBlock({ mode: "release", head, fingerprint: "ready" });
  const id = block.match(/--run-id=([a-f\d-]+)/)?.[1];
  assert.ok(id);
  const script = [
    "$ErrorActionPreference='Stop'",
    "$preflightRoot=$repoDir=$env:CARGO_TARGET_DIR=(Get-Location).Path",
    "function git { $global:LASTEXITCODE=0; return '" + head + "' }",
    "function node { $global:LASTEXITCODE=0 }",
    "function Test-Path { return $true }",
    "function Set-Content { throw 'unexpected filesystem write' }",
    "function Get-Content { if ($args -contains $fpFile) { return 'ready' }; " +
      "return (@{head='" + head + "';runId=$testId;frontend=@{ms=0};rust=@{ms=0};build=@{ms=1}}|ConvertTo-Json -Compress) }",
    "$testId='" + id + "'",
    block,
    "$testId='stale'",
    "try {", block, "} catch { if ($_.Exception.Message -eq 'Missing release validation') { exit 0 }; throw }",
    "throw 'previous job was accepted'",
  ].join("\n");
  const out = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { encoding: "utf8", windowsHide: true });
  assert.equal(out.status, 0, out.stderr);
});
