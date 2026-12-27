#!/usr/bin/env node
// 18127 控制台 -> JACY 物理机快速 Rust 检查、单测、增量构建与直发 Release（路线 B）。
// 用法：
//   node scripts/jacy-dev.mjs sync
//   node scripts/jacy-dev.mjs check [cargo check 参数...]
//   node scripts/jacy-dev.mjs test [--cargo-test] [cargo test / nextest 参数...]
//   node scripts/jacy-dev.mjs build [--pull] [--fast] [--skip-frontend]
//   node scripts/jacy-dev.mjs release <vX.Y.Z.N> [--skip-tests] [--skip-frontend-tests] [--changed-tests] [--cargo-test] [--lzma] [--setup-only] [--local-upload] [--jacy-upload]

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkAgentPaths } from "./check-agent-paths.mjs";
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

export function shouldUseJacyDirectUpload({
  forceLocalUpload = false,
  forceDirectUpload = false,
  ghReady = false,
  isLan = false,
} = {}) {
  if (forceLocalUpload) return false;
  if (forceDirectUpload) return Boolean(ghReady);
  // 同局域网时优先走千兆 scp 拉回 18127（上行 ~2 MB/s），避开 JACY 约 240 KB/s 的宽带上行瓶颈。
  if (isLan) return false;
  return Boolean(ghReady);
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

async function initJacyTransport() {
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

export function selectBuildProfile(flags) {
  const fast = flags.includes("--fast");
  return fast
    ? { cargoFlags: ["--profile", "fast-release"], targetSubdir: "fast-release", label: "fast-release" }
    : { cargoFlags: ["--release"], targetSubdir: "release", label: "release" };
}

export function computeSyncFingerprint(head, dirtyPatch) {
  return createHash("sha256").update(String(head || "")).update("\0").update(String(dirtyPatch || "")).digest("hex");
}

function parseSyncProbe(output) {
  const lines = String(output || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const hasHead = lines.includes("HAS_HEAD");
  const isAtHead = lines.includes("AT_HEAD");
  const ghReady = lines.includes("GH_READY");
  const headLine = lines.find((line) => line.startsWith("REMOTE_HEAD="));
  const remoteHead = headLine ? headLine.slice("REMOTE_HEAD=".length).trim() : "";
  const fpLine = lines.find((line) => line.startsWith("SYNC_FP="));
  const remoteSyncFp = fpLine ? fpLine.slice("SYNC_FP=".length).trim() : "";
  return {
    hasHead,
    isAtHead,
    ghReady,
    remoteHead: /^[0-9a-f]{40}$/i.test(remoteHead) ? remoteHead : "",
    remoteSyncFp,
  };
}

export function computeFrontendFingerprint({ includeDirty = true } = {}) {
  const tree = runLocal("git", ["ls-tree", "-r", "HEAD", "--", ...FRONTEND_INPUT_PATHS], { allowFail: true }).stdout;
  const diff = includeDirty
    ? runLocal("git", ["diff", "HEAD", "--", ...FRONTEND_INPUT_PATHS], { allowFail: true }).stdout
    : "";
  return createHash("sha256").update(tree).update("\0").update(diff).digest("hex");
}

function syncToJacy({ includeDirty = true, probeGh = false } = {}) {
  const head = runLocal("git", ["rev-parse", "HEAD"]).stdout.trim();
  const dirtyPatch = includeDirty ? runLocal("git", ["diff", "HEAD", "--binary"]).stdout : "";
  const syncFp = computeSyncFingerprint(head, dirtyPatch);
  const tmpDir = join(tmpdir(), `jacy-sync-${process.pid}`);
  mkdirSync(tmpDir, { recursive: true });
  const bundlePath = join(tmpDir, "head.bundle");
  const patchPath = join(tmpDir, "dirty.patch");

  try {
    // 单次探测同时检查 HEAD、同步指纹、确保目录存在，并按需探测 JACY gh 登录态，减少多次 SSH 往返
    const probeOut = runJacyPwsh(
      `$ErrorActionPreference = 'SilentlyContinue'\n` +
      `New-Item -ItemType Directory -Force -Path '${JACY_ROOT}' | Out-Null\n` +
      (probeGh ? `gh auth status 2>&1 | Out-Null; if ($LASTEXITCODE -eq 0) { Write-Output 'GH_READY' }\n` : "") +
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

    const { hasHead, isAtHead, ghReady, remoteHead, remoteSyncFp } = parseSyncProbe(probeOut);

    if (isAtHead && remoteSyncFp === syncFp) {
      console.error(`[jacy-dev] JACY 工作区与本地完全一致 (${head.slice(0, 9)})，跳过同步与 reset 以保留增量缓存`);
      return { head, ghReady };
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
        `git -C '${JACY_REPO}' apply --whitespace=nowarn '${JACY_ROOT}\\dirty.patch'\n` +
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
    return { head, ghReady };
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
  const profile = selectBuildProfile(flags);
  syncToJacy({ includeDirty: true });
  const frontendFp = skipFrontend ? "" : computeFrontendFingerprint({ includeDirty: true });
  const cargoBuildArgs = ["build", ...profile.cargoFlags, "--locked", "-p", "codex-plus-manager", "--bin", "codex-plus-plus"]
    .map(psQuote)
    .join(", ");

  console.error(`[jacy-dev] 在 JACY 增量构建 [${profile.label}] EXE...`);
  runJacyPwsh(
    `${jacyEnvPrelude()}\n` +
    `Set-Location -LiteralPath $repoDir\n` +
    `node scripts/prepare-sherpa-cache.mjs\n` +
    `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    `$skipFe = ${skipFrontend ? "$true" : "$false"}\n` +
    `$feFp = ${psQuote(frontendFp)}\n` +
    `$fpFile = Join-Path $preflightRoot 'frontend-dist.sha256'\n` +
    `$distIndex = Join-Path $repoDir 'apps\\codex-plus-manager\\dist\\index.html'\n` +
    `if (-not $skipFe -and $feFp -and (Test-Path -LiteralPath $distIndex) -and (Test-Path -LiteralPath $fpFile)) {\n` +
    `  $prevFp = (Get-Content -LiteralPath $fpFile -Raw).Trim()\n` +
    `  if ($prevFp -eq $feFp) {\n` +
    `    Write-Host '[jacy-dev] 前端源码未变化，复用已有 dist，跳过 vite:build'\n` +
    `    $skipFe = $true\n` +
    `  }\n` +
    `}\n` +
    `if (-not $skipFe) {\n` +
    `  Push-Location apps/codex-plus-manager\n` +
    `  try {\n` +
    `    if (!(Test-Path -LiteralPath node_modules)) { node ../../scripts/windows-npm-ci.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }\n` +
    `    npm run vite:build\n` +
    `    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    `  } finally { Pop-Location }\n` +
    `  if ($feFp) { Set-Content -LiteralPath $fpFile -Value $feFp -Encoding utf8NoBOM }\n` +
    `}\n` +
    `$buildArgs = @(${cargoBuildArgs})\n` +
    `& cargo @buildArgs\n` +
    `exit $LASTEXITCODE`
  );
  if (pull) {
    const outDir = resolve("dist/jacy-dev");
    mkdirSync(outDir, { recursive: true });
    const outExe = join(outDir, "codex-plus-plus.exe");
    console.error(`[jacy-dev] 拉回 ${profile.label} EXE 到 ${outExe}...`);
    runScp([], `${activeTransport.target}:E:/codexpp-preflight/target/${profile.targetSubdir}/codex-plus-plus.exe`, outExe);
    console.log(outExe);
  }
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex").toLowerCase();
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

export function buildReleaseTestBlock({
  skipTests,
  skipFrontendTests,
  forceCargoTest,
  packages = null,
  buildFrontendInParallel = false,
}) {
  if (skipTests) {
    return "Write-Host '[jacy-dev] 已按 --skip-tests 跳过全量测试'";
  }
  const pkgFlags = Array.isArray(packages) && packages.length > 0
    ? packages.map((p) => `-p ${p}`).join(" ")
    : "--workspace";
  const scopeLabel = Array.isArray(packages) && packages.length > 0
    ? `变更包 (${packages.join(", ")})`
    : "全量 Rust 测试 (codex-plus-data 组内串行)";
  const fallbackCargoBlock = Array.isArray(packages) && packages.length > 0
    ? packages
        .map((p) =>
          p === "codex-plus-data"
            ? "cargo test --locked -p codex-plus-data -- --test-threads=1; $rustExit = $LASTEXITCODE"
            : `cargo test --locked -p ${p}; $rustExit = $LASTEXITCODE`
        )
        .join("\nif ($rustExit -eq 0) { ") + " }".repeat(Math.max(0, packages.length - 1))
    : [
        "cargo test --workspace --locked --exclude codex-plus-data; $rustExit = $LASTEXITCODE",
        "if ($rustExit -eq 0) { cargo test --locked -p codex-plus-data -- --test-threads=1; $rustExit = $LASTEXITCODE }",
      ].join("\n");

  const rustTestBlock = forceCargoTest
    ? fallbackCargoBlock
    : [
        "$hasNextest = [bool](Get-Command cargo-nextest -ErrorAction SilentlyContinue)",
        "if ($hasNextest) {",
        `  Write-Host '[jacy-dev] 使用 cargo-nextest (--profile jacy-ci) 并行执行 ${scopeLabel}...'`,
        `  cargo nextest run --profile jacy-ci ${pkgFlags} --locked; $rustExit = $LASTEXITCODE`,
        "} else {",
        fallbackCargoBlock,
        "}",
      ].join("\n");

  if (skipFrontendTests) {
    return [
      "Write-Host '[jacy-dev] 已按 --skip-frontend-tests 跳过 JACY 侧前端测试'",
      rustTestBlock,
      "if ($rustExit -ne 0) { exit $rustExit }",
    ].join("\n");
  }

  const feBuildSnippet = buildFrontendInParallel
    ? "; if (`$env:JACY_SKIP_FE -ne '1') { npm run vite:build; if (`$LASTEXITCODE -ne 0) { exit `$LASTEXITCODE }; if (`$env:JACY_FE_FP -and `$env:JACY_FE_FP_FILE) { Set-Content -LiteralPath `$env:JACY_FE_FP_FILE -Value `$env:JACY_FE_FP -Encoding utf8NoBOM } }"
    : "";
  const fePreInstallSnippet = buildFrontendInParallel
    ? "if (!(Test-Path -LiteralPath 'node_modules')) { node ../../scripts/windows-npm-ci.mjs; if (`$LASTEXITCODE -ne 0) { exit `$LASTEXITCODE } }; "
    : "";
  const feLabel = buildFrontendInParallel ? "check+vite:build+test" : "check+test";

  return [
    "$feOutLog = Join-Path $preflightRoot 'release-fe-test.out.log'",
    "$feErrLog = Join-Path $preflightRoot 'release-fe-test.err.log'",
    "Remove-Item -LiteralPath $feOutLog, $feErrLog -Force -ErrorAction SilentlyContinue",
    `$feScript = "Set-Location -LiteralPath '$repoDir\\apps\\codex-plus-manager'; ${fePreInstallSnippet}npm run check; if (\`$LASTEXITCODE -ne 0) { exit \`$LASTEXITCODE }${feBuildSnippet}; npm test; exit \`$LASTEXITCODE"`,
    "$feProc = Start-Process -FilePath 'pwsh' -ArgumentList @('-NoProfile', '-Command', $feScript) -RedirectStandardOutput $feOutLog -RedirectStandardError $feErrLog -PassThru",
    `Write-Host '[jacy-dev] 前端 ${feLabel} 与 Rust 测试并行启动...'`,
    rustTestBlock,
    "if (-not $feProc.HasExited) { $feProc.WaitForExit() }",
    "$feExit = $feProc.ExitCode",
    "Write-Host \"[jacy-dev] 并行测试结束: Rust exit=$rustExit, Frontend exit=$feExit\"",
    "if ($feExit -ne 0) {",
    "  Write-Host '--- Frontend stdout ---'",
    "  if (Test-Path -LiteralPath $feOutLog) { Get-Content -LiteralPath $feOutLog -Tail 80 }",
    "  Write-Host '--- Frontend stderr ---'",
    "  if (Test-Path -LiteralPath $feErrLog) { Get-Content -LiteralPath $feErrLog -Tail 80 }",
    "  exit $feExit",
    "}",
    "if ($rustExit -ne 0) { exit $rustExit }",
  ].join("\n");
}

export function buildReleaseUploadBlock({
  tag,
  repoSlug = REPO_SLUG,
  head,
  remoteStage,
  setupName,
  zipName = "",
  setupOnly = false,
}) {
  const binaries = setupOnly || !zipName ? [setupName] : [setupName, zipName];
  const lines = [
    `Write-Host '[jacy-dev] 在 JACY 直传 GitHub Release ${tag} (${binaries.length > 1 ? "并发双流" : "单包极速"})...'`,
    `& gh release create ${psQuote(tag)} --draft --repo ${psQuote(repoSlug)} --target ${psQuote(head)} --title ${psQuote(`Codex++ ${tag} — Windows x64`)} --notes-file $notesPath (Join-Path ${psQuote(remoteStage)} 'build-info.json') $sumsPath $latestPath`,
    `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`,
    `$uploadJobs = @()`,
  ];
  for (let i = 0; i < binaries.length; i += 1) {
    const file = binaries[i];
    lines.push(
      `$upErr${i} = Join-Path ${psQuote(remoteStage)} 'gh-upload-${i}.err.log'`,
      `$upArgs${i} = @('release', 'upload', ${psQuote(tag)}, '--repo', ${psQuote(repoSlug)}, '--clobber', (Join-Path ${psQuote(remoteStage)} ${psQuote(file)}))`,
      `$upProc${i} = Start-Process -FilePath 'gh' -ArgumentList $upArgs${i} -NoNewWindow -PassThru -RedirectStandardError $upErr${i}`,
      `$uploadJobs += [pscustomobject]@{ Name = ${psQuote(file)}; Proc = $upProc${i}; ErrLog = $upErr${i} }`
    );
  }
  lines.push(
    `$uploadFailed = $false`,
    `foreach ($job in $uploadJobs) {`,
    `  if (-not $job.Proc.HasExited) { $job.Proc.WaitForExit() }`,
    `  if ($job.Proc.ExitCode -ne 0) {`,
    `    $uploadFailed = $true`,
    `    Write-Host "[jacy-dev] 上传失败: $($job.Name) (exit=$($job.Proc.ExitCode))"`,
    `    if (Test-Path -LiteralPath $job.ErrLog) { Get-Content -LiteralPath $job.ErrLog -Tail 40 }`,
    `  }`,
    `}`,
    `if ($uploadFailed) { exit 1 }`,
    `& gh release edit ${psQuote(tag)} --repo ${psQuote(repoSlug)} --draft=false --latest`,
    `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`
  );
  return lines.join("\n");
}

function cmdRelease(tag, flags) {
  if (!tag || !/^v\d+\.\d+\.\d+(?:\.[1-9]\d*)?$/.test(tag)) {
    throw new Error("请提供正式版本标签，例如: node scripts/jacy-dev.mjs release v2.9.19.10");
  }
  const skipTests = flags.includes("--skip-tests");
  const skipFrontendTests = flags.includes("--skip-frontend-tests");
  const changedTests = flags.includes("--changed-tests");
  const forceCargoTest = flags.includes("--cargo-test");
  const fastCompress = !flags.includes("--lzma");
  const setupOnly = flags.includes("--setup-only");
  const forceLocalUpload = flags.includes("--local-upload");
  const forceDirectUpload = flags.includes("--jacy-upload");
  checkAgentPaths();
  runLocal("node", ["scripts/release-meta.mjs", "check", tag], { stdio: "inherit" });
  const notes = runLocal("node", ["scripts/release-meta.mjs", "notes", tag]).stdout;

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

  let testPackages = null;
  if (changedTests && !skipTests) {
    const prevTagRes = runLocal("git", ["describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD~1"], { allowFail: true });
    if (prevTagRes.status === 0 && prevTagRes.stdout.trim()) {
      const prevTag = prevTagRes.stdout.trim();
      const diffFiles = runLocal("git", ["diff", "--name-only", `${prevTag}..HEAD`], { allowFail: true })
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

  const probeGhOnJacy = !forceLocalUpload && (forceDirectUpload || !activeTransport.isLan);
  const { ghReady } = syncToJacy({ includeDirty: false, probeGh: probeGhOnJacy });
  const frontendFp = computeFrontendFingerprint({ includeDirty: false });
  const remoteStage = `${JACY_ROOT}\\release\\${tag}`;
  const overlapFrontendBuild = !skipTests && !skipFrontendTests;
  const testSteps = buildReleaseTestBlock({
    skipTests,
    skipFrontendTests,
    forceCargoTest,
    packages: testPackages,
    buildFrontendInParallel: overlapFrontendBuild,
  });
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
    appExe: `${JACY_TARGET}\\release\\codex-plus-plus.exe`,
  })
    .map(psQuote)
    .join(", ");

  const body = [
    "此版本为本 fork 的 Windows x64 发布（JACY 物理机直出），提供 Windows 安装包与便携包。",
    "",
    "### 本次更新说明",
    notes.trim(),
    "",
  ].join("\n");
  const baseUrl = `https://github.com/${REPO_SLUG}/releases/download/${tag}`;

  const canDirectRelease = shouldUseJacyDirectUpload({
    forceLocalUpload,
    forceDirectUpload,
    ghReady,
    isLan: activeTransport.isLan,
  });
  if (activeTransport.isLan && !forceDirectUpload && !forceLocalUpload) {
    console.error("[jacy-dev] 检测到局域网直连：打包后将自动走千兆 scp 拉回 18127 上传 GitHub（如需强制 JACY 直传可加 --jacy-upload）");
  } else if (!canDirectRelease && !forceLocalUpload) {
    console.error("[jacy-dev] JACY 本机 gh 登录态不可用，打包后将回退到 18127 拉回上传（在 JACY 运行 gh auth login 可开启直传）");
  }

  console.error(`[jacy-dev] 在 JACY 执行路线 B 极速构建与打包 (${tag}, NSIS=${fastCompress ? "zlib" : "lzma"}, upload=${canDirectRelease ? "jacy-direct" : "local-scp"})...`);
  runJacyPwsh(
    `${jacyEnvPrelude()}\n` +
    `Set-Location -LiteralPath $repoDir\n` +
    `$swTotal = [System.Diagnostics.Stopwatch]::StartNew()\n` +
    `node scripts/prepare-sherpa-cache.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    `$swFe = [System.Diagnostics.Stopwatch]::StartNew()\n` +
    `$feFp = ${psQuote(frontendFp)}\n` +
    `$fpFile = Join-Path $preflightRoot 'frontend-dist.sha256'\n` +
    `$distIndex = Join-Path $repoDir 'apps\\codex-plus-manager\\dist\\index.html'\n` +
    `$skipFe = $false\n` +
    `if ($feFp -and (Test-Path -LiteralPath $distIndex) -and (Test-Path -LiteralPath $fpFile)) {\n` +
    `  if ((Get-Content -LiteralPath $fpFile -Raw).Trim() -eq $feFp) {\n` +
    `    Write-Host '[jacy-dev] 前端源码未变化，复用已有 dist，跳过 vite:build'\n` +
    `    $skipFe = $true\n` +
    `  }\n` +
    `}\n` +
    `$overlapFe = ${overlapFrontendBuild ? "$true" : "$false"}\n` +
    `$env:JACY_SKIP_FE = if ($skipFe) { '1' } else { '0' }\n` +
    `$env:JACY_FE_FP = $feFp\n` +
    `$env:JACY_FE_FP_FILE = $fpFile\n` +
    `if (-not $skipFe -and -not $overlapFe) {\n` +
    `  Push-Location apps/codex-plus-manager\n` +
    `  try {\n` +
    `    if (!(Test-Path -LiteralPath node_modules)) { node ../../scripts/windows-npm-ci.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }\n` +
    `    npm run vite:build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    `  } finally { Pop-Location }\n` +
    `  if ($feFp) { Set-Content -LiteralPath $fpFile -Value $feFp -Encoding utf8NoBOM }\n` +
    `}\n` +
    `$swFe.Stop()\n` +
    `$swTests = [System.Diagnostics.Stopwatch]::StartNew()\n` +
    `${testSteps}\n` +
    `$swTests.Stop()\n` +
    `$swCargo = [System.Diagnostics.Stopwatch]::StartNew()\n` +
    `cargo build --release --locked -p codex-plus-manager --bin codex-plus-plus; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    `$swCargo.Stop()\n` +
    `$swPack = [System.Diagnostics.Stopwatch]::StartNew()\n` +
    `if (Test-Path -LiteralPath ${psQuote(remoteStage)}) { Remove-Item -LiteralPath ${psQuote(remoteStage)} -Recurse -Force }\n` +
    `New-Item -ItemType Directory -Force -Path ${psQuote(remoteStage)} | Out-Null\n` +
    `$releaseBinDir = Join-Path $env:CARGO_TARGET_DIR 'release'\n` +
    `$exePath = Join-Path $releaseBinDir 'codex-plus-plus.exe'\n` +
    `if (!(Test-Path -LiteralPath $exePath)) { throw "Missing release binary: $exePath" }\n` +
    `$nsisDir = Join-Path $repoDir 'scripts\\installer\\windows'\n` +
    `$zipPath = Join-Path ${psQuote(remoteStage)} ${psQuote(zipName)}\n` +
    `$setupPath = Join-Path ${psQuote(remoteStage)} ${psQuote(setupName)}\n` +
    `$nsisArgs = @(${nsisArgArray})\n` +
    `Write-Host ${psQuote(setupOnly ? "[jacy-dev] 零拷贝直出执行 NSIS 打包 (--setup-only)..." : "[jacy-dev] 零拷贝直出并行执行 NSIS 打包与 ZIP 压缩...")}\n` +
    `$nsisProc = Start-Process -FilePath ${psQuote(JACY_NSIS)} -ArgumentList $nsisArgs -WorkingDirectory $nsisDir -NoNewWindow -PassThru\n` +
    (setupOnly
      ? ""
      : `$hasTar = [bool](Get-Command tar.exe -ErrorAction SilentlyContinue)\n` +
        `if ($hasTar) {\n` +
        `  & tar.exe -a -cf $zipPath -C $releaseBinDir 'codex-plus-plus.exe'\n` +
        `  if ($LASTEXITCODE -ne 0) { throw "tar.exe zip failed ($LASTEXITCODE)" }\n` +
        `} else {\n` +
        `  Compress-Archive -Path $exePath -DestinationPath $zipPath -CompressionLevel Fastest -Force\n` +
        `}\n`) +
    `if (-not $nsisProc.HasExited) { $nsisProc.WaitForExit() }\n` +
    `if ($nsisProc.ExitCode -ne 0) { throw "makensis failed ($($nsisProc.ExitCode))" }\n` +
    `if (!(Test-Path -LiteralPath $setupPath)) { throw "Missing NSIS installer: $setupPath" }\n` +
    `$exeHash = (Get-FileHash -LiteralPath $exePath -Algorithm SHA256).Hash.ToLowerInvariant()\n` +
    `$info = [ordered]@{\n` +
    `  version = ${psQuote(pkgVersion)}\n` +
    `  commit = ${psQuote(head)}\n` +
    `  ref = 'refs/heads/main'\n` +
    `  repository = ${psQuote(REPO_SLUG)}\n` +
    `  runnerOS = 'Windows'\n` +
    `  runnerName = 'jacy-direct'\n` +
    `  rustVersion = (rustc --version)\n` +
    `  buildMode = ${psQuote(skipTests ? "jacy-direct-skip-tests" : "jacy-direct")}\n` +
    `  releaseTag = ${psQuote(tag)}\n` +
    `  exeSha256 = $exeHash\n` +
    `}\n` +
    `$info | ConvertTo-Json | Set-Content -LiteralPath (Join-Path ${psQuote(remoteStage)} 'build-info.json') -Encoding utf8NoBOM\n` +
    `$swPack.Stop()\n` +
    `$swUpload = [System.Diagnostics.Stopwatch]::StartNew()\n` +
    (canDirectRelease
      ? [
          `$notesText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String(${psQuote(Buffer.from(body, "utf8").toString("base64"))}))`,
          `$notesPath = Join-Path ${psQuote(remoteStage)} 'release-notes.md'`,
          `Set-Content -LiteralPath $notesPath -Value $notesText -Encoding utf8NoBOM`,
          `$assetNames = @(${setupOnly ? `${psQuote(setupName)}, 'build-info.json'` : `${psQuote(setupName)}, ${psQuote(zipName)}, 'build-info.json'`})`,
          `$shaLines = @()`,
          `$shaMap = @{}`,
          `foreach ($n in $assetNames) {`,
          `  $h = (Get-FileHash -LiteralPath (Join-Path ${psQuote(remoteStage)} $n) -Algorithm SHA256).Hash.ToLowerInvariant()`,
          `  $shaLines += "$h  $n"`,
          `  $shaMap[$n] = $h`,
          `}`,
          `$sumsPath = Join-Path ${psQuote(remoteStage)} 'SHA256SUMS.txt'`,
          `Set-Content -LiteralPath $sumsPath -Value (($shaLines -join "\`n") + "\`n") -Encoding utf8NoBOM`,
          `$latestAssets = @()`,
          `foreach ($n in @(${setupOnly ? `${psQuote(setupName)}, 'build-info.json', 'SHA256SUMS.txt'` : `${psQuote(setupName)}, ${psQuote(zipName)}, 'build-info.json', 'SHA256SUMS.txt'`})) {`,
          `  $item = [ordered]@{ name = $n; url = "${baseUrl}/" + [System.Uri]::EscapeDataString($n) }`,
          `  if ($shaMap.ContainsKey($n)) { $item.sha256 = $shaMap[$n] }`,
          `  $latestAssets += $item`,
          `}`,
          `$latestObj = [ordered]@{ version = ${psQuote(tag)}; url = "https://github.com/${REPO_SLUG}/releases/tag/${tag}"; body = $notesText; assets = $latestAssets }`,
          `$latestPath = Join-Path ${psQuote(remoteStage)} 'latest.json'`,
          `$latestObj | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $latestPath -Encoding utf8NoBOM`,
          buildReleaseUploadBlock({
            tag,
            repoSlug: REPO_SLUG,
            head,
            remoteStage,
            setupName,
            zipName,
            setupOnly,
          }),
        ].join("\n") + "\n"
      : "") +
    `$swUpload.Stop()\n` +
    `$swTotal.Stop()\n` +
    `Write-Host ("[jacy-dev] JACY 阶段耗时: frontend=" + [Math]::Round($swFe.Elapsed.TotalSeconds,1) + "s, tests=" + [Math]::Round($swTests.Elapsed.TotalSeconds,1) + "s, cargo-release=" + [Math]::Round($swCargo.Elapsed.TotalSeconds,1) + "s, pack=" + [Math]::Round($swPack.Elapsed.TotalSeconds,1) + "s, upload=" + [Math]::Round($swUpload.Elapsed.TotalSeconds,1) + "s, total=" + [Math]::Round($swTotal.Elapsed.TotalSeconds,1) + "s")\n` +
    `Write-Output "JACY_RELEASE_PACKAGED=$exeHash"`
  );

  if (canDirectRelease) {
    console.log(`Released ${tag} (jacy-direct) -> https://github.com/${REPO_SLUG}/releases/tag/${tag}`);
    return;
  }

  const localStage = resolve("dist/jacy-release", tag);
  if (existsSync(localStage)) rmSync(localStage, { recursive: true, force: true });
  mkdirSync(localStage, { recursive: true });

  const scpFiles = setupOnly
    ? [
        `${activeTransport.target}:E:/codexpp-preflight/release/${tag}/${setupName}`,
        `${activeTransport.target}:E:/codexpp-preflight/release/${tag}/build-info.json`,
      ]
    : [
        `${activeTransport.target}:E:/codexpp-preflight/release/${tag}/${setupName}`,
        `${activeTransport.target}:E:/codexpp-preflight/release/${tag}/${zipName}`,
        `${activeTransport.target}:E:/codexpp-preflight/release/${tag}/build-info.json`,
      ];
  const tScpStart = Date.now();
  runScp([], scpFiles, localStage);
  const scpSec = ((Date.now() - tScpStart) / 1000).toFixed(1);
  console.error(`[jacy-dev] 从 JACY 拉回产物耗时: ${scpSec}s`);

  const hashTargets = setupOnly ? [setupName, "build-info.json"] : [setupName, zipName, "build-info.json"];
  const shaEntries = hashTargets.map((name) => [name, sha256File(join(localStage, name))]);
  const checksumsText = shaEntries.map(([name, sha]) => `${sha}  ${name}\n`).join("");
  writeFileSync(join(localStage, "SHA256SUMS.txt"), checksumsText, "utf8");
  writeFileSync(join(localStage, "release-notes.md"), body, "utf8");

  const shaMap = new Map(shaEntries);
  const latestAssetNames = setupOnly
    ? [setupName, "build-info.json", "SHA256SUMS.txt"]
    : [setupName, zipName, "build-info.json", "SHA256SUMS.txt"];
  const latestPayload = {
    version: tag,
    url: `https://github.com/${REPO_SLUG}/releases/tag/${tag}`,
    body,
    assets: latestAssetNames.map((name) => {
      const sha256 = shaMap.get(name);
      return sha256
        ? { name, url: `${baseUrl}/${encodeURIComponent(name)}`, sha256 }
        : { name, url: `${baseUrl}/${encodeURIComponent(name)}` };
    }),
  };
  writeFileSync(join(localStage, "latest.json"), `${JSON.stringify(latestPayload, null, 2)}\n`, "utf8");

  console.error(`[jacy-dev] 发布 GitHub Release ${tag} (${REPO_SLUG})...`);
  const uploadAssetPaths = [
    join(localStage, setupName),
    ...(setupOnly ? [] : [join(localStage, zipName)]),
    join(localStage, "build-info.json"),
    join(localStage, "SHA256SUMS.txt"),
    join(localStage, "latest.json"),
  ];
  runLocal(
    "gh",
    [
      "release",
      "create",
      tag,
      "--repo",
      REPO_SLUG,
      "--target",
      head,
      "--title",
      `Codex++ ${tag} — Windows x64`,
      "--notes-file",
      join(localStage, "release-notes.md"),
      "--latest",
      ...uploadAssetPaths,
    ],
    { stdio: "inherit" }
  );
  console.log(`Released ${tag} -> https://github.com/${REPO_SLUG}/releases/tag/${tag}`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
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
  } else if (subcmd === "build") {
    cmdBuild(rest);
  } else if (subcmd === "release") {
    cmdRelease(rest[0], rest.slice(1));
  } else {
    console.error("用法: node scripts/jacy-dev.mjs <sync|check|test|build|release> [args...]");
    process.exit(2);
  }
}
