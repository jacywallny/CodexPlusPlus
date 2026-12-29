#!/usr/bin/env node
// 一条命令发版：改版本号 → 提交 → 打 tag → 推送。推送 tag 后由 CI（Release assets）
// 从 CHANGELOG.md 截取说明建草稿 Release、构建各平台附件，附件齐了再自动发布。
//
// 用法：
//   node scripts/release.mjs 2.2.2            # 正式发版
//   node scripts/release.mjs 2.2.2 --dry-run  # 只做检查、打印将要改的内容，不写文件不推送
//
// 发版前先在 CHANGELOG.md 顶部写好「## 2.2.2 - YYYY-MM-DD」这一节（可以不提交，脚本会一起提交）。
// 版本号早已改好、只差打 tag 的情况（比如草稿一直没发）也能直接用，脚本会跳过改号。
import { execFileSync } from "node:child_process";
import { checkAgentPaths } from "./check-agent-paths.mjs";
import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  VERSION_FILES,
  VERSION_PATTERN,
  cargoBaseVersion,
  changelogSection,
  compareVersions,
  isVersionRegression,
  packageVersionForRelease,
  readText,
  readVersions,
  root,
  versionMatchesEntry,
  windowsReleaseVersion,
} from "./release-meta.mjs";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const pushTagFlag = args.includes("--push-tag");
const allowUpstreamRemote = args.includes("--allow-upstream-remote");
const remoteFlagIndex = args.indexOf("--remote");
const explicitRemote = remoteFlagIndex >= 0 ? args[remoteFlagIndex + 1] : process.env.CODEX_PLUS_RELEASE_REMOTE;
const version = (
  args.find((arg, idx) => !arg.startsWith("--") && (remoteFlagIndex < 0 || idx !== remoteFlagIndex + 1)) || ""
).replace(/^v/i, "");
const packageVersion = packageVersionForRelease(version);
const isFourPartRelease = packageVersion !== version;
const tag = `v${version}`;

function fail(message) {
  console.error(`\n✗ ${message}`);
  process.exit(1);
}

function run(command, commandArgs, options = {}) {
  return execFileSync(command, commandArgs, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
}

function tryRun(command, commandArgs) {
  try {
    return { ok: true, out: run(command, commandArgs) };
  } catch (error) {
    return { ok: false, out: String(error.stderr || error.message || "").trim() };
  }
}

function step(message) {
  console.log(`• ${message}`);
}

if (!VERSION_PATTERN.test(version) && packageVersion === version) {
  fail("用法：node scripts/release.mjs <版本号，如 2.2.2> [--dry-run]");
}

if (isFourPartRelease) checkAgentPaths();

// 1. 工作区：必须在 main 上，除 CHANGELOG.md 外不能有未提交的改动（未跟踪文件不管）。
const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
if (branch !== "main") fail(`当前在 ${branch} 分支，发版只从 main 发`);
// -z 输出不能 trim：行首的状态列是空格，trim 掉会把文件名切掉一个字符。
const dirty = execFileSync("git", ["status", "--porcelain", "-z", "--untracked-files=no"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter(Boolean)
  .map((entry) => entry.slice(3))
  .filter((file) => file !== "CHANGELOG.md");
if (dirty.length) fail(`有未提交的改动，先提交或还原：\n  ${dirty.join("\n  ")}`);
step("工作区干净（CHANGELOG.md 除外）");

function resolveReleaseRemote() {
  if (explicitRemote) {
    const url = tryRun("git", ["remote", "get-url", explicitRemote]);
    if (!url.ok) fail(`指定的远端 ${explicitRemote} 不存在`);
    return { name: explicitRemote, url: url.out };
  }
  const remotes = run("git", ["remote", "-v"])
    .split(/\r?\n/)
    .map((line) => line.match(/^(\S+)\s+(\S+)\s+\(push\)$/))
    .filter(Boolean)
    .map(([, name, url]) => ({ name, url }));
  const personal = remotes.find((entry) => /jacywallny\/CodexPlusPlus(?:\.git)?$/i.test(entry.url));
  if (personal) return personal;
  const fallback = remotes.find((entry) => entry.name === "origin") || remotes[0];
  if (!fallback) fail("未找到可用的 git 推送远端");
  return fallback;
}

const releaseRemote = resolveReleaseRemote();
if (/BigPizzaV3\/CodexPlusPlus(?:\.git)?$/i.test(releaseRemote.url) && !allowUpstreamRemote) {
  fail(`远端 ${releaseRemote.name} 指向官方上游（${releaseRemote.url}）；请配置指向个人仓的 fork 远端，或显式传入 --remote <name>`);
}
step(`发版目标远端：${releaseRemote.name}（${releaseRemote.url}）`);

// 2. 与远端同步：本地不能落后远端 main，否则推送会被拒或发出旧代码。
run("git", ["fetch", releaseRemote.name, "main", "--quiet"]);
if (!tryRun("git", ["merge-base", "--is-ancestor", `${releaseRemote.name}/main`, "HEAD"]).ok) {
  fail(`本地 main 落后于 ${releaseRemote.name}/main，先 git pull --rebase`);
}
step(`本地 main 不落后 ${releaseRemote.name}/main`);

// 3. tag 不能已存在。
if (tryRun("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`]).ok) fail(`本地已有 tag ${tag}`);
if (run("git", ["ls-remote", "--tags", releaseRemote.name, `refs/tags/${tag}`])) fail(`远端 ${releaseRemote.name} 已有 tag ${tag}`);
step(`tag ${tag} 尚未使用`);

// 4. 别的版本还有没发的草稿时先停下：多半是上次发版没走完，再升一版会跳号。
const releases = tryRun("gh", ["release", "list", "--limit", "30", "--json", "tagName,isDraft"]);
if (releases.ok) {
  const otherDrafts = JSON.parse(releases.out || "[]")
    .filter((release) => release.isDraft && release.tagName !== tag)
    .map((release) => release.tagName);
  if (otherDrafts.length) {
    fail(`还有没发布的草稿 Release：${otherDrafts.join("、")}。先发布或删除它们，或者直接发那个版本号`);
  }
  step("没有其他版本的草稿 Release");
} else {
  console.warn(`! 查不到 Release 列表（gh 不可用或未登录），跳过草稿检查：${releases.out.split("\n")[0]}`);
}

// 5. CHANGELOG.md 里要有这一版的说明，CI 会原样作为 Release 说明。
const notes = changelogSection(version);
if (!notes) fail(`CHANGELOG.md 里没有「## ${version}」这一节，先写好更新日志`);
step(`CHANGELOG.md 有 ${version} 的说明（${notes.split("\n").length} 行）`);

// 6. 版本号：应用侧各文件必须彼此一致，Cargo 工作区允许在 4 段热修版中保持同主次补丁基线以保留增量编译缓存。
const current = readVersions();
const unreadable = current.filter((entry) => !entry.version);
if (unreadable.length) fail(`读不出版本号：${unreadable.map((entry) => entry.file).join("、")}`);
const nonCargo = current.filter((entry) => !entry.cargoWorkspace);
const cargoEntries = current.filter((entry) => entry.cargoWorkspace);
const nonCargoDistinct = [...new Set(nonCargo.map((entry) => entry.version))];
if (nonCargoDistinct.length !== 1) {
  fail(`各文件版本号不一致，先手动对齐：\n  ${current.map((entry) => `${entry.file}: ${entry.version}`).join("\n  ")}`);
}
const from = nonCargoDistinct[0];
const cargoDistinct = [...new Set(cargoEntries.map((entry) => entry.version))];
const cargoAligned =
  cargoDistinct.length === 1 &&
  (cargoDistinct[0] === from ||
    (/^\d+\.\d+\.\d+\+[1-9]\d*$/.test(from) && cargoBaseVersion(cargoDistinct[0]) === cargoBaseVersion(from)));
if (!cargoAligned) {
  fail(`Cargo 与应用版本号基线不一致，先手动对齐：\n  ${current.map((entry) => `${entry.file}: ${entry.version}`).join("\n  ")}`);
}
if (isVersionRegression(version, from)) {
  fail(`新版本 ${version} 比当前 ${windowsReleaseVersion(from)} 还旧`);
}

const changedFiles = [];
if (current.every((entry) => versionMatchesEntry(entry, entry.version, packageVersion))) {
  step(`版本号已经是 ${version}，跳过改号`);
} else {
  for (const entry of VERSION_FILES) {
    const { file, cargoWorkspace, bump, read } = entry;
    const before = readText(file);
    const entryFrom = read(before);
    let targetTo = packageVersion;
    if (cargoWorkspace && isFourPartRelease) {
      if (cargoBaseVersion(entryFrom) === cargoBaseVersion(packageVersion)) {
        continue;
      }
      targetTo = cargoBaseVersion(packageVersion);
    } else if (entryFrom === targetTo) {
      continue;
    }
    const after = bump(before, entryFrom, targetTo);
    if (read(after) !== targetTo) fail(`改 ${file} 的版本号失败，检查文件格式`);
    if (!dryRun) writeFileSync(path.join(root, file), after);
    changedFiles.push(file);
  }
  step(`版本号 ${from} → ${packageVersion}（发布标签 ${tag}）：${changedFiles.length} 个文件（Cargo 增量基线保持不变）`);
}

const changelogDirty = run("git", ["status", "--porcelain", "--untracked-files=no", "--", "CHANGELOG.md"]) !== "";
const toCommit = [...changedFiles, ...(changelogDirty ? ["CHANGELOG.md"] : [])];

if (dryRun) {
  console.log(`\n[dry-run] 将提交：${toCommit.length ? toCommit.join("、") : "（无改动）"}`);
  if (isFourPartRelease && !pushTagFlag) {
    console.log(`[dry-run] 4 段个人版本将仅推送 main 到 ${releaseRemote.name}（不直推 tag，以遵守 windows_build_run_id 门禁）`);
  } else {
    console.log(`[dry-run] 将创建并推送 tag ${tag} 到 ${releaseRemote.name}，CI 随后建草稿 Release、构建附件、自动发布`);
  }
  console.log(`\n—— Release 说明预览 ——\n${notes}`);
  process.exit(0);
}

// 7. 提交并推送；4 段个人版默认不直推 tag，先走 pr-build.yml 验证后再传 windows_build_run_id 发布。
if (toCommit.length) {
  run("git", ["add", "--", ...toCommit]);
  run("git", ["commit", "-m", `release: ${tag}`], { stdio: ["ignore", "pipe", "inherit"] });
  step(`已提交 release: ${tag}`);
}

const slugMatch = releaseRemote.url.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i);
const slug = slugMatch ? slugMatch[1] : "jacywallny/CodexPlusPlus";
const isPersonalFork = slug.toLowerCase() === "jacywallny/codexplusplus";

if ((isFourPartRelease || isPersonalFork) && !pushTagFlag) {
  execFileSync("git", ["push", releaseRemote.name, "HEAD:refs/heads/main"], { cwd: root, stdio: "inherit" });
  console.log(`\n✓ 已推送 ${tag} 版本号提交到 ${releaseRemote.name}/main（按个人版门禁未直推 tag）。`);
  if (isPersonalFork) {
    console.log("  1. node scripts/jacy-dev.mjs build --pull（或 node scripts/confirm-windows-hybrid.mjs --start-jacy）");
    console.log("  2. 完成本机隔离验收。需要提前全量验证时用 node scripts/jacy-dev.mjs verify，发布时会自动核验和复用记录。");
    console.log(`  3. 仅在获准发布该版本后执行：node scripts/jacy-dev.mjs release ${tag}`);
    process.exit(0);
  }
  console.log(`  1. gh workflow run pr-build.yml --repo ${slug} --ref main -f platform=windows`);
  console.log("  2. 按 docs/windows-cloud-build.md 执行本机隔离验收，等待完整运行成功。");
  console.log(`  3. gh workflow run release-assets.yml --repo ${slug} --ref main -f tag=${tag} -f platform=windows -f publish=true -f windows_build_run_id=<RUN_ID> -f accepted_exe=<ATTEMPT:SHA256>`);
  process.exit(0);
}

run("git", ["tag", "-a", tag, "-m", `Codex++ ${tag}`]);
step(`已打 tag ${tag} → ${run("git", ["rev-parse", "--short", "HEAD"])}`);
execFileSync("git", ["push", "--atomic", releaseRemote.name, "HEAD:refs/heads/main", `refs/tags/${tag}`], { cwd: root, stdio: "inherit" });

console.log(`\n✓ 已推送 ${tag} 到 ${releaseRemote.name}。CI 会建草稿 Release → 构建附件 → 附件齐了自动发布（约 10 分钟）：`);
console.log(`  https://github.com/${slug}/actions/workflows/release-assets.yml`);
