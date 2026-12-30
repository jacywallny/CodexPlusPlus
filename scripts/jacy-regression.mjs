// JACY 的失败清单只用于调整测试顺序，不代表通过记录。
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

const maxNames = 256;
const validName = name => typeof name === "string" && /^[A-Za-z0-9_][A-Za-z0-9_:]{0,511}$/.test(name);
const validHead = head => typeof head === "string" && /^[a-f0-9]{40}$/.test(head);

export function failureName(line) {
  const match = stripVTControlCharacters(line).match(
    /^\s*(?:FAIL|ABORT|TIMEOUT|EXECFAIL|LEAK-FAIL)\s+\[[^\]]+\]\s+\(\s*\d+\/\d+\)\s+\S+\s+(\S+)\s*$/,
  );
  return validName(match?.[1]) ? match[1] : null;
}

export function previousFailures(record, { head, toolchain, isAncestor, now = Date.now() }) {
  if (record?.schema !== 1 || !validHead(record.commit) || record.toolchain !== toolchain ||
      !Number.isSafeInteger(record.time) || now < record.time || now - record.time > 24 * 3600_000 ||
      !Array.isArray(record.names) || record.names.length > maxNames || !record.names.every(validName)) return [];
  if (record.commit !== head && !isAncestor(record.commit, head)) return [];
  return [...new Set(record.names)];
}

// 回归和全量共用本轮生成的工作区测试程序。绝不跨进程读取旧的二进制清单。
export function regressionPlan({ target, names, quiet = false }) {
  const file = join(target, "jacy-tests-" + randomUUID() + ".json");
  const list = ["nextest", "list", "--workspace", "--locked", "--profile", "jacy-ci",
    "--list-type", "binaries-only", "--message-format", "json"];
  const run = ["nextest", "run", "--profile", "jacy-ci", "--binaries-metadata", file];
  // Windows 命令行有长度上限。分批传参，不把用例名插入 shell 或 filterset。
  const groups = [];
  let size = 0;
  for (const name of names) {
    if (!validName(name)) throw new Error("无效的回归用例名");
    if (!groups.length || size + name.length + 1 > 16000) {
      groups.push([]);
      size = 0;
    }
    groups.at(-1).push(name);
    size += name.length + 1;
  }
  return {
    file, list,
    // 某个名字可能已移除。空匹配只允许在预检出现，后面的完整执行仍然必须通过。
    retry: groups.map(group => [...run, "--fail-fast", "--no-tests=pass", "--", "--exact", ...group]),
    full: [...run, "--no-tests=fail", ...(quiet ? ["--status-level", "fail"] : [])],
  };
}

export function rustRegression({ target, head, toolchain, history, isAncestor, quiet, cargo, log = console.log }) {
  const names = previousFailures(history.get(), { head, toolchain, isAncestor });
  const plan = names.length ? regressionPlan({ target, names, quiet }) : null;
  const failed = new Set();
  // SSH 意外断开时也保留已经报告的失败。清单不保存测试输出和调用参数。
  function observe(line) {
    const name = failureName(line);
    if (!name || failed.has(name) || failed.size >= maxNames) return;
    failed.add(name);
    history.set({ schema: 1, commit: head, toolchain, time: Date.now(), names: [...failed] });
  }
  return {
    preflight: plan && (async () => {
      log("[jacy-dev] 优先回归上次失败的 " + names.length + " 个用例名");
      await cargo(plan.list, { stdoutFile: plan.file });
      for (const args of plan.retry) await cargo(args);
    }),
    async full(args, overlap) {
      await cargo(plan?.full ?? args, { observe, overlap });
      if (plan || failed.size) history.set(null);
    },
    dispose() {
      if (plan) rmSync(plan.file, { force: true });
    },
  };
}

// 与正式构建共用 target/release。测试程序和普通应用二进制不能相互替换。
export const releaseLibArgs = ["test", "--release", "--locked", "-p", "codex-plus-core", "--lib"];

export function verifyOptions(flags) {
  const tests = new Set();
  for (const flag of flags) {
    if (["--build", "--pull", "--fresh-tests", "--warm-release-tests"].includes(flag)) continue;
    const name = flag.startsWith("--release-test=") && flag.slice("--release-test=".length);
    if (!validName(name)) throw new Error("无效的 verify 参数 " + flag);
    tests.add(name);
  }
  const filters = [...tests];
  return { build: flags.includes("--build") || flags.includes("--pull"),
    warm: flags.includes("--warm-release-tests") || filters.length > 0, filters };
}

export async function runReleaseLib(filters, cargo) {
  if (!filters.length) return cargo([...releaseLibArgs, "--no-run"]);
  const missing = new Set(filters);
  await cargo([...releaseLibArgs, "--", ...filters], {
    observe(line) {
      const name = stripVTControlCharacters(line).match(/^test (\S+) \.\.\. ok\s*$/)?.[1];
      if (name) for (const filter of missing) if (name.includes(filter)) missing.delete(filter);
    },
  });
  if (missing.size) throw new Error("Release 专项没有通过的匹配用例 " + [...missing].join(", "));
}
