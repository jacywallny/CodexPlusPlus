#!/usr/bin/env node
// 18127 控制台 -> JACY 物理机快速 Rust 单测、增量构建与直发 Release（路线 B）。
// 用法：
//   node scripts/jacy-dev.mjs sync
//   node scripts/jacy-dev.mjs test [cargo test 参数...]
//   node scripts/jacy-dev.mjs build [--pull]
//   node scripts/jacy-dev.mjs release <vX.Y.Z.N> [--skip-tests]

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkAgentPaths } from "./check-agent-paths.mjs";
import { windowsReleaseVersion } from "./release-meta.mjs";

const REPO_SLUG = "jacywallny/CodexPlusPlus";
const JACY_HOST = process.env.JACY_SSH_HOST || "jacy";
const JACY_ROOT = "E:\\codexpp-preflight";
const JACY_REPO = `${JACY_ROOT}\\repo`;
const JACY_TARGET = `${JACY_ROOT}\\target`;
const JACY_RUNNER_ROOT = "E:\\codexpp-runner";
const JACY_NSIS = "D:\\DevTools\\NSIS\\makensis.exe";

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

function runJacyPwsh(script, { stream = true, allowFail = false } = {}) {
  const b64 = encodePwsh(script);
  let res;
  if (b64.length <= 5000) {
    res = spawnSync("ssh", ["-o", "ConnectTimeout=15", JACY_HOST, `pwsh -NoProfile -EncodedCommand ${b64}`], {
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
      runLocal("scp", [localScript, `${JACY_HOST}:${remoteScriptScp}`]);
      const runner = encodePwsh(
        `try { & '${remoteScriptWin}'; exit $LASTEXITCODE } finally { Remove-Item -LiteralPath '${remoteScriptWin}' -Force -ErrorAction SilentlyContinue }`
      );
      res = spawnSync("ssh", ["-o", "ConnectTimeout=15", JACY_HOST, `pwsh -NoProfile -EncodedCommand ${runner}`], {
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

function syncToJacy({ includeDirty = true } = {}) {
  const head = runLocal("git", ["rev-parse", "HEAD"]).stdout.trim();
  const dirtyPatch = includeDirty ? runLocal("git", ["diff", "HEAD", "--binary"]).stdout : "";
  const tmpDir = join(tmpdir(), `jacy-sync-${process.pid}`);
  mkdirSync(tmpDir, { recursive: true });
  const bundlePath = join(tmpDir, "head.bundle");
  const patchPath = join(tmpDir, "dirty.patch");

  try {
    // 检查 JACY 是否已有当前 HEAD；缺失时传 git bundle 增量同步
    const hasHead = runJacyPwsh(
      `$ErrorActionPreference = 'SilentlyContinue'\n` +
      `if (Test-Path -LiteralPath '${JACY_REPO}\\.git') {\n` +
      `  git -C '${JACY_REPO}' cat-file -e '${head}^{commit}' 2>$null\n` +
      `  if ($LASTEXITCODE -eq 0) { Write-Output 'HAS_HEAD'; exit 0 }\n` +
      `}\nWrite-Output 'NEED_SYNC'`,
      { stream: false }
    ).stdout.trim();

    if (!hasHead.includes("HAS_HEAD")) {
      console.error(`[jacy-dev] 同步提交 ${head.slice(0, 9)} 到 JACY...`);
      runLocal("git", ["bundle", "create", bundlePath, "HEAD"]);
      runJacyPwsh(`New-Item -ItemType Directory -Force -Path '${JACY_ROOT}' | Out-Null`, { stream: false });
      runLocal("scp", ["-q", bundlePath, `${JACY_HOST}:E:/codexpp-preflight/head.bundle`]);
      runJacyPwsh(
        `$ErrorActionPreference = 'Stop'\n` +
        `if (!(Test-Path -LiteralPath '${JACY_REPO}\\.git')) {\n` +
        `  git clone '${JACY_ROOT}\\head.bundle' '${JACY_REPO}'\n` +
        `} else {\n` +
        `  git -C '${JACY_REPO}' fetch '${JACY_ROOT}\\head.bundle' HEAD\n` +
        `}\n` +
        `git -C '${JACY_REPO}' checkout --force ${head}\n` +
        `Remove-Item -LiteralPath '${JACY_ROOT}\\head.bundle' -Force -ErrorAction SilentlyContinue`,
        { stream: true }
      );
    } else {
      runJacyPwsh(
        `$ErrorActionPreference = 'Stop'\n` +
        `git -C '${JACY_REPO}' reset --hard ${head} | Out-Null\n` +
        `git -C '${JACY_REPO}' checkout --force ${head} | Out-Null`,
        { stream: false }
      );
    }

    if (dirtyPatch.length > 0) {
      console.error(`[jacy-dev] 应用本地未提交改动 (${dirtyPatch.length} bytes)...`);
      writeFileSync(patchPath, dirtyPatch, "utf8");
      runLocal("scp", ["-q", patchPath, `${JACY_HOST}:E:/codexpp-preflight/dirty.patch`]);
      runJacyPwsh(
        `$ErrorActionPreference = 'Stop'\n` +
        `git -C '${JACY_REPO}' apply --whitespace=nowarn '${JACY_ROOT}\\dirty.patch'\n` +
        `Remove-Item -LiteralPath '${JACY_ROOT}\\dirty.patch' -Force -ErrorAction SilentlyContinue`,
        { stream: true }
      );
    }
    return head;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function cmdTest(cargoArgs) {
  syncToJacy({ includeDirty: true });
  const args = cargoArgs.length ? cargoArgs : ["-p", "codex-plus-core", "--lib"];
  const argArray = args.map(psQuote).join(", ");
  console.error(`[jacy-dev] 在 JACY 运行: cargo test --locked ${args.join(" ")}`);
  runJacyPwsh(
    `${jacyEnvPrelude()}\n` +
    `Set-Location -LiteralPath $repoDir\n` +
    `$cargoArgs = @('test', '--locked', ${argArray})\n` +
    `& cargo @cargoArgs\n` +
    `exit $LASTEXITCODE`
  );
}

function cmdBuild(flags) {
  const pull = flags.includes("--pull");
  syncToJacy({ includeDirty: true });
  console.error("[jacy-dev] 在 JACY 增量构建前端 + Release EXE...");
  runJacyPwsh(
    `${jacyEnvPrelude()}\n` +
    `Set-Location -LiteralPath $repoDir\n` +
    `node scripts/prepare-sherpa-cache.mjs\n` +
    `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    `Push-Location apps/codex-plus-manager\n` +
    `try {\n` +
    `  if (!(Test-Path -LiteralPath node_modules)) { node ../../scripts/windows-npm-ci.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }\n` +
    `  npm run vite:build\n` +
    `  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    `} finally { Pop-Location }\n` +
    `cargo build --release --locked -p codex-plus-manager\n` +
    `exit $LASTEXITCODE`
  );
  if (pull) {
    const outDir = resolve("dist/jacy-dev");
    mkdirSync(outDir, { recursive: true });
    const outExe = join(outDir, "codex-plus-plus.exe");
    console.error(`[jacy-dev] 拉回 EXE 到 ${outExe}...`);
    runLocal("scp", [`${JACY_HOST}:E:/codexpp-preflight/target/release/codex-plus-plus.exe`, outExe]);
    console.log(outExe);
  }
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex").toLowerCase();
}

function cmdRelease(tag, flags) {
  if (!tag || !/^v\d+\.\d+\.\d+(?:\.[1-9]\d*)?$/.test(tag)) {
    throw new Error("请提供正式版本标签，例如: node scripts/jacy-dev.mjs release v2.9.19.10");
  }
  const skipTests = flags.includes("--skip-tests");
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

  syncToJacy({ includeDirty: false });
  const remoteStage = `${JACY_ROOT}\\release\\${tag}`;
  const testSteps = skipTests
    ? "Write-Host '[jacy-dev] 已按 --skip-tests 跳过全量测试'"
    : [
        "Push-Location apps/codex-plus-manager",
        "try {",
        "  npm run check; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
        "  npm test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
        "} finally { Pop-Location }",
        "cargo test --workspace --locked --exclude codex-plus-data; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
        "cargo test --locked -p codex-plus-data -- --test-threads=1; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
      ].join("\n");

  console.error(`[jacy-dev] 在 JACY 执行路线 B 极速构建与打包 (${tag})...`);
  runJacyPwsh(
    `${jacyEnvPrelude()}\n` +
    `Set-Location -LiteralPath $repoDir\n` +
    `node scripts/prepare-sherpa-cache.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    `Push-Location apps/codex-plus-manager\n` +
    `try {\n` +
    `  if (!(Test-Path -LiteralPath node_modules)) { node ../../scripts/windows-npm-ci.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }\n` +
    `  npm run vite:build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    `} finally { Pop-Location }\n` +
    `${testSteps}\n` +
    `cargo build --release --locked -p codex-plus-manager; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    `if (Test-Path -LiteralPath 'dist/windows') { Remove-Item -LiteralPath 'dist/windows' -Recurse -Force }\n` +
    `New-Item -ItemType Directory -Force -Path 'dist/windows/app' | Out-Null\n` +
    `Copy-Item -LiteralPath (Join-Path $env:CARGO_TARGET_DIR 'release\\codex-plus-plus.exe') -Destination 'dist/windows/app/codex-plus-plus.exe'\n` +
    `$version = ${psQuote(winVersion)}\n` +
    `$viVersion = if ($version -match '^(\\d+\\.\\d+\\.\\d+)(?:\\.(\\d+))?') { "$($Matches[1]).$($Matches[2] ?? 0)" } else { '0.0.0.0' }\n` +
    `Push-Location scripts/installer/windows\n` +
    `try {\n` +
    `  & ${psQuote(JACY_NSIS)} '/INPUTCHARSET' 'UTF8' "/DVERSION=$version" "/DVI_VERSION=$viVersion" '/DARCH=x64' 'CodexPlusPlus.nsi'\n` +
    `  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    `} finally { Pop-Location }\n` +
    `$zipPath = "dist/windows/CodexPlusPlus-$version-windows-x64.zip"\n` +
    `Compress-Archive -Path 'dist/windows/app/codex-plus-plus.exe' -DestinationPath $zipPath -Force\n` +
    `$setupPath = "dist/windows/CodexPlusPlus-$version-windows-x64-setup.exe"\n` +
    `if (!(Test-Path -LiteralPath $setupPath)) { throw "Missing NSIS installer: $setupPath" }\n` +
    `$exeHash = (Get-FileHash -LiteralPath 'dist/windows/app/codex-plus-plus.exe' -Algorithm SHA256).Hash.ToLowerInvariant()\n` +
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
    `if (Test-Path -LiteralPath ${psQuote(remoteStage)}) { Remove-Item -LiteralPath ${psQuote(remoteStage)} -Recurse -Force }\n` +
    `New-Item -ItemType Directory -Force -Path ${psQuote(remoteStage)} | Out-Null\n` +
    `$info | ConvertTo-Json | Set-Content -LiteralPath (Join-Path ${psQuote(remoteStage)} 'build-info.json') -Encoding utf8NoBOM\n` +
    `Copy-Item -LiteralPath $setupPath -Destination ${psQuote(remoteStage)}\n` +
    `Copy-Item -LiteralPath $zipPath -Destination ${psQuote(remoteStage)}\n` +
    `Write-Output "JACY_RELEASE_PACKAGED=$exeHash"`
  );

  const localStage = resolve("dist/jacy-release", tag);
  if (existsSync(localStage)) rmSync(localStage, { recursive: true, force: true });
  mkdirSync(localStage, { recursive: true });

  const setupName = `CodexPlusPlus-${winVersion}-windows-x64-setup.exe`;
  const zipName = `CodexPlusPlus-${winVersion}-windows-x64.zip`;
  for (const fileName of [setupName, zipName, "build-info.json"]) {
    runLocal("scp", [`${JACY_HOST}:E:/codexpp-preflight/release/${tag}/${fileName}`, join(localStage, fileName)]);
  }

  const shaEntries = [setupName, zipName, "build-info.json"].map((name) => [name, sha256File(join(localStage, name))]);
  const checksumsText = shaEntries.map(([name, sha]) => `${sha}  ${name}\n`).join("");
  writeFileSync(join(localStage, "SHA256SUMS.txt"), checksumsText, "utf8");

  const body = [
    "此版本为本 fork 的 Windows x64 发布（JACY 物理机直出），提供 Windows 安装包与便携包。",
    "",
    "### 本次更新说明",
    notes.trim(),
    "",
  ].join("\n");
  writeFileSync(join(localStage, "release-notes.md"), body, "utf8");

  const baseUrl = `https://github.com/${REPO_SLUG}/releases/download/${tag}`;
  const shaMap = new Map(shaEntries);
  const latestPayload = {
    version: tag,
    url: `https://github.com/${REPO_SLUG}/releases/tag/${tag}`,
    body,
    assets: [setupName, zipName, "build-info.json", "SHA256SUMS.txt"].map((name) => {
      const sha256 = shaMap.get(name);
      return sha256
        ? { name, url: `${baseUrl}/${encodeURIComponent(name)}`, sha256 }
        : { name, url: `${baseUrl}/${encodeURIComponent(name)}` };
    }),
  };
  writeFileSync(join(localStage, "latest.json"), `${JSON.stringify(latestPayload, null, 2)}\n`, "utf8");

  console.error(`[jacy-dev] 发布 GitHub Release ${tag} (${REPO_SLUG})...`);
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
      join(localStage, setupName),
      join(localStage, zipName),
      join(localStage, "build-info.json"),
      join(localStage, "SHA256SUMS.txt"),
      join(localStage, "latest.json"),
    ],
    { stdio: "inherit" }
  );
  console.log(`Released ${tag} -> https://github.com/${REPO_SLUG}/releases/tag/${tag}`);
}

const [, , subcmd, ...rest] = process.argv;
if (subcmd === "sync") {
  const head = syncToJacy({ includeDirty: true });
  console.log(`Synced ${head} (+ local diff) to ${JACY_HOST}:${JACY_REPO}`);
} else if (subcmd === "test") {
  cmdTest(rest);
} else if (subcmd === "build") {
  cmdBuild(rest);
} else if (subcmd === "release") {
  cmdRelease(rest[0], rest.slice(1));
} else {
  console.error("用法: node scripts/jacy-dev.mjs <sync|test|build|release> [args...]");
  process.exit(2);
}
