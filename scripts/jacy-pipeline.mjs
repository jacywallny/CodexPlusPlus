// JACY 物理机上的验证和编译。这里没有 GitHub 凭据操作、打包或发布入口。
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { VERSION_FILES, cargoBaseVersion } from "./release-meta.mjs";
import { runReleaseLib, rustRegression, verifyOptions } from "./jacy-regression.mjs";

const manager = "apps/codex-plus-manager";
const versionFiles = VERSION_FILES.filter(entry => !entry.cargoWorkspace);
const maxAge = 24 * 60 * 60 * 1000;
const hash = data => createHash("sha256").update(data).digest("hex");
const read = path => readFileSync(path, "utf8");
const command = (exe, ...args) => execFileSync(exe, args, {
  windowsHide: true, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
});
const git = (...args) => command("git", ...args);

export const releaseBuildArgs = ["build", "--release", "--locked", "-p", "codex-plus-manager", "--bin", "codex-plus-plus"];

export function assertCheckout(head, runGit = git) {
  if (!/^[0-9a-f]{40}$/.test(head) || runGit("rev-parse", "HEAD").trim() !== head ||
      runGit("status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none").trim()) {
    throw new Error("JACY 工作区有额外文件、未提交修改或提交号不符，停止验证和发布");
  }
}

// 不按文件名忽略整个 package-lock / shim。只有发布脚本能逐字节重现的版本变动可复用。
export function sameInputs(before, head, runGit = git) {
  if (!/^[0-9a-f]{40}$/.test(before) || !/^[0-9a-f]{40}$/.test(head)) return false;
  if (before === head) return true;
  try {
    runGit("merge-base", "--is-ancestor", before, head);
    const changes = runGit("diff", "--name-only", "--no-renames", "-z", before, head, "--").split("\0")
      .filter(file => file && file !== "CHANGELOG.md");
    if (!changes.length) return true;
    if (changes.length !== versionFiles.length || !versionFiles.every(v => changes.includes(v.file))) return false;
    let from, to;
    for (const entry of versionFiles) {
      const previous = runGit("show", before + ":" + entry.file);
      const current = runGit("show", head + ":" + entry.file);
      from ??= entry.read(previous);
      to ??= entry.read(current);
      if (!from || !to || from === to || cargoBaseVersion(from) !== cargoBaseVersion(to) ||
          !/^\d+\.\d+\.\d+\+[1-9]\d*$/.test(to) ||
          entry.read(previous) !== from || entry.read(current) !== to ||
          entry.bump(previous, from, to) !== current) return false;
    }
    return true;
  } catch {
    return false; // 老提交不可读或历史不相连时正常回归
  }
}

export function isReusable(record, { stage, head, toolchain, now = Date.now() }, compare = sameInputs) {
  return record?.schema === 1 && record.stage === stage && record.passed === true &&
    record.scope === "full" && record.toolchain === toolchain && Number.isSafeInteger(record.finished) &&
    now >= record.finished && now - record.finished <= maxAge && compare(record.commit, head);
}

function readRecord(path) {
  try { return JSON.parse(read(path)); } catch { return null; }
}

function save(path, value) {
  const pending = path + "." + randomUUID() + ".tmp";
  writeFileSync(pending, JSON.stringify(value), { flag: "wx" });
  renameSync(pending, path);
}

export function run(exe, args, cwd = ".", env = process.env, { observe, stdoutFile } = {}) {
  return new Promise((ok, fail) => {
    const fd = stdoutFile ? openSync(stdoutFile, "wx") : undefined;
    const output = observe ? "pipe" : "inherit";
    let child, observerError;
    try {
      child = spawn(exe, args, { cwd, stdio: ["inherit", fd ?? output, output], windowsHide: true, env });
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    if (observe) {
      for (const stream of ["stdout", "stderr"]) {
        child[stream].pipe(process[stream], { end: false });
        createInterface({ input: child[stream], crlfDelay: Infinity }).on("line", line => {
          try { observe(line); } catch (error) { observerError ??= error; }
        });
      }
    }
    child.once("error", fail);
    child.once("close", (code, signal) => {
      if (code !== 0) fail(new Error([exe, ...args].join(" ") + " failed (" + (signal || code) + ")"));
      else if (observerError) fail(observerError);
      else ok();
    });
  });
}

export function rustCommands(nextest, packages = [], quiet = false) {
  const targets = packages.length ? packages.flatMap(pkg => ["-p", pkg]) : ["--workspace"];
  if (nextest) return [["nextest", "run", "--profile", "jacy-ci", ...targets, "--locked",
    ...(quiet ? ["--status-level", "fail"] : [])]];
  const data = ["test", "--locked", "-p", "codex-plus-data", "--", "--test-threads=1"];
  return packages.length
    ? packages.map(pkg => pkg === "codex-plus-data" ? data : ["test", "--locked", "-p", pkg])
    : [["test", "--workspace", "--locked", "--exclude", "codex-plus-data"], data];
}

// 只接受无筛选的 JACY 全量命令。单包、过滤器、分片或未知参数不产生可复用记录。
export function isFullJacyTest(args) {
  const rest = [...args];
  for (const group of [["--profile", "jacy-ci"], ["--workspace"], ["--status-level", "fail"]]) {
    const i = rest.indexOf(group[0]);
    if (i < 0 && group[0] === "--status-level") continue;
    if (i < 0 || !group.every((value, offset) => rest[i + offset] === value)) return false;
    rest.splice(i, group.length);
  }
  return rest.length === 0;
}

// 并行任务先全部收尾，任一出错都不交付结果。计时为各自墙钟时间，不做相加。
export async function runStages({ mode, head, toolchain, records, fresh, packages = [], tasks, verify = {},
  check, compare = sameInputs, log = console.log }) {
  if (!["rust", "verify", "release"].includes(mode)) throw new Error("Unknown validation mode");
  const stages = mode === "rust" ? ["rust"] : ["frontend", "rust"];
  const results = {};
  const pending = [];
  check();
  for (const stage of stages) {
    const original = records.get(stage);
    const full = stage !== "rust" || packages.length === 0;
    if (full && !fresh && isReusable(original, { head, stage, toolchain }, compare)) {
      log("[jacy-dev] " + stage + " 复用全量通过记录 " + original.commit.slice(0, 9));
      results[stage] = { reused: true, testedCommit: original.commit, finished: original.finished, ms: 0 };
    } else {
      // 复测中断也不能继续使用这次复测前的绿灯。
      records.set(stage, { passed: false });
      pending.push(stage);
    }
  }
  if (mode === "release" || (mode === "verify" && verify.build)) pending.push("build");
  const warm = mode === "verify" && verify.warm;
  async function execute(stage, overlap) {
    const started = performance.now();
    log("[jacy-dev] 启动 " + stage);
    await tasks[stage](overlap);
    const ms = Math.round(performance.now() - started);
    log("[jacy-dev] " + stage + " 完成 " + ms + " ms");
    results[stage] = { reused: false, testedCommit: head, finished: Date.now(), ms };
  }
  if (pending.includes("rust") && tasks.preflight) {
    await execute("preflight", false);
    check();
  }
  // release 目录只有一个 Cargo 锁。专项可以与调试回归重叠，不能和 EXE 同时争锁。
  if (warm && !pending.includes("build")) pending.push("releaseTests");
  const overlap = pending.includes("rust") && (pending.includes("build") || !!warm);
  let failed = false;
  const jobs = pending.map(async stage => {
    try {
      await execute(stage, overlap);
      if (warm && stage === "build" && !failed) await execute("releaseTests", overlap);
    } catch (error) {
      failed = true;
      throw error;
    }
  });
  const failures = (await Promise.allSettled(jobs)).filter(r => r.status === "rejected")
    .map(r => String(r.reason));
  // 所有子进程收尾后统一复查提交。即使另一阶段失败，仍可保存完整跑完的阶段。
  // 工作区漂移时两份结果都不可信，先前失效的回执继续保持失效。
  try { check(); } catch (error) {
    throw new Error([...failures, String(error)].join("\n"), { cause: error });
  }
  for (const stage of stages) {
    const result = results[stage];
    if (!result || result.reused || (stage === "rust" && packages.length)) continue;
    try {
      records.set(stage, { schema: 1, stage, scope: "full", passed: true, commit: head,
        toolchain, finished: result.finished });
      if (failures.length) log("[jacy-dev] 已保留 " + stage + " 全量通过记录 " + head.slice(0, 9));
    } catch (error) {
      failures.push(stage + " 回执写入失败 " + String(error));
    }
  }
  // 独立回执只能用于下次复验，任何失败仍须阻止本次生成成功凭据、打包和上传。
  if (failures.length) throw new Error(failures.join("\n"));
  return results;
}

const npmArgs = script => ["-NoProfile", "-NonInteractive", "-Command",
  "$ErrorActionPreference = 'Stop'; " + script + "; exit $LASTEXITCODE"];
const npmRun = script => run("pwsh", npmArgs("npm " + script), manager);

function environmentKey(nextestVersion) {
  const env = process.env;
  const config = ["config", "config.toml"].map(name => join(env.CARGO_HOME, name));
  const installed = join(manager, "node_modules", ".package-lock.json");
  return hash(JSON.stringify([
    process.platform, process.arch, process.version, command("pwsh", ...npmArgs("npm --version")).trim(),
    command("rustc", "-vV"), command("cargo", "-V"), nextestVersion,
    env.RUSTFLAGS, env.CARGO_ENCODED_RUSTFLAGS, env.CARGO_BUILD_TARGET, env.RUSTUP_TOOLCHAIN,
    env.NODE_OPTIONS, env.NODE_ENV, env.CI, env.RUST_TEST_THREADS, env.CARGO_PROFILE_TEST_OPT_LEVEL,
    ...[...config, installed].map(file => existsSync(file) ? hash(readFileSync(file)) : null),
  ]));
}

async function main() {
  const [mode, head, ...flags] = process.argv.slice(2);
  const target = process.env.CARGO_TARGET_DIR;
  if (!target || !process.env.CARGO_HOME || !["verify", "release", "rust", "warm"].includes(mode)) {
    throw new Error("请通过 jacy-dev.mjs 在 JACY 工作目录运行");
  }
  mkdirSync(target, { recursive: true });
  const check = () => assertCheckout(head);
  if (mode === "warm") {
    check();
    await runReleaseLib([], args => run("cargo", args));
    check();
    return;
  }
  const verify = mode === "verify" ? verifyOptions(flags.filter(f => !f.startsWith("--run-id="))) : {};
  let nextest;
  if (!flags.includes("--cargo-test")) {
    const found = command("pwsh", "-NoProfile", "-NonInteractive", "-Command",
      "[bool](Get-Command cargo-nextest -ErrorAction SilentlyContinue)").trim();
    if (found === "True") nextest = command("cargo", "nextest", "--version").trim();
  }
  const runId = flags.find(f => f.startsWith("--run-id="))?.slice(9);
  if ((mode === "release" || verify.build) && !runId) throw new Error("Missing build run ID");
  const packages = flags.filter(f => f.startsWith("--package=")).map(f => f.slice(10));
  const stageFile = stage => join(target, "jacy-tested-" + stage + ".json");
  const records = {
    get: stage => readRecord(stageFile(stage)),
    set: (stage, value) => save(stageFile(stage), value),
  };
  const toolchain = environmentKey(nextest);
  const compared = new Map();
  const compare = before => {
    if (!compared.has(before)) compared.set(before, sameInputs(before, head));
    return compared.get(before);
  };
  const options = { mode, head, toolchain, records, packages, check, compare,
    fresh: mode === "rust" || flags.includes("--fresh-tests") || flags.includes("--cargo-test") };
  // JACY 的测试编译和正式编译共享内存，重叠时限制并发，保留更严格的用户设置。
  const jobs = Math.min(4, Number(process.env.CARGO_BUILD_JOBS) || 4);
  const cargoEnv = overlap => overlap ? { ...process.env, CARGO_BUILD_JOBS: String(jobs) } : process.env;
  const cargo = (args, opts) => run("cargo", args, ".", cargoEnv(opts?.overlap), opts);
  const quiet = flags.includes("--quiet-tests");
  const failures = join(target, "jacy-failed-rust.json");
  const regression = nextest && !packages.length ? rustRegression({
    head, target, toolchain, quiet, cargo,
    history: { get: () => readRecord(failures), set: record => save(failures, record) },
    isAncestor(before, after) {
      try { git("merge-base", "--is-ancestor", before, after); return true; } catch { return false; }
    },
  }) : null;
  try {
    const result = await runStages({
      ...options, verify,
      tasks: {
        preflight: regression?.preflight,
        frontend: async () => {
          await npmRun("run check");
          await npmRun("test");
        },
        rust: async overlap => {
          for (const args of rustCommands(nextest, packages, quiet)) {
            if (regression) await regression.full(args, overlap);
            else await cargo(args, { overlap });
          }
        },
        build: overlap => cargo(releaseBuildArgs, { overlap }),
        releaseTests: overlap => runReleaseLib(verify.filters, (args, opts) => cargo(args, { ...opts, overlap })),
      },
    });
    if (mode === "release" || verify.build) {
      save(join(target, "jacy-" + mode + "-result.json"), { head, packages, runId, ...result });
    }
  } finally {
    regression?.dispose();
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
