import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { confirm } from "../confirm-windows-hybrid.mjs";

const workflow = name => readFileSync(new URL("../../.github/workflows/" + name + ".yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const source = workflow("pr-build");
const job = name => source.split("\n  " + name + ":\n")[1].split(/\n  [\w-]+:\n/)[0];

test("hybrid jobs start independently, with no JACY verification or duplicate packaging", () => {
  assert.match(source, /options: \[github, jacy, hybrid\]/);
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
  assert.match(check, /needs: \[windows-artifacts, windows-build-hybrid\]/);
  assert.match(check, /always\(\)/);
  assert.match(check, /"\$TESTS" != success \|\| "\$BUILD" != success/);
  assert.match(check, /exit 1/);
});

test("release still requires matching successful build and local acceptance", () => {
  const release = workflow("release-assets");
  assert.match(release, /run.conclusion !== 'success'/);
  assert.match(release, /Number\(accepted.split\(':'\)\[0\]\) !== run.run_attempt/);
  assert.match(release, /Get-FileHash .*codex-plus-plus\.exe.*SHA256/);
  assert.match(release, /\$env:ACCEPTED_EXE/);
});

const hash = "e".repeat(64);
function fixture() {
  const receipt = {run: "98", attempt: "2", sha256: hash, commit: "a".repeat(40), passes: ["offline checks"]};
  const run = {id: 98, run_attempt: 2, head_sha: receipt.commit,
    head_repository: {full_name: "jacywallny/CodexPlusPlus"}, head_branch: "main",
    event: "workflow_dispatch", path: ".github/workflows/pr-build.yml", status: "completed", conclusion: "success"};
  const jobs = [
    {name: "Windows artifacts", labels: ["windows-latest"], conclusion: "success",
      steps: ["Frontend tests", "TypeScript check", "Rust tests", "Data tests (shared memory budget)"]
        .map(name => ({ name, conclusion: "success" }))},
    {name: "windows-build-hybrid / Windows build and package", labels: ["self-hosted","jacy"], conclusion: "success"},
    {name: "Verify parallel Windows jobs", labels: ["ubuntu-latest"], conclusion: "success"},
  ];
  return [receipt, hash, run, jobs];
}

test("confirmed local EXE yields the existing release input", () => {
  assert.equal(confirm(...fixture()), "2:" + hash);
});

for (const [name, change] of Object.entries({
  "changed executable": args => { args[1] = "f".repeat(64); },
  "empty local report": ([receipt]) => { receipt.passes = []; },
  "wrong attempt": ([receipt]) => { receipt.attempt = "1"; },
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
