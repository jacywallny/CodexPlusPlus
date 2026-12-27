import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildBundleArgs,
  buildNsisArgs,
  buildReleaseTestBlock,
  computeSyncFingerprint,
  detectChangedTestPackages,
  isVersionOnlyCargoDiff,
  selectBuildProfile,
  shouldUseNextest,
} from "../jacy-dev.mjs";

test("computeSyncFingerprint changes when HEAD or dirty diff changes", () => {
  const a = computeSyncFingerprint("aaa", "diff1");
  const b = computeSyncFingerprint("aaa", "diff1");
  const c = computeSyncFingerprint("aaa", "diff2");
  const d = computeSyncFingerprint("bbb", "diff1");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
});

test("buildBundleArgs uses incremental range when remote HEAD is an ancestor", () => {
  const remoteHead = "1111111111111111111111111111111111111111";
  const head = "2222222222222222222222222222222222222222";
  assert.deepEqual(
    buildBundleArgs("tmp/head.bundle", { head, remoteHead, isRemoteAncestor: true }),
    ["bundle", "create", "tmp/head.bundle", `${remoteHead}..HEAD`]
  );
  assert.deepEqual(
    buildBundleArgs("tmp/head.bundle", { head, remoteHead, isRemoteAncestor: false }),
    ["bundle", "create", "tmp/head.bundle", "HEAD"]
  );
  assert.deepEqual(
    buildBundleArgs("tmp/head.bundle", { head, remoteHead: "", isRemoteAncestor: false }),
    ["bundle", "create", "tmp/head.bundle", "HEAD"]
  );
});

test("shouldUseNextest falls back to cargo test for --doc, passthrough --, or --cargo-test", () => {
  assert.equal(shouldUseNextest(["-p", "codex-plus-core", "--lib"]), true);
  assert.equal(shouldUseNextest(["-p", "codex-plus-core", "--test", "all", "relay_config::"]), true);
  assert.equal(shouldUseNextest(["-p", "codex-plus-core", "--doc"]), false);
  assert.equal(shouldUseNextest(["-p", "codex-plus-data", "--", "--test-threads=1"]), false);
  assert.equal(shouldUseNextest(["-p", "codex-plus-core", "--lib"], { forceCargoTest: true }), false);
});

test("selectBuildProfile supports fast-release for local testing and release by default", () => {
  assert.deepEqual(selectBuildProfile(["--pull"]), {
    cargoFlags: ["--release"],
    targetSubdir: "release",
    label: "release",
  });
  assert.deepEqual(selectBuildProfile(["--pull", "--fast"]), {
    cargoFlags: ["--profile", "fast-release"],
    targetSubdir: "fast-release",
    label: "fast-release",
  });
});

test("Cargo.toml defines release & fast-release profiles, NSIS supports FAST_COMPRESS, and nextest.toml configures jacy-ci", () => {
  const cargoToml = readFileSync(new URL("../../Cargo.toml", import.meta.url), "utf8");
  assert.match(cargoToml, /\[profile\.release\]/);
  assert.match(cargoToml, /opt-level = 1/);
  assert.match(cargoToml, /\[profile\.release\.package\."\*"]/);
  assert.match(cargoToml, /opt-level = 2/);
  assert.match(cargoToml, /incremental = true/);
  assert.match(cargoToml, /strip = "debuginfo"/);
  assert.match(cargoToml, /\[profile\.fast-release\]/);
  assert.match(cargoToml, /inherits = "release"/);
  const managerCargoToml = readFileSync(new URL("../../apps/codex-plus-manager/src-tauri/Cargo.toml", import.meta.url), "utf8");
  assert.match(managerCargoToml, /crate-type = \["rlib"\]/);
  const nsi = readFileSync(new URL("../installer/windows/CodexPlusPlus.nsi", import.meta.url), "utf8");
  assert.match(nsi, /!ifdef FAST_COMPRESS/);
  assert.match(nsi, /SetCompressor zlib/);
  const nextestToml = readFileSync(new URL("../../.config/nextest.toml", import.meta.url), "utf8");
  assert.match(nextestToml, /package\(codex-plus-data\)/);
  assert.match(nextestToml, /max-threads = 1/);
  assert.match(nextestToml, /\[profile\.jacy-ci\]/);
  assert.match(nextestToml, /test-threads = 8/);
});

test("isVersionOnlyCargoDiff distinguishes pure version bumps from dependency changes", () => {
  const versionOnly = [
    "diff --git a/Cargo.toml b/Cargo.toml",
    "--- a/Cargo.toml",
    "+++ b/Cargo.toml",
    "@@ -11 +11 @@",
    '-version = "2.9.20+1"',
    '+version = "2.9.20+2"',
  ].join("\n");
  const depChange = `${versionOnly}\n+serde = "1.0"`;
  assert.equal(isVersionOnlyCargoDiff(versionOnly), true);
  assert.equal(isVersionOnlyCargoDiff(depChange), false);
  assert.equal(isVersionOnlyCargoDiff(""), false);
});

test("detectChangedTestPackages scopes manager-only changes and ignores version-only Cargo files", () => {
  assert.deepEqual(detectChangedTestPackages(["apps/codex-plus-manager/src-tauri/src/lib.rs"]), ["codex-plus-manager"]);
  assert.deepEqual(detectChangedTestPackages(["crates/codex-plus-data/src/lib.rs"]), ["codex-plus-data", "codex-plus-manager"]);
  assert.equal(detectChangedTestPackages(["crates/codex-plus-core/src/lib.rs"]), null);
  assert.equal(detectChangedTestPackages(["assets/inject/renderer-inject.js"]), null);
  assert.equal(detectChangedTestPackages(["Cargo.toml"]), null);
  assert.equal(detectChangedTestPackages(["Cargo.lock"]), null);
  assert.deepEqual(
    detectChangedTestPackages(["Cargo.toml", "Cargo.lock", "apps/codex-plus-manager/src/App.tsx"], {
      versionOnlyCargoFiles: ["Cargo.toml", "Cargo.lock"],
    }),
    ["codex-plus-manager"]
  );
  assert.deepEqual(detectChangedTestPackages(["CHANGELOG.md"]), ["codex-plus-manager"]);
});

test("buildNsisArgs enables FAST_COMPRESS by default and supports lzma override", () => {
  assert.ok(buildNsisArgs({ version: "2.9.20.1", viVersion: "2.9.20.1", fastCompress: true }).includes("/DFAST_COMPRESS"));
  assert.ok(!buildNsisArgs({ version: "2.9.20.1", viVersion: "2.9.20.1", fastCompress: false }).includes("/DFAST_COMPRESS"));
});

test("buildReleaseTestBlock waits safely on exited frontend process and uses jacy-ci profile", () => {
  const block = buildReleaseTestBlock({
    skipTests: false,
    skipFrontendTests: false,
    forceCargoTest: false,
    packages: ["codex-plus-manager"],
  });
  assert.match(block, /\$feProc\.WaitForExit\(\)/);
  assert.doesNotMatch(block, /Wait-Process -Id \$feProc\.Id/);
  assert.match(block, /cargo nextest run --profile jacy-ci -p codex-plus-manager --locked/);
});
