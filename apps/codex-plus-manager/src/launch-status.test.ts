import assert from "node:assert/strict";
import test from "node:test";

import { resolveLaunchStatus, launchCompletionNotice, pollLaunchCompletion } from "./launch-status.ts";

test("restart polling ignores the previous run and waits for a slow Windows launch", async () => {
  let elapsedMs = 0;
  const ready = { status: "running", message: "ready", started_at_ms: 100 };
  const result = await pollLaunchCompletion(
    100,
    async () => elapsedMs >= 56_000 ? ready : elapsedMs === 0
      ? { status: "running", message: "previous", started_at_ms: 99 }
      : { status: "starting", message: "syncing history", started_at_ms: 100 },
    async (ms) => { elapsedMs += ms; },
    () => elapsedMs,
  );
  assert.equal(result, ready);
  assert.equal(elapsedMs, 56_000);
});

test("restart polling gives up when the current launch never reaches a result", async () => {
  let elapsedMs = 0;
  const result = await pollLaunchCompletion(
    100,
    async () => ({ status: "starting", message: "starting", started_at_ms: 100 }),
    async (ms) => { elapsedMs += ms; },
    () => elapsedMs,
  );
  assert.equal(result, null);
  assert.equal(elapsedMs, 120_000);
});

test("restart waits for the current result through transient reads and stops on every terminal status", async () => {
  for (const status of ["failed", "crashed", "stopped", "running_degraded", "running"]) {
    let elapsedMs = 0;
    let calls = 0;
    const terminal = { status, message: "current", started_at_ms: 101 };
    const result = await pollLaunchCompletion(100, async () => {
      calls++;
      if (calls === 1 || calls === 2 || calls === 4) throw new Error("busy");
      if (calls === 3) return null;
      if (calls === 5) return { ...terminal, started_at_ms: 99 };
      if (calls === 6) return { ...terminal, started_at_ms: Number.NaN };
      return terminal;
    }, async (ms) => { elapsedMs += ms; }, () => elapsedMs);
    assert.equal(result, terminal);
    assert.equal(calls, 7);
    assert.equal(elapsedMs, 3000);
  }
});

test("repeated read errors do not hold the launch controls for two minutes", async () => {
  let elapsedMs = 0;
  const result = await pollLaunchCompletion(100, async () => { throw new Error("unavailable"); },
    async (ms) => { elapsedMs += ms; }, () => elapsedMs);
  assert.equal(result, null);
  assert.equal(elapsedMs, 1000);
  assert.equal(launchCompletionNotice(result, 100).status, "accepted");
});

test("completion notice never reports pending or stale launch as successful", () => {
  for (const snapshot of [null, { status: "starting", message: "starting", started_at_ms: 100 },
    { status: "running", message: "previous", started_at_ms: 99 }]) {
    assert.equal(launchCompletionNotice(snapshot, 100).status, "accepted");
  }
  assert.equal(launchCompletionNotice({ status: "failed", message: "failure", started_at_ms: 101 }, 100).message, "failure");
  assert.equal(launchCompletionNotice({ status: "running", message: "ready", started_at_ms: 101 }, 100).status, "ok");
});

test("launch status ignores a terminal result from an older request", () => {
  assert.equal(
    resolveLaunchStatus(
      { status: "failed", message: "old failure", started_at_ms: 99 },
      100,
    ),
    "stale",
  );
});

test("launch status waits while the current request is starting", () => {
  assert.equal(
    resolveLaunchStatus(
      { status: "starting", message: "starting", started_at_ms: 100 },
      100,
    ),
    "pending",
  );
});

test("launch status accepts ready and degraded launches", () => {
  assert.equal(
    resolveLaunchStatus(
      { status: "running", message: "ready", started_at_ms: 101 },
      100,
    ),
    "success",
  );
  assert.equal(
    resolveLaunchStatus(
      { status: "running_degraded", message: "waiting for bridge", started_at_ms: 102 },
      100,
    ),
    "success",
  );
});

test("launch status surfaces current background failures", () => {
  assert.equal(
    resolveLaunchStatus(
      { status: "failed", message: "port is occupied", started_at_ms: 101 },
      100,
    ),
    "failed",
  );
});
