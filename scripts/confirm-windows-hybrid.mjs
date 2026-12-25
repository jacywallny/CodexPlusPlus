// Read-only check. Only print accepted_exe when the local receipt and both jobs agree.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repo = "jacywallny/CodexPlusPlus";

export function confirm(receipt, digest, run, jobs) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(receipt.sha256, digest, "Offline EXE changed");
  assert.ok(Array.isArray(receipt.passes) && receipt.passes.length > 0, "No offline checks");
  assert.equal(String(receipt.run), String(run.id));
  assert.equal(String(receipt.attempt), String(run.run_attempt));
  assert.equal(receipt.commit, run.head_sha);
  assert.equal(run.head_repository?.full_name, repo);
  assert.equal(run.head_branch, "main");
  assert.equal(run.event, "workflow_dispatch");
  assert.equal(run.path, ".github/workflows/pr-build.yml");
  assert.equal(run.status, "completed");
  assert.equal(run.conclusion, "success");
  for (const [name, label] of [
    ["Windows artifacts", "windows-latest"],
    ["windows-build-hybrid / Windows build and package", "jacy"],
    ["Verify parallel Windows jobs", "ubuntu-latest"],
  ]) {
    const matches = jobs.filter(job => job.name === name);
    assert.equal(matches.length, 1, name);
    const [job] = matches;
    assert.equal(job.conclusion, "success", name);
    assert.ok(job.labels.includes(label), label);
    if (label === "windows-latest") {
      for (const step of ["Frontend tests", "TypeScript check", "Rust tests", "Data tests (shared memory budget)"]) {
        assert.ok(job.steps.some(s => s.name === step && s.conclusion === "success"), step);
      }
    }
  }
  return String(run.run_attempt) + ":" + digest;
}

async function main(file) {
  const receipt = JSON.parse(readFileSync(file, "utf8"));
  assert.match(String(receipt.run), /^[1-9]\d{0,19}$/);
  assert.match(String(receipt.attempt), /^[1-9]\d{0,3}$/);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(join(dirname(file), "codex-plus-plus.exe"))) hash.update(chunk);
  const endpoint = "repos/" + repo + "/actions/runs/" + receipt.run;
  const api = path => JSON.parse(execFileSync("gh", ["api", "--hostname", "github.com", path], { encoding: "utf8" }));
  const run = api(endpoint);
  const { jobs } = api(endpoint + "/attempts/" + receipt.attempt + "/jobs?per_page=100");
  console.log(confirm(receipt, hash.digest("hex"), run, jobs));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv[2]);
}
