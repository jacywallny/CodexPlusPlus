import assert from "node:assert/strict";
import { readFileSync, writeFileSync, copyFileSync, mkdirSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { confirm, confirmJacy, publishArgs, startJacy } from "../confirm-windows-hybrid.mjs";
import { checkAgentPaths } from "../check-agent-paths.mjs";

test("agent path preflight catches a misplaced or missing Antigravity MCP path", () => {
  checkAgentPaths();
  const arm = '"agy" => Some(env.home_path(".gemini/config/mcp_config.json")),';
  const registry = (skills, mcp) => "let skills = match id {\n" + skills +
    "\n};\nlet mcp = match id {\n" + mcp + "\n};";
  assert.throws(() => checkAgentPaths(registry(arm, "")), /under skills/);
  assert.throws(() => checkAgentPaths(registry(arm, arm)), /under skills/);
  assert.throws(() => checkAgentPaths(registry("", "// " + arm)), /expected agy/);
  assert.throws(() => checkAgentPaths(registry("", arm.replace("config/", "old/"))), /expected agy/);
  checkAgentPaths(registry("", arm).replaceAll("\n", "\r\n"));
});

const workflow = name => readFileSync(new URL("../../.github/workflows/" + name + ".yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const source = workflow("pr-build");
const job = name => source.split("\n  " + name + ":\n")[1].split(/\n  [\w-]+:\n/)[0];

test("hybrid jobs start independently, with no JACY verification or duplicate packaging", () => {
  assert.match(source, /options: \[auto, github, jacy, hybrid\]/);
  const tests = job("windows-artifacts");
  const build = job("windows-build-hybrid");
  for (const part of [tests, build]) {
    assert.doesNotMatch(part, /\bneeds:/);
    assert.match(part, /inputs.runner == 'hybrid'/);
    assert.match(part, /inputs.platform == 'windows' && !inputs.rust_test_filter/);
    assert.match(part, /github.ref == 'refs\/heads\/main'/);
  }
  assert.match(tests, /runs-on: .*inputs.runner == 'jacy'.*\|\| 'windows-latest'/);
  assert.match(tests, /cargo test --workspace --locked --exclude codex-plus-data\n/);
  assert.match(tests, /cargo test --locked -p codex-plus-data -- --test-threads=1/);
  assert.match(build, /github.event_name == 'workflow_dispatch'/);
  assert.match(build, /github.repository == 'jacywallny\/CodexPlusPlus'/);
  assert.match(build, /uses: \.\/\.github\/workflows\/windows-packaging.yml/);
  assert.match(build, /runner: jacy\n      compact: true/);
  for (const name of ["windows-build", "windows-build-serial"]) {
    assert.match(job(name), /inputs.runner != 'hybrid'/);
  }
  const check = job("windows-hybrid-check");
  const data = job("windows-data-hybrid");
  assert.doesNotMatch(data, /\bneeds:/);
  assert.match(data, /runs-on: windows-latest/);
  assert.match(data, /inputs.runner == 'hybrid'/);
  assert.match(data, /inputs.platform == 'windows' && !inputs.rust_test_filter/);
  assert.match(data, /cargo test --locked -p codex-plus-data -- --test-threads=1/);
  assert.match(tests, /!inputs.rust_test_filter && inputs.runner != 'hybrid'/);
  assert.match(check, /needs: \[windows-artifacts, windows-checks-hybrid, windows-data-hybrid, windows-build-hybrid\]/);
  assert.match(check, /always\(\)/);
  assert.match(check, /CHECKS: .*needs\.windows-checks-hybrid\.result/);
  assert.match(check, /"\$TESTS" != success \|\| "\$CHECKS" != success \|\| "\$DATA" != success \|\| "\$BUILD" != success/);
  assert.match(check, /exit 1/);
});

test("split uses the same commands and dispatch condition as the original Windows checks", () => {
  const core = job("windows-artifacts");
  const checks = job("windows-checks-hybrid");
  assert.doesNotMatch(checks, /\bneeds:|continue-on-error/);
  assert.match(checks, /runs-on: windows-latest/);
  assert.match(checks, /scope: check\n +save-if: "true"/);
  const normalize = text => text.trim().replace(/\s+/g, " ");
  const condition = normalize(checks.split("if: >-")[1].split("runs-on:")[0]);
  assert.equal(condition, normalize(job("windows-data-hybrid").split("if: >-")[1].split("runs-on:")[0]));
  assert.equal(condition, normalize(core.split("SPLIT_CHECKS: >-")[1].split("{{")[1].split("}}")[0]));
  const steps = body => body.split("      - name: Install frontend dependencies")[1]
    .split("      - name: Check Windows live usage cache rewrites")[0].split("\n  #")[0].trim();
  const guard = "        if: env.SPLIT_CHECKS != 'true'\n";
  assert.equal(steps(core).split(guard).length - 1, 5);
  assert.equal(steps(core).replaceAll(guard, ""), steps(checks));
  assert.match(core, /- name: Build frontend\n        working-directory:/);
});

const cacheAction = readFileSync(new URL("../../.github/actions/windows-rust-cache/action.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");

test("hybrid check and test caches have one main-only writer each, data is read-only", () => {
  const core = job("windows-artifacts");
  assert.match(core, /if: env.SPLIT_CHECKS != 'true' && inputs.runner != 'jacy'\n +uses: Swatinem\/rust-cache@v2/);
  assert.match(core, /if: env.SPLIT_CHECKS == 'true'\n +uses: \.\/\.github\/actions\/windows-rust-cache/);
  for (const [name, scope, writer] of [
    ["windows-artifacts", "test", true],
    ["windows-checks-hybrid", "check", true],
    ["windows-data-hybrid", "test", false],
  ]) {
    const body = job(name);
    assert.doesNotMatch(body, /continue-on-error/);
    const pieces = body.split("uses: ./.github/actions/windows-rust-cache");
    assert.equal(pieces.length, 2);
    assert.ok(pieces[1].trimStart().startsWith('with:\n          scope: ' + scope + '\n          save-if: "' + writer + '"'));
    assert.ok(pieces[1].includes("cargo clean --package sherpa-onnx-sys"));
  }
  assert.match(cacheAction, /shared-key: windows-hybrid-\$\{\{ inputs.scope \}\}/);
  assert.match(cacheAction, /inputs.save-if == 'true' && github.ref == 'refs\/heads\/main'/);
  assert.match(cacheAction, /add-rust-environment-hash-key: "true"/);
  for (const option of ["cache-workspace-crates", "cache-bin", "cache-on-failure"]) {
    assert.ok(cacheAction.includes(option + ': "false"'));
  }
});

test("only cache restore may fail open, partial targets are isolated on disposable runners", () => {
  assert.match(cacheAction, /uses: Swatinem\/rust-cache@v2\n +continue-on-error: true/);
  assert.equal(cacheAction.match(/continue-on-error/g).length, 1);
  assert.match(cacheAction, /steps.deps.outcome != 'success' \|\| steps.deps.outputs.cache-hit != 'true'/);
  assert.match(cacheAction, /runner.environment/);
  assert.match(cacheAction, /CACHE_RUNNER -ne 'github-hosted' -or \$env:CARGO_TARGET_DIR/);
  assert.match(cacheAction, /Move-Item -LiteralPath \$target -Destination \$quarantine -ErrorAction Stop/);
});

test("release still requires matching successful build and local acceptance", () => {
  const release = workflow("release-assets");
  assert.match(release, /run.conclusion !== 'success'/);
  assert.match(release, /acceptedAttempt < 1 \|\| acceptedAttempt > run.run_attempt/);
  assert.match(release, /Get-FileHash .*codex-plus-plus\.exe.*SHA256/);
  assert.match(release, /\$env:ACCEPTED_EXE/);
});

const hash = "e".repeat(64);

test("JACY PowerShell entry checks the actual staged and tested EXE before export", {
  skip: process.platform !== "win32",
}, () => {
  const fixture = Buffer.from("test only");
  const digest = createHash("sha256").update(fixture).digest("hex");
  const info = {runId: "123", runAttempt: "1", commit: "b".repeat(40), repository: "jacywallny/CodexPlusPlus",
    buildMode: "checked", runnerOS: "Windows", testFilter: "", version: "fixture"};
  for (const mode of ["ok", "changed", "stale"]) {
    const cwd = mkdtempSync(join(tmpdir(), "jacy-entry-"));
    const stage = join(cwd, "dist/windows");
    mkdirSync(join(stage, "app"), { recursive: true });
    writeFileSync(join(stage, "app/codex-plus-plus.exe"), fixture);
    writeFileSync(join(stage, "build-info.json"), JSON.stringify(info));
    writeFileSync(join(stage, "SHA256SUMS.txt"), digest + "  codex-plus-plus.exe\n");
    const scripts = join(cwd, "scripts");
    mkdirSync(scripts);
    const entry = join(scripts, "Test-JacyAcceptance.ps1");
    writeFileSync(entry, readFileSync(new URL("../Test-JacyAcceptance.ps1", import.meta.url), "utf8")
      .replace(/^Assert-InteractiveDesktop\r?$/gm, "# fixture has no desktop"));
    copyFileSync(new URL("../Get-WindowsAcceptancePackage.ps1", import.meta.url), join(scripts, "Get-WindowsAcceptancePackage.ps1"));
    writeFileSync(join(scripts, "Test-OfflinePoolUI.ps1"), "# fixture");
    writeFileSync(join(scripts, "windows-offline-acceptance.mjs"), `
      import {mkdirSync, writeFileSync, copyFileSync} from "node:fs";
      const root = "dist/offline-acceptance/123-check/";
      mkdirSync(root, {recursive:true});
      copyFileSync(process.argv[2], root + "codex-plus-plus.exe");
      if (process.env.MODE === "changed") writeFileSync("dist/windows/app/codex-plus-plus.exe","changed");
      writeFileSync(root + "toolbar.png", "fixture");
      writeFileSync(root + "verified.json", JSON.stringify({run:"123",attempt:process.env.MODE==="stale"?"2":"1",
        commit:process.env.GITHUB_SHA,sha256:process.argv[3],passes:["a","b","c","d","e"]}));
    `);
    const result = spawnSync("pwsh.exe", ["-NoProfile", "-File", entry], {cwd, encoding:"utf8",
      env:{...process.env, GITHUB_EVENT_NAME:"workflow_dispatch", GITHUB_REPOSITORY:info.repository,
        GITHUB_REF:"refs/heads/main", RUNNER_NAME:"jacy-win-x64", GITHUB_RUN_ID:info.runId,
        GITHUB_RUN_ATTEMPT:info.runAttempt, GITHUB_SHA:info.commit, MODE:mode}});
    const output = join(cwd,"dist/jacy-receipt/verified.json");
    assert.equal(result.status === 0, mode === "ok", result.stderr);
    assert.equal(existsSync(output), mode === "ok");
    if (mode === "ok") assert.equal(JSON.parse(readFileSync(output, "utf8")).sha256, digest);
    else assert.match(result.stderr, mode === "changed" ? /EXE changed/ : /Incomplete JACY/);
  }
});

test("one-command build waits for exactly the returned run", () => {
  const calls = [];
  assert.equal(startJacy([], args => {
    calls.push(args);
    return "https://github.com/jacywallny/CodexPlusPlus/actions/runs/104\n";
  }), "104");
  assert.ok(calls[0].includes("jacy_acceptance=true"));
  assert.deepEqual(calls[1].slice(0, 3), ["run", "watch", "104"]);
  assert.ok(calls[1].includes("--exit-status"));
  assert.equal(calls.length, 2);
});

test("no latest-run fallback or automatic redispatch after an ambiguous response", () => {
  let calls = 0;
  assert.throws(() => startJacy(["--publish", "bad"], () => calls++));
  assert.equal(calls, 0);
  assert.throws(() => startJacy([], () => { calls++; return ""; }));
  assert.equal(calls, 1);
});

test("personal Windows runs default to JACY UI acceptance before uploads", () => {
  assert.match(source, /runner:\n[^\n]+\n\s+default: auto/);
  for (const name of ["windows-artifacts", "windows-checks-hybrid", "windows-data-hybrid", "windows-build-hybrid"]) {
    assert.match(job(name), /inputs.runner == 'hybrid' \|\| inputs.runner == 'auto'/);
  }
  const auto = "(inputs.runner == 'auto' && inputs.platform == 'windows' && !inputs.rust_test_filter && github.repository == 'jacywallny/CodexPlusPlus' && github.ref == 'refs/heads/main')";
  assert.ok(job("windows-artifacts").includes("!" + auto));
  assert.ok(job("windows-build").includes("!" + auto));
  assert.ok(job("windows-hybrid-check").includes("|| " + auto));
  assert.match(source, /jacy_acceptance:\n[^]*?type: choice\n\s+options: \[auto, "true", "false"\]\n\s+default: auto/);
  assert.match(job("windows-build-hybrid"), /jacy_acceptance: .*inputs.jacy_acceptance != 'false'/);
  const packaging = workflow("windows-packaging");
  assert.match(packaging, /Freeze verified JACY build for LAN acceptance\n\s+if: inputs.compact && !inputs.jacy_acceptance/);
  assert.match(packaging, /Run JACY offline acceptance\n\s+if: inputs.jacy_acceptance[^]*?Test-JacyAcceptance.ps1[^]*?Upload checked Windows binary once/);
  assert.match(packaging, /Upload JACY acceptance receipt[^]*?path: dist\/jacy-receipt\/verified.json/);
});

function jacyFixture() {
  const [receipt, digest, run, jobs] = fixture();
  receipt.runner = jobs[1].runner_name = "jacy-win-x64";
  receipt.passes = ["migration", "MCP", "pools", "switches", "restart"];
  jobs[1].steps = ["Run JACY offline acceptance", "Upload checked Windows binary once",
                   "Upload checked Windows manifest", "Upload JACY acceptance receipt"]
    .map(name => ({name, conclusion: "success"}));
  const manifest = {repository: run.head_repository.full_name, ref: "refs/heads/main", runnerOS: "Windows",
    buildMode: "checked", testFilter: "", runId: run.id, runAttempt: run.run_attempt, commit: run.head_sha};
  return [receipt, manifest, digest + "  codex-plus-plus.exe\r\n", run, jobs];
}

test("remote verification requires no EXE download", () => {
  assert.equal(confirmJacy(...jacyFixture()), "2:" + hash);
});

test("rerun --failed reuses an earlier JACY attempt when receipt, manifest, and JACY job all match", () => {
  const args = jacyFixture();
  args[0].attempt = "1";
  args[1].runAttempt = "1";
  args[4][1].run_attempt = 1;
  assert.equal(confirmJacy(...args), "1:" + hash);
  args[4][1].run_attempt = 2;
  assert.throws(() => confirmJacy(...args), /JACY job attempt mismatch/);
});

for (const [name, change] of Object.entries({
  "stale run": a => { a[1].runId = 97; },
  "mismatched manifest attempt": a => { a[0].attempt = 1; },
  "future attempt": a => { a[0].attempt = 3; a[1].runAttempt = 3; },
  "wrong checksum": a => { a[0].sha256 = "f".repeat(64); },
  "duplicate EXE": a => { a[2] += a[2]; },
  "failed cloud suite": a => { a[4][0].conclusion = "failure"; },
  "skipped UI": a => { a[4][1].steps[0].conclusion = "skipped"; },
  "incomplete checks": a => { a[0].passes.pop(); },
  "wrong runner": a => { a[4][1].runner_name = "other"; },
  "filtered tests": a => { a[1].testFilter = "only"; },
})) {
  test("JACY rejects " + name, () => {
    const args = jacyFixture();
    change(args);
    assert.throws(() => confirmJacy(...args));
  });
}

test("publish uses the verified run, EXE and tag exactly once", () => {
  const args = jacyFixture();
  const run = args[3], accepted = confirmJacy(...args);
  const publish = (tag, sha, refs = []) => publishArgs(tag, "1.2.3+4", run, accepted, sha, refs);
  const cmd = publish("v1.2.3.4", run.head_sha);
  for (const value of ["release-assets.yml", "windows_build_run_id=98", "accepted_exe=" + accepted,
                       "tag=v1.2.3.4", "publish=true"]) assert.ok(cmd.includes(value));
  assert.throws(() => publish("v1.2.3.5", run.head_sha));
  assert.throws(() => publish("v1.2.3.4", "b".repeat(40)));
  assert.throws(() => publish("v1.2.3.4", run.head_sha, [{ ref: "refs/tags/v1.2.3.4" }]));
});
function fixture() {
  const receipt = {run: "98", attempt: "2", sha256: hash, commit: "a".repeat(40), passes: ["offline checks"]};
  const run = {id: 98, run_attempt: 2, head_sha: receipt.commit,
    head_repository: {full_name: "jacywallny/CodexPlusPlus"}, head_branch: "main",
    event: "workflow_dispatch", path: ".github/workflows/pr-build.yml", status: "completed", conclusion: "success"};
  const jobs = [
    {name: "Windows artifacts", labels: ["windows-latest"], conclusion: "success",
      steps: ["Frontend tests", "Native Fast regression tests", "Check native browser inspector bundle",
        "TypeScript check", "Build frontend", "Rust workspace check (fast-fail)", "Rust tests", "Data tests (shared memory budget)"]
        .map(name => ({ name, conclusion: "success" }))},
    {name: "windows-build-hybrid / Windows build and package", labels: ["self-hosted","jacy"], conclusion: "success"},
    {name: "Verify parallel Windows jobs", labels: ["ubuntu-latest"], conclusion: "success"},
  ];
  return [receipt, hash, run, jobs];
}

test("confirmed local EXE yields the existing release input", () => {
  assert.equal(confirm(...fixture()), "2:" + hash);
});

test("split Windows checks must be complete and unique, including both frontend builds", () => {
  const args = jacyFixture();
  const jobs = args[4];
  const core = jobs[0];
  const data = core.steps.pop();
  const rust = core.steps.pop();
  const checks = {...core, name: "Windows frontend and workspace checks", steps: core.steps};
  core.steps = [rust, {...checks.steps.find(s => s.name === "Build frontend")}];
  jobs.push({...core, name: "Windows data tests", steps: [data]});
  assert.throws(() => confirmJacy(...args));
  jobs.push(checks);
  assert.equal(confirmJacy(...args), "2:" + hash);
  for (const step of [...checks.steps, ...core.steps]) {
    step.conclusion = "skipped";
    assert.throws(() => confirmJacy(...args), { message: step.name });
    step.conclusion = "success";
  }
  for (const bad of [{conclusion: "failure"}, {conclusion: "cancelled"}, {labels: ["ubuntu-latest"]}]) {
    jobs[jobs.length - 1] = {...checks, ...bad};
    assert.throws(() => confirmJacy(...args));
  }
  jobs[jobs.length - 1] = checks;
  jobs.push(checks);
  assert.throws(() => confirmJacy(...args));
});

test("parallel data suite must succeed on Windows and cannot be skipped or duplicated", () => {
  const args = jacyFixture();
  const jobs = args[4];
  const dataStep = jobs[0].steps.at(-1);
  dataStep.conclusion = "skipped";
  assert.throws(() => confirmJacy(...args));
  const data = {name: "Windows data tests", labels: ["windows-latest"], conclusion: "success",
    steps: [{name: dataStep.name, conclusion: "success"}]};
  jobs.push(data);
  assert.equal(confirmJacy(...args), "2:" + hash);
  for (const bad of [{conclusion: "failure"}, {steps: []}, {labels: ["ubuntu-latest"]}]) {
    jobs[jobs.length - 1] = {...data, ...bad};
    assert.throws(() => confirmJacy(...args));
  }
  jobs.push(data);
  assert.throws(() => confirmJacy(...args));
});

for (const [name, change] of Object.entries({
  "changed executable": args => { args[1] = "f".repeat(64); },
  "empty local report": ([receipt]) => { receipt.passes = []; },
  "future attempt": ([receipt]) => { receipt.attempt = "3"; },
  "zero attempt": ([receipt]) => { receipt.attempt = "0"; },
  "wrong commit": ([receipt]) => { receipt.commit = "c".repeat(40); },
  "cancelled verification": args => { args[2].conclusion = "cancelled"; },
  "skipped data suite": args => { args[3][0].steps.at(-1).conclusion = "skipped"; },
  "missing JACY job": args => { args[3].splice(1, 1); },
  "untrusted branch": args => { args[2].head_branch = "feature"; },
  "failed merge check": args => { args[3][2].conclusion = "failure"; },
})) {
  test("reject " + name, () => {
    const args = fixture();
    change(args);
    assert.throws(() => confirm(...args));
  });
}
