#!/usr/bin/env node
// 18127 控制台 -> JACY 物理机快速 Rust 检查、单测、增量构建与直发 Release（路线 B）。
// 用法：
//   node scripts/jacy-dev.mjs sync
//   node scripts/jacy-dev.mjs check [cargo check 参数...]
//   node scripts/jacy-dev.mjs test [--cargo-test] [cargo test / nextest 参数...]
//   node scripts/jacy-dev.mjs verify [--fresh-tests] [--build] [--pull] [--warm-release-tests] [--release-test=模块名::]
//   node scripts/jacy-dev.mjs warm-release-tests
//   node scripts/jacy-dev.mjs build [--pull] [--fast] [--skip-frontend]
//   node scripts/jacy-dev.mjs release <vX.Y.Z.N> [--fresh-tests] [--changed-tests] [--cargo-test] [--lzma|--fast-compress] [--setup-only] [--local-upload] [--jacy-upload] [--resume]
//   node scripts/jacy-dev.mjs probe-upload [--compare|--split-compare] [--local-upload|--jacy-upload]

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkAgentPaths } from "./check-agent-paths.mjs";
import { verifyOptions } from "./jacy-regression.mjs";
import { isFullJacyTest, releaseBuildArgs } from "./jacy-pipeline.mjs";
import { publishRelease, releaseJournal, runOnHost } from "./jacy-release-upload.mjs";
import { benchmarkPairs } from "./jacy-upload-pairs.mjs";
import { cacheAssets } from "./jacy-asset-cache.mjs";
import { runPackStream } from "./jacy-pack-stream.mjs";
import { withUploadNodes, startProbes, routeLabel, withProbeDraft, routes } from "./jacy-upload.mjs";
import { windowsReleaseVersion } from "./release-meta.mjs";

const REPO_SLUG = "jacywallny/CodexPlusPlus";
const DEFAULT_JACY_HOST = process.env.JACY_SSH_HOST || "jacy";
const DEFAULT_JACY_USER = process.env.JACY_SSH_USER || "jacywalln";
const DEFAULT_JACY_HOSTKEY_ALIAS = process.env.JACY_SSH_HOSTKEY_ALIAS || "10.6.22.1";
const JACY_ROOT = "E:\\codexpp-preflight";
const JACY_REPO = `${JACY_ROOT}\\repo`;
const JACY_TARGET = `${JACY_ROOT}\\target`;
const JACY_RUNNER_ROOT = "E:\\codexpp-runner";
const JACY_NSIS = "D:\\DevTools\\NSIS\\makensis.exe";

export function buildSshTransport({
  lanIp = "",
  keyPath = "",
  host = DEFAULT_JACY_HOST,
  user = DEFAULT_JACY_USER,
  hostKeyAlias = DEFAULT_JACY_HOSTKEY_ALIAS,
  isLan = false,
} = {}) {
  if (lanIp && keyPath) {
    return {
      mode: "lan-direct",
      isLan: Boolean(isLan),
      target: `${user}@${lanIp}`,
      commonArgs: [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        "-o",
        `HostKeyAlias=${hostKeyAlias}`,
        "-o",
        "IdentitiesOnly=yes",
        "-i",
        keyPath,
      ],
    };
  }
  return {
    mode: "ssh-config",
    isLan: false,
    target: host,
    commonArgs: ["-o", "ConnectTimeout=15"],
  };
}

export function parseLanCandidateIps(text) {
  const seen = new Set();
  const ips = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const ip = raw.trim();
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) && !seen.has(ip)) {
      seen.add(ip);
      ips.push(ip);
    }
  }
  return ips;
}

let activeTransport = buildSshTransport();

function probeTcpPort(host, port, timeoutMs = 350) {
  return new Promise((resolveProbe) => {
    const t0 = Date.now();
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe({ ok, ms: Date.now() - t0 });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export async function initJacyTransport() {
  if (process.env.JACY_SSH_HOST || process.env.JACY_DISABLE_LAN_DIRECT === "1") {
    return activeTransport;
  }
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  const lanFile = join(localAppData, "NatPierceWatchdog", "jacy-lan-addresses.txt");
  const keyPath = process.env.JACY_SSH_KEY || join(homedir(), ".ssh", "id_ed25519_jacywalln_tailscale");
  const lanCandidates = existsSync(lanFile)
    ? parseLanCandidateIps(readFileSync(lanFile, "utf8"))
    : [];
  const candidates = lanCandidates.map((ip) => ({ ip, isLan: ip !== DEFAULT_JACY_HOSTKEY_ALIAS }));
  if (
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(DEFAULT_JACY_HOSTKEY_ALIAS) &&
    !lanCandidates.includes(DEFAULT_JACY_HOSTKEY_ALIAS)
  ) {
    candidates.push({ ip: DEFAULT_JACY_HOSTKEY_ALIAS, isLan: false });
  }
  if (!existsSync(keyPath) || candidates.length === 0) {
    return activeTransport;
  }
  for (const { ip, isLan } of candidates) {
    const probe = await probeTcpPort(ip, 22, 500);
    if (probe.ok) {
      activeTransport = buildSshTransport({ lanIp: ip, keyPath, isLan });
      console.error(
        `[jacy-dev] 启用${isLan ? "局域网" : "隧道"}直连通道: ${activeTransport.target}:22 (${probe.ms}ms)`
      );
      return activeTransport;
    }
  }
  return activeTransport;
}

const FRONTEND_INPUT_PATHS = [
  "apps/codex-plus-manager/src",
  "apps/codex-plus-manager/public",
  "apps/codex-plus-manager/web-preview",
  "apps/codex-plus-manager/src-tauri/tauri.conf.json",
  "apps/codex-plus-manager/index.html",
  "apps/codex-plus-manager/package.json",
  "apps/codex-plus-manager/package-lock.json",
  "apps/codex-plus-manager/tsconfig.json",
  "apps/codex-plus-manager/components.json",
  "apps/codex-plus-manager/vite.config.ts",
  "assets/inject",
];

function runLocal(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", stdio: opts.stdio ?? "pipe", ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0 && !opts.allowFail) {
    const detail = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`${cmd} ${args.join(" ")} 失败 (exit ${res.status})${detail ? `\n${detail}` : ""}`);
  }
  return res;
}

function encodePwsh(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

function sshArgs(remoteCommand) {
  return [...activeTransport.commonArgs, activeTransport.target, remoteCommand];
}

function runScp(extraArgs, sources, destination) {
  const srcList = Array.isArray(sources) ? sources : [sources];
  return runLocal("scp", [...activeTransport.commonArgs, ...extraArgs, ...srcList, destination]);
}

function runJacyPwsh(script, { stream = true, allowFail = false } = {}) {
  const b64 = encodePwsh(script);
  let res;
  if (b64.length <= 5000) {
    res = spawnSync("ssh", sshArgs(`pwsh -NoProfile -EncodedCommand ${b64}`), {
      encoding: "utf8",
      stdio: stream ? "inherit" : "pipe",
    });
  } else {
    const tmpDir = join(tmpdir(), `jacy-pwsh-${Date.now()}-${process.pid}`);
    mkdirSync(tmpDir, { recursive: true });
    const localScript = join(tmpDir, "run.ps1");
    const remoteScriptWin = `${JACY_ROOT}\\run-${process.pid}.ps1`;
    const remoteScriptScp = `E:/codexpp-preflight/run-${process.pid}.ps1`;
    try {
      writeFileSync(localScript, `\uFEFF${script}\n`, "utf8");
      runScp(["-q"], localScript, `${activeTransport.target}:${remoteScriptScp}`);
      const runner = encodePwsh(
        `try { & '${remoteScriptWin}'; exit $LASTEXITCODE } finally { Remove-Item -LiteralPath '${remoteScriptWin}' -Force -ErrorAction SilentlyContinue }`
      );
      res = spawnSync("ssh", sshArgs(`pwsh -NoProfile -EncodedCommand ${runner}`), {
        encoding: "utf8",
        stdio: stream ? "inherit" : "pipe",
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  if (res.error) throw res.error;
  if (res.status !== 0 && !allowFail) {
    const detail = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`JACY 远程命令失败 (exit ${res.status})${detail ? `\n${detail}` : ""}`);
  }
  return res;
}

function jacyEnvPrelude() {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$runnerRoot = '${JACY_RUNNER_ROOT}'`,
    `$preflightRoot = '${JACY_ROOT}'`,
    `$repoDir = '${JACY_REPO}'`,
    "if (!(Test-Path -LiteralPath \"$runnerRoot\\cargo\\bin\\cargo.exe\")) { throw 'Missing JACY Cargo installation' }",
    "$env:PATH = \"$runnerRoot\\cargo\\bin;\" + $env:PATH",
    "$env:CARGO_HOME = \"$runnerRoot\\cargo\"",
    "$env:RUSTUP_HOME = \"$runnerRoot\\rustup\"",
    `$env:CARGO_TARGET_DIR = '${JACY_TARGET}'`,
    "$env:npm_config_cache = \"$runnerRoot\\npm-cache\"",
  ].join("\n");
}

function psQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

export function buildBundleArgs(bundlePath, { head, remoteHead, isRemoteAncestor }) {
  if (remoteHead && remoteHead !== head && isRemoteAncestor) {
    return ["bundle", "create", bundlePath, `${remoteHead}..HEAD`];
  }
  return ["bundle", "create", bundlePath, "HEAD"];
}

export function shouldUseNextest(cargoArgs, { forceCargoTest = false } = {}) {
  if (forceCargoTest) return false;
  if (cargoArgs.includes("--doc")) return false;
  if (cargoArgs.includes("--")) return false;
  return true;
}

export function selectBuildProfile() {
  // --fast 继续兼容。两条入口使用同一个优化档和 target/release 增量目录。
  return { cargoFlags: ["--release"], targetSubdir: "release", label: "release" };
}

// 在 Tauri 读取前先写完前端资源。测试记录不能代替本次版本的 dist。
export function frontendBlock(fingerprint, skip = false) {
  return [
    "$skipFe = " + (skip ? "$true" : "$false"),
    "$feFp = " + psQuote(fingerprint),
    "$fpFile = Join-Path $preflightRoot 'frontend-dist.sha256'",
    "$distIndex = Join-Path $repoDir 'apps\\codex-plus-manager\\dist\\index.html'",
    "if (-not $skipFe -and $feFp -and (Test-Path -LiteralPath $distIndex) -and (Test-Path -LiteralPath $fpFile)) {",
    "  $skipFe = (Get-Content -LiteralPath $fpFile -Raw).Trim() -eq $feFp",
    "}",
    "if (-not $skipFe) {",
    "  Push-Location apps/codex-plus-manager",
    "  try {",
    "    if (!(Test-Path -LiteralPath node_modules)) { node ../../scripts/windows-npm-ci.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }",
    // 构建中断不能留下指向上一次完整 dist 的成功标记。
    "    Set-Content -LiteralPath $fpFile -Value 'building' -Encoding utf8NoBOM",
    "    npm run vite:build",
    "    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "    if (!(Test-Path -LiteralPath $distIndex)) { throw 'Missing frontend dist' }",
    "  } finally { Pop-Location }",
    "  Set-Content -LiteralPath $fpFile -Value $feFp -Encoding utf8NoBOM",
    "} else { Write-Host '[jacy-dev] 跳过 vite:build，使用现有 dist' }",
  ].join("\n");
}

export function pipelineBlock({ mode, head, fingerprint, flags = [], packages = [], runId = randomUUID() }) {
  const args = [mode, head, "--run-id=" + runId, ...flags, ...(packages ?? []).map(pkg => "--package=" + pkg)];
  const verify = mode === "verify" ? verifyOptions(flags) : {};
  return [
    "if ((git rev-parse HEAD) -ne " + psQuote(head) + " -or $LASTEXITCODE -ne 0) { throw 'Unexpected JACY HEAD' }",
    "node scripts/prepare-sherpa-cache.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "$swFe = [System.Diagnostics.Stopwatch]::StartNew()",
    mode === "rust" || mode === "warm" ? "" : frontendBlock(fingerprint),
    "$swFe.Stop()",
    "$swPipeline = [System.Diagnostics.Stopwatch]::StartNew()",
    "node scripts/jacy-pipeline.mjs " + args.map(psQuote).join(" "),
    "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "$swPipeline.Stop()",
    ...(verify.build ? [
      "$verified = Get-Content -Raw -LiteralPath (Join-Path $env:CARGO_TARGET_DIR 'jacy-verify-result.json') | ConvertFrom-Json",
      "if ($verified.head -ne " + psQuote(head) + " -or $verified.runId -ne " + psQuote(runId) +
        " -or !$verified.frontend -or !$verified.rust -or !$verified.build" +
        (verify.warm ? " -or !$verified.releaseTests" : "") + ") { throw 'Missing verify result' }",
      "$exePath = Join-Path $env:CARGO_TARGET_DIR 'release\\codex-plus-plus.exe'",
      "$expected = (Get-Content -Raw -LiteralPath 'apps/codex-plus-manager/package.json' | ConvertFrom-Json).version",
      "if (!$expected -or (Get-Item -LiteralPath $exePath).VersionInfo.ProductVersion -ne $expected) { throw 'Incorrect EXE version' }",
    ] : []),
    ...(mode === "release" ? [
      "$validation = Get-Content -Raw -LiteralPath (Join-Path $env:CARGO_TARGET_DIR 'jacy-release-result.json') | ConvertFrom-Json",
      "if ($validation.head -ne " + psQuote(head) + " -or $validation.runId -ne " + psQuote(runId) + " -or !$validation.frontend -or !$validation.rust -or !$validation.build) { throw 'Missing release validation' }",
    ] : []),
  ].join("\n");
}

function hasPendingInputs() {
  // 本机规则可能只存在于控制台。本轮验证只承认同步后的干净提交。
  const changes = runLocal("git", ["diff", "--name-only", "--no-renames", "-z", "HEAD"]).stdout.split("\0");
  const untracked = runLocal("git", ["ls-files", "--others", "--exclude-standard", "--", "apps", "assets", "crates", "scripts", ".config", ".cargo"]).stdout;
  return Boolean(untracked.trim()) || changes.some(path => path && !["AGENTS.md", ".agents/rules/windows-release.md"].includes(path));
}

function cmdVerify(mode, flags) {
  if (mode === "verify") verifyOptions(flags);
  if (hasPendingInputs()) throw new Error("请先提交待验收的源码，verify 只验证已提交版本");
  const { head } = syncToJacy({ includeDirty: false });
  const fingerprint = mode === "verify" ? computeFrontendFingerprint({ includeDirty: false }) : "";
  runJacyPwsh([jacyEnvPrelude(), "Set-Location -LiteralPath $repoDir",
    pipelineBlock({ mode, head, fingerprint, flags })].join("\n"));
  if (mode === "verify" && flags.includes("--pull")) pullExe(selectBuildProfile());
}

export function computeSyncFingerprint(head, dirtyPatch) {
  return createHash("sha256").update(String(head || "")).update("\0").update(String(dirtyPatch || "")).digest("hex");
}

function parseSyncProbe(output) {
  const lines = String(output || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const hasHead = lines.includes("HAS_HEAD");
  const isAtHead = lines.includes("AT_HEAD");
  const headLine = lines.find((line) => line.startsWith("REMOTE_HEAD="));
  const remoteHead = headLine ? headLine.slice("REMOTE_HEAD=".length).trim() : "";
  const fpLine = lines.find((line) => line.startsWith("SYNC_FP="));
  const remoteSyncFp = fpLine ? fpLine.slice("SYNC_FP=".length).trim() : "";
  return {
    hasHead,
    isAtHead,
    remoteHead: /^[0-9a-f]{40}$/i.test(remoteHead) ? remoteHead : "",
    remoteSyncFp,
  };
}

export function computeFrontendFingerprint({ includeDirty = true } = {}) {
  const tree = runLocal("git", ["ls-tree", "-r", "HEAD", "--", ...FRONTEND_INPUT_PATHS]).stdout;
  const diff = includeDirty
    ? runLocal("git", ["diff", "--binary", "HEAD", "--", ...FRONTEND_INPUT_PATHS], { maxBuffer: 32 * 1024 * 1024 }).stdout
    : "";
  return createHash("sha256").update(tree).update("\0").update(diff).digest("hex");
}

function syncToJacy({ includeDirty = true } = {}) {
  const head = runLocal("git", ["rev-parse", "HEAD"]).stdout.trim();
  const dirtyPatch = includeDirty ? runLocal("git", ["diff", "HEAD", "--binary"], { maxBuffer: 32 * 1024 * 1024 }).stdout : "";
  const syncFp = computeSyncFingerprint(head, dirtyPatch);
  const tmpDir = join(tmpdir(), `jacy-sync-${process.pid}`);
  mkdirSync(tmpDir, { recursive: true });
  const bundlePath = join(tmpDir, "head.bundle");
  const patchPath = join(tmpDir, "dirty.patch");

  try {
    // 单次探测同时检查 HEAD、同步指纹、确保目录存在，减少多次 SSH 往返
    const probeOut = runJacyPwsh(
      `$ErrorActionPreference = 'SilentlyContinue'\n` +
      `New-Item -ItemType Directory -Force -Path '${JACY_ROOT}' | Out-Null\n` +
      `$fpFile = '${JACY_ROOT}\\sync-state.sha256'\n` +
      `if (Test-Path -LiteralPath $fpFile) { Write-Output ('SYNC_FP=' + (Get-Content -LiteralPath $fpFile -Raw).Trim()) }\n` +
      `if (Test-Path -LiteralPath '${JACY_REPO}\\.git') {\n` +
      `  $cur = git -C '${JACY_REPO}' rev-parse HEAD 2>$null\n` +
      `  if ($LASTEXITCODE -eq 0 -and $cur) {\n` +
      `    $curTrim = $cur.Trim()\n` +
      `    Write-Output ('REMOTE_HEAD=' + $curTrim)\n` +
      `    if ($curTrim -eq '${head}') { Write-Output 'AT_HEAD' }\n` +
      `  }\n` +
      `  git -C '${JACY_REPO}' cat-file -e '${head}^{commit}' 2>$null\n` +
      `  if ($LASTEXITCODE -eq 0) { Write-Output 'HAS_HEAD'; exit 0 }\n` +
      `}\nWrite-Output 'NEED_SYNC'`,
      { stream: false }
    ).stdout;

    const { hasHead, isAtHead, remoteHead, remoteSyncFp } = parseSyncProbe(probeOut);

    if (isAtHead && remoteSyncFp === syncFp) {
      console.error(`[jacy-dev] JACY 工作区与本地完全一致 (${head.slice(0, 9)})，跳过同步与 reset 以保留增量缓存`);
      return { head };
    }

    const writeFpCmd = dirtyPatch.length === 0
      ? `\nSet-Content -LiteralPath '${JACY_ROOT}\\sync-state.sha256' -Value ${psQuote(syncFp)} -Encoding utf8NoBOM`
      : "";

    if (!hasHead) {
      const isRemoteAncestor = Boolean(
        remoteHead &&
        runLocal("git", ["merge-base", "--is-ancestor", remoteHead, head], { allowFail: true }).status === 0
      );
      const bundleArgs = buildBundleArgs(bundlePath, { head, remoteHead, isRemoteAncestor });
      const modeLabel = isRemoteAncestor ? `增量 (${remoteHead.slice(0, 9)}..${head.slice(0, 9)})` : `全量 (${head.slice(0, 9)})`;
      console.error(`[jacy-dev] 同步提交到 JACY [${modeLabel}]...`);
      runLocal("git", bundleArgs);
      runScp(["-q"], bundlePath, `${activeTransport.target}:E:/codexpp-preflight/head.bundle`);
      runJacyPwsh(
        `$ErrorActionPreference = 'Stop'\n` +
        `if (!(Test-Path -LiteralPath '${JACY_REPO}\\.git')) {\n` +
        `  git clone '${JACY_ROOT}\\head.bundle' '${JACY_REPO}'\n` +
        `} else {\n` +
        `  git -C '${JACY_REPO}' config gc.auto 0\n` +
        `  git -C '${JACY_REPO}' config maintenance.auto false\n` +
        `  git -C '${JACY_REPO}' fetch --no-auto-maintenance '${JACY_ROOT}\\head.bundle' HEAD\n` +
        `}\n` +
        `git -C '${JACY_REPO}' checkout --force ${head}\n` +
        `Remove-Item -LiteralPath '${JACY_ROOT}\\head.bundle' -Force -ErrorAction SilentlyContinue` +
        writeFpCmd,
        { stream: true }
      );
    } else if (dirtyPatch.length === 0) {
      runJacyPwsh(
        `$ErrorActionPreference = 'Stop'\n` +
        `git -C '${JACY_REPO}' reset --hard ${head} | Out-Null\n` +
        `git -C '${JACY_REPO}' checkout --force ${head} | Out-Null` +
        writeFpCmd,
        { stream: false }
      );
    }

    if (dirtyPatch.length > 0) {
      console.error(`[jacy-dev] 应用本地未提交改动 (${dirtyPatch.length} bytes)...`);
      writeFileSync(patchPath, dirtyPatch, "utf8");
      runScp(["-q"], patchPath, `${activeTransport.target}:E:/codexpp-preflight/dirty.patch`);
      runJacyPwsh(
        `$ErrorActionPreference = 'Stop'\n` +
        `$savedMeta = @{}\n` +
        `foreach ($line in (git -C '${JACY_REPO}' status --porcelain --untracked-files=no)) {\n` +
        `  if ($line.Length -gt 3) {\n` +
        `    $rel = $line.Substring(3).Trim()\n` +
        `    $full = Join-Path '${JACY_REPO}' $rel\n` +
        `    if (Test-Path -LiteralPath $full -PathType Leaf) {\n` +
        `      $item = Get-Item -LiteralPath $full\n` +
        `      $savedMeta[$full] = @{ Hash = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash; Mtime = $item.LastWriteTimeUtc }\n` +
        `    }\n` +
        `  }\n` +
        `}\n` +
        (hasHead
          ? `git -C '${JACY_REPO}' reset --hard ${head} | Out-Null\ngit -C '${JACY_REPO}' checkout --force ${head} | Out-Null\n`
          : "") +
        `git -C '${JACY_REPO}' apply --whitespace=nowarn '${JACY_ROOT}\\dirty.patch'\nif ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
        `foreach ($kv in $savedMeta.GetEnumerator()) {\n` +
        `  if (Test-Path -LiteralPath $kv.Key -PathType Leaf) {\n` +
        `    $newHash = (Get-FileHash -LiteralPath $kv.Key -Algorithm SHA256).Hash\n` +
        `    if ($newHash -eq $kv.Value.Hash) { (Get-Item -LiteralPath $kv.Key).LastWriteTimeUtc = $kv.Value.Mtime }\n` +
        `  }\n` +
        `}\n` +
        `Remove-Item -LiteralPath '${JACY_ROOT}\\dirty.patch' -Force -ErrorAction SilentlyContinue\n` +
        `Set-Content -LiteralPath '${JACY_ROOT}\\sync-state.sha256' -Value ${psQuote(syncFp)} -Encoding utf8NoBOM`,
        { stream: true }
      );
    }
    return { head };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function cmdCheck(cargoArgs) {
  syncToJacy({ includeDirty: true });
  const args = cargoArgs.length ? cargoArgs : ["--workspace", "--tests"];
  const argArray = args.map(psQuote).join(", ");
  console.error(`[jacy-dev] 在 JACY 运行: cargo check --locked ${args.join(" ")}`);
  runJacyPwsh(
    `${jacyEnvPrelude()}\n` +
    `Set-Location -LiteralPath $repoDir\n` +
    `$cargoArgs = @('check', '--locked', ${argArray})\n` +
    `& cargo @cargoArgs\n` +
    `exit $LASTEXITCODE`
  );
}

function cmdTest(rawArgs) {
  if (isFullJacyTest(rawArgs) && !hasPendingInputs()) {
    return cmdVerify("rust", rawArgs.includes("--status-level") ? ["--quiet-tests"] : []);
  }
  const forceCargoTest = rawArgs.includes("--cargo-test");
  const cargoArgs = rawArgs.filter((a) => a !== "--cargo-test");
  syncToJacy({ includeDirty: true });
  const args = cargoArgs.length ? cargoArgs : ["-p", "codex-plus-core", "--lib"];
  const preferNextest = shouldUseNextest(args, { forceCargoTest });
  const argArray = args.map(psQuote).join(", ");
  console.error(
    `[jacy-dev] 在 JACY 运行 (${preferNextest ? "优先 cargo-nextest" : "cargo test"}): ${args.join(" ")}`
  );
  runJacyPwsh(
    `${jacyEnvPrelude()}\n` +
    `Set-Location -LiteralPath $repoDir\n` +
    `$preferNextest = ${preferNextest ? "$true" : "$false"}\n` +
    `$hasNextest = [bool](Get-Command cargo-nextest -ErrorAction SilentlyContinue)\n` +
    `if ($preferNextest -and $hasNextest) {\n` +
    `  $nextestArgs = @('nextest', 'run', '--locked', ${argArray})\n` +
    `  & cargo @nextestArgs\n` +
    `} else {\n` +
    `  $cargoArgs = @('test', '--locked', ${argArray})\n` +
    `  & cargo @cargoArgs\n` +
    `}\n` +
    `exit $LASTEXITCODE`
  );
}

function cmdBuild(flags) {
  const pull = flags.includes("--pull");
  const skipFrontend = flags.includes("--skip-frontend");
  const profile = selectBuildProfile();
  // 仅本机规则不同不必切换已验证工作区的同步状态。
  const includeDirty = hasPendingInputs();
  syncToJacy({ includeDirty });
  const frontendFp = skipFrontend ? "" : computeFrontendFingerprint({ includeDirty });
  const cargoBuildArgs = releaseBuildArgs
    .map(psQuote)
    .join(", ");

  console.error(`[jacy-dev] 在 JACY 增量构建 [${profile.label}] EXE...`);
  runJacyPwsh(
    `${jacyEnvPrelude()}\n` +
    `Set-Location -LiteralPath $repoDir\n` +
    `node scripts/prepare-sherpa-cache.mjs\n` +
    `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    frontendBlock(frontendFp, skipFrontend) + "\n" +
    `$buildArgs = @(${cargoBuildArgs})\n` +
    `& cargo @buildArgs\n` +
    `exit $LASTEXITCODE`
  );
  if (pull) pullExe(profile);
}

function pullExe(profile) {
  const outDir = resolve("dist/jacy-dev");
  mkdirSync(outDir, { recursive: true });
  const outExe = join(outDir, "codex-plus-plus.exe");
  console.error(`[jacy-dev] 拉回 ${profile.label} EXE 到 ${outExe}...`);
  runScp([], `${activeTransport.target}:E:/codexpp-preflight/target/${profile.targetSubdir}/codex-plus-plus.exe`, outExe);
  console.log(outExe);
}


export function buildNsisArgs({ version, viVersion, fastCompress = true, outFile = "", appExe = "" }) {
  const args = ["/INPUTCHARSET", "UTF8", `/DVERSION=${version}`, `/DVI_VERSION=${viVersion}`, "/DARCH=x64"];
  if (fastCompress) args.push("/DFAST_COMPRESS");
  if (outFile) args.push(`/DOUT_FILE=${outFile}`);
  if (appExe) args.push(`/DAPP_EXE=${appExe}`);
  args.push("CodexPlusPlus.nsi");
  return args;
}

export function isVersionOnlyCargoDiff(diffText) {
  const lines = String(diffText || "").split(/\r?\n/);
  let sawChange = false;
  for (const line of lines) {
    if (
      !line
      || line.startsWith("diff --git ")
      || line.startsWith("index ")
      || line.startsWith("--- ")
      || line.startsWith("+++ ")
      || line.startsWith("@@ ")
      || line.startsWith(" ")
      || line.startsWith("\\ No newline")
    ) {
      continue;
    }
    if (line.startsWith("+") || line.startsWith("-")) {
      sawChange = true;
      const body = line.slice(1).trim();
      if (!/^version\s*=\s*"[^"]+"$/.test(body)) {
        return false;
      }
    }
  }
  return sawChange;
}

export function detectChangedTestPackages(changedFiles, { versionOnlyCargoFiles = [] } = {}) {
  const ignoredCargo = new Set((versionOnlyCargoFiles || []).map((f) => String(f || "").replaceAll("\\", "/").trim()));
  const pkgs = new Set();
  for (const raw of changedFiles || []) {
    const file = String(raw || "").replaceAll("\\", "/").trim();
    if (!file) continue;
    if ((file === "Cargo.toml" || file === "Cargo.lock") && ignoredCargo.has(file)) {
      continue;
    }
    if (
      file.startsWith("crates/codex-plus-core/")
      || file.startsWith("assets/")
      || file === "Cargo.toml"
      || file === "Cargo.lock"
    ) {
      return null; // core / 编译期嵌入资源 / 依赖锁改动影响全工作区
    }
    if (file.startsWith("crates/codex-plus-data/")) {
      pkgs.add("codex-plus-data");
      pkgs.add("codex-plus-manager");
    } else if (file.startsWith("apps/codex-plus-launcher/")) {
      pkgs.add("codex-plus-launcher");
      pkgs.add("codex-plus-manager");
    } else if (file.startsWith("apps/codex-plus-manager/")) {
      pkgs.add("codex-plus-manager");
    }
  }
  return pkgs.size > 0 ? [...pkgs] : ["codex-plus-manager"];
}


export function packBlock({ winVersion, pkgVersion, remoteStage, target = JACY_TARGET, setupOnly = false, fastCompress = false }) {
  const viVersion = (() => {
    const m = winVersion.match(/^(\d+\.\d+\.\d+)(?:\.(\d+))?/);
    return m ? `${m[1]}.${m[2] ?? 0}` : "0.0.0.0";
  })();
  const setupName = `CodexPlusPlus-${winVersion}-windows-x64-setup.exe`;
  const zipName = `CodexPlusPlus-${winVersion}-windows-x64.zip`;
  const nsisArgArray = buildNsisArgs({
    version: winVersion,
    viVersion,
    fastCompress,
    outFile: `${remoteStage}\\${setupName}`,
    appExe: `${target}\\release\\codex-plus-plus.exe`,
  })
    .map(psQuote)
    .join(", ");

  const startInstaller =
    `$nsisDir = Join-Path $repoDir 'scripts\\installer\\windows'\n` +
    `$zipPath = Join-Path ${psQuote(remoteStage)} ${psQuote(zipName)}\n` +
    `$setupPath = Join-Path ${psQuote(remoteStage)} ${psQuote(setupName)}\n` +
    `$nsisArgs = @(${nsisArgArray})\n` +
    `Write-Host ${psQuote(setupOnly ? "[jacy-dev] 零拷贝直出执行 NSIS 打包 (--setup-only)..." : "[jacy-dev] 零拷贝直出并行执行 NSIS 打包与 ZIP 压缩...")}\n` +
    `$beforeHash = (Get-FileHash -LiteralPath $exePath -Algorithm SHA256).Hash.ToLowerInvariant()\n` +
    `$nsisProc = Start-Process -FilePath ${psQuote(JACY_NSIS)} -ArgumentList $nsisArgs -WorkingDirectory $nsisDir -NoNewWindow -PassThru -RedirectStandardOutput ($setupPath + '.nsis.log') -RedirectStandardError ($setupPath + '.nsis.err.log')\n`;
  const block =
    `$swPack = [System.Diagnostics.Stopwatch]::StartNew()\n` +
    `if (Test-Path -LiteralPath ${psQuote(remoteStage)}) { throw "Release directory exists. Check the journal and original files." }\n` +
    `New-Item -ItemType Directory -Force -Path ${psQuote(remoteStage)} | Out-Null\n` +
    `$releaseBinDir = Join-Path ${psQuote(target)} 'release'\n` +
    `$exePath = Join-Path $releaseBinDir 'codex-plus-plus.exe'\n` +
    `if (!(Test-Path -LiteralPath $exePath)) { throw "Missing release binary: $exePath" }\n` +
    `if ((Get-Item -LiteralPath $exePath).VersionInfo.ProductVersion -ne ${psQuote(pkgVersion)}) { throw "Incorrect EXE version" }\n` +
    startInstaller +
    `try {\n` +
    (setupOnly
      ? ""
      : `$hasTar = [bool](Get-Command tar.exe -ErrorAction SilentlyContinue)\n` +
        `if ($hasTar) {\n` +
        `  & tar.exe -a -cf $zipPath -C $releaseBinDir 'codex-plus-plus.exe'\n` +
        `  if ($LASTEXITCODE -ne 0) { throw "tar.exe zip failed ($LASTEXITCODE)" }\n` +
        `} else {\n` +
        `  Compress-Archive -Path $exePath -DestinationPath $zipPath -CompressionLevel Fastest -Force\n` +
        `}\n`) +
    (setupOnly ? `$zipHash = $null\n` :
      `$zipHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()\n`) +
    `if ($validation) { @{exe=$beforeHash;zip=$zipHash;validation=$validation} | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath (Join-Path ${psQuote(remoteStage)} 'pack-input.json') -Encoding utf8NoBOM }\n` +
    (setupOnly ? "" : `[Console]::Out.WriteLine("JACY_ZIP_READY=$zipHash")\n[Console]::Out.Flush()\n`) +
    `} finally { if (-not $nsisProc.HasExited) { $nsisProc.WaitForExit() } }\n` +
    `if ($nsisProc.ExitCode -ne 0) { throw "makensis failed ($($nsisProc.ExitCode))" }\n` +
    `if (!(Test-Path -LiteralPath $setupPath)) { throw "Missing NSIS installer: $setupPath" }\n` +
    `$exeHash = (Get-FileHash -LiteralPath $exePath -Algorithm SHA256).Hash.ToLowerInvariant()\n` +
    `if ($beforeHash -ne $exeHash) { throw "EXE changed during packaging" }\n`;
  return { setupName, zipName, block, startInstaller };
}

// Reuse completed binaries. An interruption between ZIP and NSIS is the only
// case where a missing installer can be rebuilt, using the original verified EXE.
export function recoverPackBlock({ remoteStage, runId, head, setupOnly, setupName, zipName, startInstaller, manifest }) {
  if (!/^[0-9a-f-]{36}$/.test(runId) || !/^[a-f0-9]{40}$/.test(head)) throw new Error("恢复记录格式错误");
  return [
    jacyEnvPrelude(),
    "$stage = " + psQuote(remoteStage),
    "$infoFile = Join-Path $stage 'build-info.json'",
    "if (Test-Path -LiteralPath $infoFile) {",
    "  $old = Get-Content -LiteralPath $infoFile -Raw | ConvertFrom-Json",
    "  if ($old.validation.runId -ne " + psQuote(runId) + " -or $old.commit -ne " + psQuote(head) + ") { throw 'Build session changed' }",
    "  [Console]::Out.WriteLine('JACY_RELEASE_PACKAGED=' + $old.exeSha256)",
    "  return",
    "}",
    "$session = Get-Content -LiteralPath (Join-Path $stage 'pack-input.json') -Raw | ConvertFrom-Json",
    "$validation = $session.validation",
    "if ($validation.runId -ne " + psQuote(runId) + " -or $validation.head -ne " + psQuote(head) +
      " -or !$validation.frontend -or !$validation.rust -or !$validation.build) { throw 'Invalid validation' }",
    "if ((git -C $repoDir rev-parse HEAD) -ne $validation.head -or $LASTEXITCODE -ne 0) { throw 'JACY source moved' }",
    "git -C $repoDir diff --quiet HEAD -- scripts/installer/windows apps/codex-plus-manager/src-tauri/icons",
    "if ($LASTEXITCODE -ne 0) { throw 'Installer inputs changed' }",
    "$exePath = Join-Path $env:CARGO_TARGET_DIR 'release\\codex-plus-plus.exe'",
    "if ((Get-FileHash -LiteralPath $exePath).Hash -ne $session.exe) { throw 'EXE changed' }",
    ...(setupOnly ? [] : [
      "$zip = Join-Path $stage " + psQuote(zipName),
      "if ((Get-FileHash -LiteralPath $zip).Hash -ne $session.zip) { throw 'ZIP changed' }",
    ]),
    "if (Get-Process -Name makensis -ErrorAction SilentlyContinue) { throw 'Packaging still active' }",
    "$oldSetup = Join-Path $stage " + psQuote(setupName),
    "if (Test-Path -LiteralPath $oldSetup) {",
    "  Move-Item -LiteralPath $oldSetup -Destination ($oldSetup + '.incomplete-' + [guid]::NewGuid().ToString('N')) -ErrorAction Stop",
    "}",
    startInstaller,
    "$nsisProc.WaitForExit()",
    "if ($nsisProc.ExitCode -ne 0 -or !(Test-Path -LiteralPath $setupPath)) { throw 'NSIS failed' }",
    "$exeHash = (Get-FileHash -LiteralPath $exePath).Hash.ToLowerInvariant()",
    "if ($exeHash -ne $session.exe) { throw 'EXE changed' }",
    manifest,
    "[Console]::Out.WriteLine('JACY_RELEASE_PACKAGED=' + $exeHash)",
  ].join("\n");
}

async function cmdRelease(tag, flags) {
  if (!tag || !/^v\d+\.\d+\.\d+(?:\.[1-9]\d*)?$/.test(tag)) {
    throw new Error("请提供正式版本标签，例如: node scripts/jacy-dev.mjs release v2.9.19.10");
  }
  if (flags.includes("--skip-tests") || flags.includes("--skip-frontend-tests")) {
    console.error("[jacy-dev] 已改为自动核验通过记录，未命中时将执行测试。");
  }
  if (hasPendingInputs()) throw new Error("发布前请先提交源码、脚本和版本改动");
  const changedTests = flags.includes("--changed-tests") && !flags.includes("--fresh-tests");
  const setupOnly = flags.includes("--setup-only");
  if (flags.includes("--lzma") && flags.includes("--fast-compress")) throw new Error("压缩模式冲突");
  const fastCompress = flags.includes("--fast-compress") || (setupOnly && !flags.includes("--lzma"));
  const forceLocalUpload = flags.includes("--local-upload");
  const forceDirectUpload = flags.includes("--jacy-upload");
  if (forceLocalUpload && forceDirectUpload) throw new Error("不能同时指定两个上传主机");
  checkAgentPaths();
  runLocal("node", ["scripts/release-meta.mjs", "check", tag], { stdio: "inherit" });
  const notes = runLocal("node", ["scripts/release-meta.mjs", "notes", tag]).stdout;
  if (!notes.trim()) throw new Error("版本说明为空，停止发布");

  // 确认 HEAD 已推送到 fork/main，且标签尚不存在
  const head = runLocal("git", ["rev-parse", "HEAD"]).stdout.trim();
  const mainSha = JSON.parse(runLocal("gh", ["api", `repos/${REPO_SLUG}/git/ref/heads/main`]).stdout).object.sha;
  if (head !== mainSha) {
    throw new Error(`本地 HEAD (${head.slice(0, 9)}) 与远端 ${REPO_SLUG}/main (${mainSha.slice(0, 9)}) 不一致，请先推送 main。`);
  }
  const existingRefs = JSON.parse(runLocal("gh", ["api", `repos/${REPO_SLUG}/git/matching-refs/tags/${tag}`]).stdout);
  if (existingRefs.some((r) => r.ref === `refs/tags/${tag}`)) {
    throw new Error(`标签 ${tag} 已存在，禁止覆盖发布。`);
  }

  const pkgVersion = JSON.parse(readFileSync(resolve("apps/codex-plus-manager/package.json"), "utf8")).version;
  const winVersion = windowsReleaseVersion(pkgVersion);
  if (`v${winVersion}` !== tag) {
    throw new Error(`标签 ${tag} 与 package.json 版本 ${pkgVersion} (v${winVersion}) 不一致。`);
  }

  const resume = flags.includes("--resume");
  const journal = releaseJournal(tag);
  const prior = journal.load();
  const localStage = resolve("dist/jacy-release", tag);
  const sessionFile = join(localStage, "pack-session.json");
  const priorSession = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, "utf8")) : null;
  if (resume && (!priorSession || priorSession.head !== head || priorSession.tag !== tag ||
      priorSession.setupOnly !== setupOnly || priorSession.fastCompress !== fastCompress ||
      prior && (prior.head !== head || prior.tag !== tag || prior.setupOnly !== setupOnly))) {
    throw new Error("无法恢复，缺少相同版本、提交和打包模式的记录");
  }
  if (!resume && prior) throw new Error("该版本已有上传记录，请用原发布参数加 --resume 核对后继续");
  const runId = resume ? priorSession.runId : randomUUID();
  if (resume && (flags.includes("--fresh-tests") || flags.includes("--changed-tests"))) {
    throw new Error("--resume 仅使用原构建，不能与重新测试选项一起使用");
  }
  let testPackages = null;
  if (changedTests) {
    const prevTagRes = runLocal("git", ["describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD~1"], { allowFail: true });
    if (prevTagRes.status === 0 && prevTagRes.stdout.trim()) {
      const prevTag = prevTagRes.stdout.trim();
      const diffFiles = runLocal("git", ["diff", "--name-only", `${prevTag}..HEAD`])
        .stdout.split(/\r?\n/)
        .filter(Boolean);
      const versionOnlyCargoFiles = ["Cargo.toml", "Cargo.lock"].filter((cargoFile) => {
        if (!diffFiles.includes(cargoFile)) return false;
        const diffText = runLocal("git", ["diff", "-U0", `${prevTag}..HEAD`, "--", cargoFile], { allowFail: true }).stdout;
        return isVersionOnlyCargoDiff(diffText);
      });
      testPackages = detectChangedTestPackages(diffFiles, { versionOnlyCargoFiles });
      console.error(
        `[jacy-dev] --changed-tests (对比 ${prevTag}): ${testPackages ? testPackages.join(", ") : "涉及 core，执行全量"}`
      );
    }
  }

  const { head: syncedHead } = resume ? { head } : syncToJacy({ includeDirty: false });
  if (syncedHead !== head) throw new Error("同步期间 HEAD 已变化，停止发布");
  const frontendFp = computeFrontendFingerprint({ includeDirty: false });
  const remoteStage = `${JACY_ROOT}\\release\\${tag}`;
  const validationBlock = pipelineBlock({
    mode: "release", head, runId, fingerprint: frontendFp, packages: testPackages,
    flags: flags.filter(flag => ["--fresh-tests", "--cargo-test"].includes(flag)),
  });
  const { block, setupName, zipName, startInstaller } = packBlock({ winVersion, pkgVersion, remoteStage, setupOnly, fastCompress });
  const body = [
    setupOnly ? "此版本为本 fork 的 Windows x64 发布（JACY 物理机直出），提供 Windows 安装包。"
      : "此版本为本 fork 的 Windows x64 发布（JACY 物理机直出），提供 Windows 安装包与便携包。",
    "",
    "### 本次更新说明",
    notes.trim(),
    "",
  ].join("\n");


  console.error(resume ? `[jacy-dev] 复用 ${tag} 原构建，重新测速并核对草稿` : `[jacy-dev] 在 JACY 构建并打包 ${tag}，同时测速 GitHub 上传线路`);
  const manifest =
    `$info = [ordered]@{\n` +
    `  version = ${psQuote(pkgVersion)}\n` +
    `  commit = ${psQuote(head)}\n` +
    `  ref = 'refs/heads/main'\n` +
    `  repository = ${psQuote(REPO_SLUG)}\n` +
    `  runnerOS = 'Windows'\n` +
    `  runnerName = 'jacy-direct'\n` +
    `  rustVersion = (rustc --version)\n` +
    "  buildMode = 'jacy-direct'\n" +
    "  validation = $validation\n" +
    `  releaseTag = ${psQuote(tag)}\n` +
    `  exeSha256 = $exeHash\n` +
    `}\n` +
    `$info | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path ${psQuote(remoteStage)} 'build-info.json') -Encoding utf8NoBOM\n`;
  const buildScript =
    `${jacyEnvPrelude()}\n` +
    `Set-Location -LiteralPath $repoDir\n` +
    `$swTotal = [System.Diagnostics.Stopwatch]::StartNew()\n` +
    validationBlock + "\n" +
    block +
    manifest +
    `$swPack.Stop()\n` +
    `$swTotal.Stop()\n` +
    `Write-Output ("JACY_TIMING frontend=" + [Math]::Round($swFe.Elapsed.TotalSeconds,1) + "s, parallel=" + [Math]::Round($swPipeline.Elapsed.TotalSeconds,1) + "s, cargo-release=" + ($validation.build.ms / 1000) + "s, pack=" + [Math]::Round($swPack.Elapsed.TotalSeconds,1) + "s, total=" + [Math]::Round($swTotal.Elapsed.TotalSeconds,1) + "s")\n` +
    `[Console]::Out.WriteLine("JACY_RELEASE_PACKAGED=$exeHash")`;

  const probeOptions = { transport: activeTransport, localOnly: forceLocalUpload, jacyOnly: forceDirectUpload,
    setupOnly, paired: true };
  const inputs = [setupName, ...(setupOnly ? [] : [zipName]), "build-info.json"];
  const validateSource = () => {
    if (head !== runLocal("git", ["rev-parse", "HEAD"]).stdout.trim() || hasPendingInputs()) {
      throw new Error("测速或构建期间本地源码发生变化，停止发布");
    }
  };
  const beforePublish = () => {
    validateSource();
    const ref = JSON.parse(runLocal("gh", ["api", "repos/" + REPO_SLUG + "/git/ref/heads/main"]).stdout);
    if (ref.object.sha !== head) throw new Error("远端 main 已变化，保留草稿");
    const tags = JSON.parse(runLocal("gh", ["api", "repos/" + REPO_SLUG + "/git/matching-refs/tags/" + tag]).stdout);
    if (tags.some(r => r.ref === "refs/tags/" + tag)) throw new Error("标签已存在，保留草稿");
  };
  async function pull(files) {
    const { backups } = await cacheAssets({ transport: activeTransport, tag, localStage, files });
    if (backups.length) console.error("[jacy-dev] 已备份不匹配的缓存 " + backups.join(", "));
  }

  if (resume) {
    const script = recoverPackBlock({ remoteStage, runId, head, setupOnly, setupName, zipName, startInstaller, manifest });
    await runPackStream({ transport: activeTransport, script });
  } else {
    const probeStage = runJacyPwsh("Test-Path -LiteralPath " + psQuote(remoteStage), { stream: false });
    if (probeStage.stdout.trim() !== "False") throw new Error("JACY 已有同版目录，保留现场并核对 --resume");
    mkdirSync(localStage, { recursive: true });
    writeFileSync(sessionFile, JSON.stringify({ runId, tag, head, fastCompress, setupOnly }) + "\n");
  }
  await coordinateRelease({
    probeOptions, resume, setupOnly,
    build: onZipReady => runPackStream({ transport: activeTransport, script: buildScript, onZipReady }),
    async upload(options, result, early, ready) {
      const { winner, ranked, lanes } = result;
      validateSource();
      const started = Date.now();
      mkdirSync(localStage, { recursive: true });
      writeFileSync(join(localStage, "upload-routes.json"), JSON.stringify(
        { tag, head, measuredAt: new Date().toISOString(), ...result },
        (key, value) => ["port", "digest"].includes(key) ? undefined : value, 2) + "\n");
      console.error("[jacy-dev] " + (lanes
        ? "分流 ZIP=" + routeLabel(lanes.zip) + " 安装包=" + routeLabel(lanes.setup)
        : "同机上传 " + routeLabel(winner)));
      const job = (route, op, id, file, fallbackMbps, draftKey) => {
        if (route.node && !options.nodes.some(n => n.node === route.node && n.port === route.port)) {
          throw new Error("隔离节点已退出");
        }
        return runOnHost(activeTransport, { tag, head, body, setupOnly, route, op, id, file, fallbackMbps, draftKey, runId,
          stage: route.host === "local" ? localStage : remoteStage });
      };
      const origin = { host: "jacy", mode: "direct", port: "7897" };
      let original;
      async function prepare(route) {
        // Confirm the source on JACY even when the first upload goes through the console.
        original ??= job(origin, "prepare");
        const expected = await original;
        if (route.host === "jacy") return expected;
        await pull(expected.filter(file => inputs.includes(file.name)));
        const copied = await job(route, "prepare");
        if (JSON.stringify(copied) !== JSON.stringify(expected)) throw new Error("本地附件与 JACY 原件不一致");
        return copied;
      }
      let earlyZip;
      if (early) {
        const route = lanes?.zip ?? winner;
        const file = await job(origin, "describe", null, { name: zipName });
        if (file.digest !== "sha256:" + early || file.name !== zipName) throw new Error("ZIP 提前上传校验失败");
        if (route.host === "local") await pull([file]);
        earlyZip = { file, ready };
      }
      await publishRelease({ tag, head, body, setupOnly, ranked, lanes, earlyZip,
        prepare, request: job, journal, validate: beforePublish });
      console.log("Released " + tag + " (" + ((Date.now() - started) / 1000).toFixed(1) +
        "s) -> https://github.com/" + REPO_SLUG + "/releases/tag/" + tag);
    },
  });
}

// Start discovery and packaging together. A verified draft can receive a ZIP
// only after the probe draft has been removed; public release always awaits NSIS.
export async function coordinateRelease({ probeOptions, resume, setupOnly, build, upload,
  discover = withUploadNodes, probe = startProbes }) {
  const packSignal = new SharedArrayBuffer(4);
  let signalZip;
  const first = new Promise(resolve => {
    signalZip = value => { Atomics.store(new Int32Array(packSignal), 0, 1); resolve(value); };
  });
  let settled = false;
  const packed = Promise.resolve().then(() => resume ? null : build(setupOnly ? undefined : signalZip))
    .then(value => ({ value }), error => ({ error }))
    .then(outcome => { settled = true; signalZip(null); return outcome; });
  async function ready() {
    const result = await packed;
    if (result.error) throw result.error;
    return result.value;
  }
  try {
    return await discover({ ...probeOptions, packSignal }, async options => {
      const result = await probe(options);
      if (result.error) throw new Error(result.error);
      const hash = await first;
      const early = settled ? null : hash;
      if (!early) await ready();
      return upload(options, result, early, ready);
    });
  } finally { await ready(); }
}

const isMain = process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await initJacyTransport();
  const [, , subcmd, ...rest] = process.argv;
  if (subcmd === "sync") {
    const { head } = syncToJacy({ includeDirty: true });
    console.log(`Synced ${head} (+ local diff) to ${activeTransport.target}:${JACY_REPO}`);
  } else if (subcmd === "check") {
    cmdCheck(rest);
  } else if (subcmd === "test") {
    cmdTest(rest);
  } else if (subcmd === "verify") {
    cmdVerify("verify", rest);
  } else if (subcmd === "warm-release-tests") {
    if (rest.length) throw new Error("warm-release-tests 不接受额外参数");
    cmdVerify("warm", []);
  } else if (subcmd === "build") {
    cmdBuild(rest);
  } else if (subcmd === "probe-upload" && rest.length === 1 && rest[0] === "--split-compare") {
    const [local, , , jacy] = routes({});
    const result = await withProbeDraft(draft => benchmarkPairs({ single: jacy, local, jacy, transport: activeTransport }, draft));
    console.log(JSON.stringify(result, (key, value) => key === "port" ? undefined : value, 2));
    if (!result.comparison) throw new Error("对照测量未通过全部校验，不作提速结论");
  } else if (subcmd === "probe-upload") {
    if (rest.some(f => !["--compare", "--local-upload", "--jacy-upload"].includes(f))) throw new Error("无效测速选项");
    const result = await withUploadNodes({
      transport: activeTransport, compare: rest.includes("--compare"), paired: !rest.includes("--compare"),
      localOnly: rest.includes("--local-upload"), jacyOnly: rest.includes("--jacy-upload"),
    }, startProbes);
    if (result.error) throw new Error(result.error);
    console.error("[jacy-dev] 最快实测线路 " + routeLabel(result.winner) + " " + result.winner.mbps.toFixed(2) + " Mbps");
    console.log(JSON.stringify(result, (key, value) => key === "port" ? undefined : value, 2));
  } else if (subcmd === "release") {
    await cmdRelease(rest[0], rest.slice(1));
  } else {
    console.error("用法: node scripts/jacy-dev.mjs <sync|check|test|verify|warm-release-tests|build|probe-upload|release> [args...]");
    process.exit(2);
  }
}
