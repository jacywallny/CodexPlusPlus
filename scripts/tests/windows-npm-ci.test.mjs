import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { install } from "../windows-npm-ci.mjs";

test("npm retries a reset then returns success", async () => {
  const waits = [];
  const results = [{ status: 1, stderr: "npm error code ECONNRESET\r\n" }, { status: 0 }];
  assert.equal(await install(() => results.shift(), ms => waits.push(ms)), 0);
  assert.deepEqual(waits, [5000]);
});

test("npm preserves the failure code and bounds network retries", async () => {
  for (const [code, expected] of [["ETIMEDOUT", 3], ["EUSAGE", 1], ["EINTEGRITY", 1], ["1", 1]]) {
    let calls = 0;
    assert.equal(await install(() => {
      calls++;
      return { status: 7, stderr: "npm error code " + code + "\n" };
    }, () => {}), 7);
    assert.equal(calls, expected);
  }
});

test("JACY verification and packaging share environment and cache policy", () => {
  for (const name of ["pr-build", "windows-packaging"]) {
    const source = readFileSync(new URL("../../.github/workflows/" + name + ".yml", import.meta.url), "utf8");
    const job = source.slice(0, source.indexOf("- name: Build frontend"));
    for (const token of ["GITHUB_PATH", "CARGO_HOME", "RUSTUP_HOME", "CARGO_TARGET_DIR", "npm_config_cache",
      "inputs.runner != 'jacy' && 'npm' || ''", "node ../../scripts/windows-npm-ci.mjs"]) assert.ok(job.includes(token), token);
  }
});
