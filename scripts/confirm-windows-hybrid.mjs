// --start-jacy dispatches a build. Only --publish <tag> requests publication.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { checkAgentPaths } from "./check-agent-paths.mjs";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { windowsReleaseVersion } from "./release-meta.mjs";

const repo = "jacywallny/CodexPlusPlus";

export function confirm(receipt, digest, run, jobs) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(receipt.sha256, digest, "Offline EXE changed");
  assert.ok(Array.isArray(receipt.passes) && receipt.passes.length > 0, "No offline checks");
  assert.equal(String(receipt.run), String(run.id));
  const receiptAttempt = Number(receipt.attempt);
  const runAttempt = Number(run.run_attempt);
  assert.ok(Number.isInteger(receiptAttempt) && receiptAttempt >= 1 && receiptAttempt <= runAttempt, "Receipt attempt out of range");
  assert.equal(receipt.commit, run.head_sha);
  assert.equal(run.head_repository?.full_name, repo);
  assert.equal(run.head_branch, "main");
  assert.equal(run.event, "workflow_dispatch");
  assert.equal(run.path, ".github/workflows/pr-build.yml");
  assert.equal(run.status, "completed");
  assert.equal(run.conclusion, "success");
  const dataStep = "Data tests (shared memory budget)";
  const dataJobs = jobs.filter(job => job.name === "Windows data tests");
  const checks = ["Frontend tests", "Native Fast regression tests", "Check native browser inspector bundle",
    "TypeScript check", "Rust workspace check (fast-fail)"];
  const checksJob = "Windows frontend and workspace checks";
  const split = jobs.some(job => job.name === checksJob);
  const coreSteps = ["Build frontend", "Rust tests"];
  if (split) assert.equal(dataJobs.length, 1, "Missing parallel data suite");
  else coreSteps.push(...checks); // Older runs performed these checks in Windows artifacts.
  if (dataJobs.length) {
    assert.equal(dataJobs.length, 1);
    const [data] = dataJobs;
    assert.equal(data.conclusion, "success");
    assert.ok(data.labels.includes("windows-latest"));
    assert.ok(data.steps.some(s => s.name === dataStep && s.conclusion === "success"), dataStep);
  } else {
    // Older runs only qualify if the original Windows job actually ran the data suite.
    coreSteps.push(dataStep);
  }
  for (const [name, label] of [
    ["Windows artifacts", "windows-latest"],
    ...(split ? [[checksJob, "windows-latest"]] : []),
    ["windows-build-hybrid / Windows build and package", "jacy"],
    ["Verify parallel Windows jobs", "ubuntu-latest"],
  ]) {
    const matches = jobs.filter(job => job.name === name);
    assert.equal(matches.length, 1, name);
    const [job] = matches;
    assert.equal(job.conclusion, "success", name);
    assert.ok(job.labels.includes(label), label);
    if (label === "jacy" && job.run_attempt != null) {
      assert.equal(String(receipt.attempt), String(job.run_attempt), "JACY job attempt mismatch");
    }
    if (label === "windows-latest") {
      for (const step of name === checksJob ? [...checks, "Build frontend"] : coreSteps) {
        assert.ok(job.steps.some(s => s.name === step && s.conclusion === "success"), step);
      }
    }
  }
  return String(receipt.attempt) + ":" + digest;
}

export function confirmJacy(receipt, manifest, checksums, run, jobs) {
  const job = jobs.find(j => j.name === "windows-build-hybrid / Windows build and package");
  assert.equal(job?.runner_name, "jacy-win-x64");
  assert.equal(receipt.runner, job.runner_name);
  for (const name of ["Run JACY offline acceptance", "Upload checked Windows binary once",
                      "Upload checked Windows manifest", "Upload JACY acceptance receipt"]) {
    assert.ok(job.steps.some(step => step.name === name && step.conclusion === "success"), name);
  }
  assert.equal(manifest.repository, repo);
  assert.equal(manifest.ref, "refs/heads/main");
  assert.equal(manifest.buildMode, "checked");
  assert.equal(manifest.runnerOS, "Windows");
  assert.equal(manifest.testFilter, "");
  assert.equal(manifest.commit, run.head_sha);
  assert.equal(String(manifest.runId), String(run.id));
  assert.equal(String(manifest.runAttempt), String(receipt.attempt));
  assert.ok(Array.isArray(receipt.passes) && new Set(receipt.passes).size >= 5);
  const matches = [...checksums.matchAll(/^([a-f0-9]{64})[ \t]+\*?codex-plus-plus\.exe\r?$/gmi)];
  assert.equal(matches.length, 1);
  return confirm(receipt, matches[0][1].toLowerCase(), run, jobs);
}

function remote(runId) {
  assert.match(runId, /^[1-9]\d{0,19}$/);
  const endpoint = "repos/" + repo + "/actions/runs/" + runId;
  const api = path => JSON.parse(execFileSync("gh", ["api", "--hostname", "github.com", path], { encoding: "utf8" }));
  const run = api(endpoint);
  assert.equal(String(run.id), runId);
  assert.match(String(run.run_attempt), /^[1-9]\d{0,3}$/);
  const { jobs } = api(endpoint + "/attempts/" + run.run_attempt + "/jobs?per_page=100");
  return [run, jobs];
}

export function publishArgs(tag, version, run, accepted, mainSha, refs) {
  assert.match(tag, /^v\d+\.\d+\.\d+(\.[1-9]\d*)?$/);
  assert.equal(tag, "v" + windowsReleaseVersion(version));
  assert.equal(run.head_sha, mainSha, "main changed after verification");
  assert.ok(!refs.some(r => r.ref === "refs/tags/" + tag), "Tag already exists");
  return ["workflow", "run", "release-assets.yml", "-R", "github.com/" + repo, "--ref", "main",
          "-f", "tag=" + tag, "-f", "platform=windows", "-f", "publish=true",
          "-f", "windows_build_run_id=" + run.id, "-f", "accepted_exe=" + accepted];
}

export function startJacy(options, gh = args => execFileSync("gh", args, {encoding: "utf8"})) {
  assert.ok(!options.length || (options.length === 2 && options[0] === "--publish" &&
    /^v\d+\.\d+\.\d+(\.[1-9]\d*)?$/.test(options[1])));
  checkAgentPaths();
  const scope = ["-R", "github.com/" + repo];
  const url = gh(["workflow", "run", "pr-build.yml", ...scope, "--ref", "main",
                  "-f", "platform=windows", "-f", "runner=hybrid", "-f", "jacy_acceptance=true"]);
  const match = url.trim().match(/^https:\/\/github\.com\/jacywallny\/CodexPlusPlus\/actions\/runs\/([1-9]\d{0,19})$/);
  assert.ok(match, "Build dispatched but no unique run URL returned. Check Actions before retrying.");
  console.error("JACY build", match[1]);
  gh(["run", "watch", match[1], ...scope, "--interval", "30", "--exit-status", "--compact"]);
  return match[1];
}

function jacy(runId, options) {
  assert.ok(!options.length || (options.length === 2 && options[0] === "--publish"));
  const [run, jobs] = remote(runId);
  assert.equal(run.conclusion, "success");
  const parent = resolve("dist/jacy-verification");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, runId + "-"));
  execFileSync("gh", ["run", "download", runId, "-R", "github.com/" + repo, "-n", "codex-plus-plus-windows-build-info", "-D", dir]);
  const read = name => readFileSync(join(dir, name), "utf8");
  const manifest = JSON.parse(read("build-info.json"));
  assert.match(String(manifest.runAttempt), /^[1-9]\d{0,3}$/);
  execFileSync("gh", ["run", "download", runId, "-R", "github.com/" + repo, "-n", "codex-plus-plus-jacy-receipt-" + manifest.runAttempt, "-D", dir]);
  const accepted = confirmJacy(JSON.parse(read("verified.json")), manifest, read("SHA256SUMS.txt"), run, jobs);
  if (!options.length) return console.log(accepted);
  const tag = options[1];
  assert.match(tag, /^v\d+\.\d+\.\d+(\.[1-9]\d*)?$/);
  const git = path => JSON.parse(execFileSync("gh", ["api", "--hostname", "github.com",
    "repos/" + repo + "/git/" + path], { encoding: "utf8" }));
  const args = publishArgs(tag, manifest.version, run, accepted, git("ref/heads/main").object.sha,
                           git("matching-refs/tags/" + tag));
  execFileSync("gh", args, { stdio: "inherit" });
}

async function main(file) {
  const receipt = JSON.parse(readFileSync(file, "utf8"));
  assert.match(String(receipt.run), /^[1-9]\d{0,19}$/);
  assert.match(String(receipt.attempt), /^[1-9]\d{0,3}$/);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(join(dirname(file), "codex-plus-plus.exe"))) hash.update(chunk);
  const [run, jobs] = remote(String(receipt.run));
  console.log(confirm(receipt, hash.digest("hex"), run, jobs));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] === "--start-jacy") {
    const options = process.argv.slice(3);
    const runId = startJacy(options, args => execFileSync("gh", args, {
      encoding: "utf8", stdio: args[0] === "run" ? "inherit" : ["ignore", "pipe", "inherit"],
    }));
    jacy(runId, options);
  } else if (process.argv[2] === "--jacy") jacy(process.argv[3], process.argv.slice(4));
  else await main(process.argv[2]);
}
