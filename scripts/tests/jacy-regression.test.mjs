import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { pipelineBlock } from "../jacy-dev.mjs";
import { run, runStages, rustCommands } from "../jacy-pipeline.mjs";
import {
  failureName, previousFailures, regressionPlan, releaseLibArgs, runReleaseLib, rustRegression, verifyOptions,
} from "../jacy-regression.mjs";

const head = "a".repeat(40);
const prior = "b".repeat(40);
const toolchain = "jacy";
const first = "gateway::server::tests::stack";
const second = "gateway::client::tests::stack";
const record = () => ({ schema: 1, time: Date.now(), toolchain, commit: prior, names: [first, second] });
const fullArgs = rustCommands(true)[0];

function fixture({ initial = record(), cargo } = {}) {
  const calls = [];
  const history = { data: initial, get() { return this.data; }, set(value) { this.data = value; } };
  const regression = rustRegression({
    target: tmpdir(), head, toolchain, history, isAncestor: () => true, log() {},
    cargo: async (args, opts) => { calls.push(args); await cargo?.(args, opts); },
  });
  return { calls, history, regression };
}

test("capture real nextest failure formats without saving output, progress or leaky passes", () => {
  for (const kind of ["FAIL", "ABORT", "TIMEOUT", "EXECFAIL"]) {
    assert.equal(failureName("   \x1b[31m" + kind + "\x1b[0m [ 0.020s] (  1/8251) codex-plus-core::all " + first), first);
  }
  for (const line of ["PASS [ 0.020s] (1/2) core name", "LEAK [ 0.020s] (1/2) core name",
    "FAIL [0.020s] (1/2) core --help", "thread foo panicked", "FAIL [ 0.020s] (1/2) core a;echo bad"]) {
    assert.equal(failureName(line), null);
  }
});

test("failure hints are limited to the same toolchain and recent ancestors", () => {
  const hint = record();
  const opts = { head, toolchain, now: hint.time, isAncestor: (a, b) => a === prior && b === head };
  assert.deepEqual(previousFailures(hint, opts), [first, second]);
  assert.deepEqual(previousFailures({ ...hint, commit: head, names: [first, first] }, opts), [first]);
  for (const delta of [{ schema: 0 }, { time: hint.time + 1 }, { time: hint.time - 86400001 },
    { commit: "d".repeat(40) }, { commit: "--all" }, { toolchain: "other" }, { names: ["--ignored"] },
    { names: new Array(257).fill(first) }, { names: null }]) {
    assert.deepEqual(previousFailures({ ...hint, ...delta }, opts), []);
  }
});

test("failure names survive interruption and are deduplicated before the child exits", async () => {
  const f = fixture({ initial: null, cargo(args, { observe }) {
    assert.deepEqual(args, fullArgs);
    for (const name of [first, first, second]) observe(" ABORT [ 0.209s] (1345/8251) codex-plus-core " + name);
    assert.deepEqual(f.history.data.names, [first, second]);
    throw new Error("connection lost");
  } });
  assert.equal(f.regression.preflight, null);
  await assert.rejects(f.regression.full(fullArgs), /connection lost/);
  assert.deepEqual(f.history.data.names, [first, second]);
  assert.equal(f.history.data.commit, head);
});

test("one fresh workspace build feeds targeted retry and a strictly unfiltered full run", async () => {
  const f = fixture();
  await f.regression.preflight();
  await f.regression.full(fullArgs);
  assert.equal(f.calls.length, 3);
  const [list, retry, full] = f.calls;
  assert.deepEqual(list, ["nextest", "list", "--workspace", "--locked", "--profile", "jacy-ci",
    "--list-type", "binaries-only", "--message-format", "json"]);
  assert.deepEqual(retry.slice(-4), ["--", "--exact", first, second]);
  assert.ok(retry.includes("--fail-fast"));
  assert.ok(retry.includes("--no-tests=pass"));
  const file = retry[retry.indexOf("--binaries-metadata") + 1];
  assert.deepEqual(full, ["nextest", "run", "--profile", "jacy-ci", "--binaries-metadata", file, "--no-tests=fail"]);
  assert.equal(f.history.data, null);
});

test("long Windows selections are batched and never reuse another run's metadata", () => {
  const names = Array.from({ length: 256 }, (_, i) => "mod::" + "a".repeat(300) + i);
  const plan = regressionPlan({ target: tmpdir(), names });
  assert.notEqual(plan.file, regressionPlan({ target: tmpdir(), names }).file);
  assert.ok(plan.retry.length > 1);
  assert.deepEqual(plan.retry.flatMap(args => args.slice(args.indexOf("--exact") + 1)), names);
  for (const args of plan.retry) assert.ok(args.join(" ").length < 20000);
});

test("failed retry blocks the EXE and all other work, leaves no green receipt, retains failed set", async () => {
  const f = fixture({ cargo(args) { if (args.includes("--exact")) throw new Error("still failing"); } });
  const records = new Map();
  await assert.rejects(runStages({ mode: "release", head, toolchain, records, check() {}, log() {},
    tasks: { preflight: f.regression.preflight, frontend: assert.fail, rust: assert.fail, build: assert.fail },
  }), /still failing/);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.history.data.names, [first, second]);
  assert.deepEqual([...records.values()], [{ passed: false }, { passed: false }]);
});

test("passing a retry never hides a newly failing full test", async () => {
  const f = fixture({ cargo(args, opts) {
    if (args.includes("--no-tests=fail")) {
      opts.observe("FAIL [ 1.002s] (2/100) codex-plus-manager manager::new_failure");
      throw new Error("full failed");
    }
  } });
  const records = new Map();
  await assert.rejects(runStages({ mode: "rust", head, toolchain, records, check() {}, log() {},
    tasks: { preflight: f.regression.preflight, rust: () => f.regression.full(fullArgs) },
  }), /full failed/);
  assert.deepEqual(f.history.data.names, ["manager::new_failure"]);
  assert.equal(records.get("rust").passed, false);
});

test("child output file is exclusive, preserves JSON and is cleaned on preflight errors", async () => {
  let file;
  const f = fixture({ async cargo(args, opts) {
    if (!opts?.stdoutFile) throw new Error("failed retry");
    file = opts.stdoutFile;
    await run(process.execPath, ["-e", "console.log(JSON.stringify({list:1}))"], ".", process.env, opts);
    await assert.rejects(run(process.execPath, ["-v"], ".", process.env, opts), /EEXIST/);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { list: 1 });
  } });
  try {
    await assert.rejects(f.regression.preflight(), /failed retry/);
  } finally {
    f.regression.dispose();
  }
  assert.equal(existsSync(file), false);
});

test("streaming observer sees split lines, stderr, final line and a genuine nonzero exit", async () => {
  const lines = [];
  const program = "process.stdout.write('ab'); process.stderr.write('error\\r\\n'); " +
    "setTimeout(() => {process.stdout.write('cd\\r\\nend');process.exitCode=23;},10)";
  await assert.rejects(run(process.execPath, ["-e", program], ".", process.env,
    { observe: line => lines.push(line) }), /failed \(23\)/);
  assert.deepEqual(lines.sort(), ["abcd", "end", "error"]);
});

test("warm-up and batched Release selectors share one core lib target and compile only once per request", async () => {
  const calls = [];
  const cargo = async (args, opts) => {
    calls.push(args);
    opts?.observe("test input_queue::budget ... ok");
    opts?.observe("test input_queue::steer ... ok");
  };
  await runReleaseLib([], cargo);
  const flags = ["--warm-release-tests", "--release-test=budget", "--release-test=steer", "--release-test=budget"];
  await runReleaseLib(verifyOptions(flags).filters, cargo);
  assert.deepEqual(releaseLibArgs, ["test", "--release", "--locked", "-p", "codex-plus-core", "--lib"]);
  assert.deepEqual(calls, [[...releaseLibArgs, "--no-run"], [...releaseLibArgs, "--", "budget", "steer"]]);
});

test("zero matches, ignored tests, partial matches, invalid options and failing tests cannot pass", async () => {
  for (const flag of ["--release-test=", "--release-test=--ignored", "--release-test=x; bad", "--skip-tests"]) {
    assert.throws(() => verifyOptions([flag]), /verify/);
  }
  await assert.rejects(runReleaseLib(["missing", "found"], async (_, { observe }) => {
    observe("test found ... ok");
    observe("test missing ... ignored");
  }), /missing/);
  await assert.rejects(runReleaseLib(["empty"], async () => {}), /empty/);
  await assert.rejects(runReleaseLib(["bad"], async () => { throw new Error("exit 1"); }), /exit 1/);
});

test("verify overlaps debug tests with warm-up, serializes release tasks, and does not cache partial checks", async () => {
  for (const build of [true, false]) {
    const records = new Map();
    const sequence = [];
    const barrier = Promise.withResolvers();
    const job = runStages({ mode: "verify", head, toolchain, records, check() {}, log() {},
      verify: verifyOptions(["--warm-release-tests", ...(build ? ["--build"] : [])]),
      tasks: {
        async frontend() { sequence.push("frontend"); },
        async rust(overlap) { assert.equal(overlap, true); sequence.push("rust"); await barrier.promise; },
        async build() { sequence.push("build"); await Promise.resolve(); sequence.push("built"); },
        async releaseTests(overlap) { assert.equal(overlap, true); sequence.push("warm"); barrier.resolve(); },
      },
    });
    await job;
    assert.deepEqual(sequence, ["frontend", "rust", ...(build ? ["build", "built"] : []), "warm"]);
    assert.deepEqual([...records.keys()], ["frontend", "rust"]);
    assert.equal(records.get("rust").scope, "full");
  }
});

test("a reused full pass does not suppress explicitly requested release tests or renew receipts", async () => {
  const records = new Map();
  const options = { mode: "verify", head, toolchain, records, check() {}, log() {} };
  await runStages({ ...options, tasks: { async frontend() {}, async rust() {} } });
  const original = records.get("rust");
  await assert.rejects(runStages({ ...options, verify: verifyOptions(["--release-test=budget"]),
    tasks: { async releaseTests() { throw new Error("budget failed"); } },
  }), /budget failed/);
  assert.equal(records.get("rust"), original);
});

test("a failed sibling stops queued release compilation after the EXE exits", async () => {
  let launched = false;
  const records = new Map();
  await assert.rejects(runStages({ mode: "verify", head, toolchain, records, check() {}, log() {},
    verify: verifyOptions(["--build", "--warm-release-tests"]),
    tasks: {
      async frontend() {},
      async rust() { throw new Error("broken test"); },
      async build() { await new Promise(resolve => setImmediate(resolve)); },
      async releaseTests() { launched = true; },
    },
  }), /broken test/);
  assert.equal(launched, false);
  assert.equal(records.get("rust").passed, false);
});

test("verify and warm-up have no release, upload or packaging path", () => {
  const block = pipelineBlock({ mode: "verify", head, fingerprint: "ok", flags: ["--pull", "--release-test=abc"] });
  assert.match(block, /'verify' .*'--pull' '--release-test=abc'/);
  assert.match(block, /release\\codex-plus-plus\.exe/);
  assert.match(block, /ProductVersion/);
  const warm = pipelineBlock({ mode: "warm", head });
  assert.doesNotMatch(warm, /vite:build|npm |ProductVersion/);
  assert.doesNotMatch(block + warm, /jacy-release-result|gh release|makensis|Compress-Archive|upload/);
});

test("generated PowerShell rejects a stale run, missing special check and wrong EXE version", {
  skip: process.platform !== "win32",
}, () => {
  const block = pipelineBlock({ mode: "verify", head, fingerprint: "ready", flags: ["--build", "--release-test=budget"] });
  const id = block.match(/--run-id=([a-f\d-]+)/)?.[1];
  assert.ok(id);
  const script = [
    "$ErrorActionPreference='Stop'",
    "$preflightRoot=$repoDir=$env:CARGO_TARGET_DIR=(Get-Location).Path",
    "function git { $global:LASTEXITCODE=0; return '" + head + "' }",
    "function node { $global:LASTEXITCODE=0 }",
    "function Test-Path { return $true }",
    "function Set-Content { throw 'unexpected file write' }",
    "function Get-Content { if ($args -contains $fpFile) { return 'ready' }; " +
      "if ($args -contains 'apps/codex-plus-manager/package.json') { return '{\"version\":\"2.9.27+1\"}' }; " +
      "return (@{head='" + head + "';runId=$jobId;frontend=1;rust=1;build=1;releaseTests=$special}|ConvertTo-Json -Compress) }",
    "function Get-Item { return @{VersionInfo=@{ProductVersion=$actual}} }",
    "$actual='2.9.27+1'; $jobId='" + id + "'; $special=1", block,
    "foreach ($case in @('stale','incomplete')) {",
    "  if ($case -eq 'stale') { $jobId='old' } else { $jobId='" + id + "'; $special=0 }",
    "  try {", block, "} catch { if ($_.Exception.Message -eq 'Missing verify result') { continue }; throw }",
    "  throw 'accepted incomplete result'", "}",
    "$special=1; $actual='2.9.26+2'",
    "try {", block, "} catch { if ($_.Exception.Message -eq 'Incorrect EXE version') { exit 0 }; throw }",
    "throw 'accepted old EXE'",
  ].join("\n");
  const out = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true });
  assert.equal(out.status, 0, out.stderr);
});
