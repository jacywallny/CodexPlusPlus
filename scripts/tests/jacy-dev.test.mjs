import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildBundleArgs,
  buildNsisArgs,
  pipelineBlock,
  buildSshTransport,
  computeSyncFingerprint,
  detectChangedTestPackages,
  isVersionOnlyCargoDiff,
  parseLanCandidateIps,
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

test("build --fast reuses the production release profile and output directory", () => {
  const profile = { cargoFlags: ["--release"], targetSubdir: "release", label: "release" };
  assert.deepEqual(selectBuildProfile(["--pull"]), profile);
  assert.deepEqual(selectBuildProfile(["--pull", "--fast"]), profile);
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

test("JACY limits data concurrency, keeps heavy tests mutually exclusive and preserves the default group", () => {
  const toml = readFileSync(new URL("../../.config/nextest.toml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  assert.match(toml, /\[test-groups\.serial-data\]\s+max-threads = 1\b/);
  assert.match(toml, /\[test-groups\.jacy-data\]\s+max-threads = 2\b/);
  const exclusive = "filter = 'test(helper_ws_accepts_large_long_session_message_above_legacy_limits)'";
  assert.ok(toml.includes(exclusive + '\nthreads-required = "num-test-threads"'));
  const overrides = toml.split("[[profile.jacy-ci.overrides]]").slice(1);
  const large = overrides.find(s => s.includes("both_evidence_imports_match_after_the_old_file_record_and_cache_limits"));
  const data = overrides.find(s => s.includes("test-group = 'jacy-data'"));
  assert.match(large, /gateway_proofs_and_rejections_survive_the_old_row_limit_on_reopen/);
  assert.match(large, /native_cache_persists_conflicts_past_the_old_row_limit_after_restart/);
  assert.match(large, /test-group = 'serial-data'/);
  assert.match(large, /test\(::oversized::\)/);
  assert.match(large, /archive_replay_uses_the_shared_budget_across_more_than_256_sources/);
  assert.match(data, /filter = 'package\(codex-plus-data\)'/);
  const priority = s => Number(s.match(/priority = (-?\d+)/)?.[1]);
  assert.ok(overrides.indexOf(large) < overrides.indexOf(data));
  assert.ok(priority(large) > priority(data) && priority(data) > 0);
  const timing = overrides.find(s => s.includes("gateway::apply::tests::refresh_gate_"));
  const frame = overrides.find(s => s.includes(exclusive));
  assert.match(timing, /owned_child_environment_and_owner_are_read_from_held_handles/);
  assert.match(timing, /threads-required = "num-test-threads"/);
  assert.ok(priority(frame) < priority(timing) && priority(timing) < 0);
  assert.doesNotMatch(frame, /threads-required/);
  assert.doesNotMatch(overrides.join("\n"), /default-filter|retries|slow-timeout/);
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

test("buildNsisArgs enables FAST_COMPRESS by default and supports lzma, OUT_FILE, and APP_EXE overrides", () => {
  const fastArgs = buildNsisArgs({
    version: "2.9.20.1",
    viVersion: "2.9.20.1",
    fastCompress: true,
    outFile: "E:\\codexpp-preflight\\release\\v2.9.20.1\\setup.exe",
    appExe: "E:\\codexpp-preflight\\target\\release\\codex-plus-plus.exe",
  });
  assert.ok(fastArgs.includes("/DFAST_COMPRESS"));
  assert.ok(fastArgs.includes("/DOUT_FILE=E:\\codexpp-preflight\\release\\v2.9.20.1\\setup.exe"));
  assert.ok(fastArgs.includes("/DAPP_EXE=E:\\codexpp-preflight\\target\\release\\codex-plus-plus.exe"));
  assert.ok(!buildNsisArgs({ version: "2.9.20.1", viVersion: "2.9.20.1", fastCompress: false }).includes("/DFAST_COMPRESS"));
});

test("JACY prepares Vite before running the validation/build pipeline and stops on failure", () => {
  const block = pipelineBlock({ head: "1".repeat(40), mode: "release", fingerprint: "abc" });
  assert.ok(block.indexOf("npm run vite:build") >= 0);
  assert.ok(block.indexOf("npm run vite:build") < block.indexOf("node scripts/jacy-pipeline.mjs"));
  assert.match(block, /node scripts\/jacy-pipeline\.mjs 'release' [^\n]+\nif \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/);
  assert.match(block, /Missing release validation/);
  assert.doesNotMatch(pipelineBlock({ mode: "rust", head: "1".repeat(40) }), /vite:build/);
});

test("buildSshTransport and parseLanCandidateIps prefer direct LAN OpenSSH when reachable and fall back to ssh-config", () => {
  assert.deepEqual(parseLanCandidateIps("192.168.31.103\r\n192.168.31.103\r\n\n10.6.22.1\nnot-an-ip"), [
    "192.168.31.103",
    "10.6.22.1",
  ]);
  const lan = buildSshTransport({
    lanIp: "192.168.31.103",
    keyPath: "C:/Users/18127/.ssh/id_ed25519_jacywalln_tailscale",
    user: "jacywalln",
    hostKeyAlias: "10.6.22.1",
  });
  assert.equal(lan.mode, "lan-direct");
  assert.equal(lan.target, "jacywalln@192.168.31.103");
  assert.ok(lan.commonArgs.includes("HostKeyAlias=10.6.22.1"));
  assert.ok(lan.commonArgs.includes("C:/Users/18127/.ssh/id_ed25519_jacywalln_tailscale"));

  const fallback = buildSshTransport({ host: "jacy" });
  assert.equal(fallback.mode, "ssh-config");
  assert.equal(fallback.target, "jacy");
});

test("both upload hosts use the same verified draft publisher and explicit resume", () => {
  const source = readFileSync(new URL("../jacy-dev.mjs", import.meta.url), "utf8");
  assert.match(source, /await publishRelease\(/);
  assert.match(source, /resume \? null : build\(setupOnly \? undefined : signalZip\)/);
  assert.match(source, /build: onZipReady => runPackStream/);
  assert.match(source, /JACY_ZIP_READY=\$zipHash/);
  assert.match(source, /stage: route.host === "local" \? localStage : remoteStage/);
  assert.doesNotMatch(source, /gh release create|gh release edit|--clobber/);
});
