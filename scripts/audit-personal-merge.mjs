// 只读比较已提交的 Git 对象。差异用于定位复核范围，不能代替行为测试。
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
const [base, from, to, candidate = "HEAD"] = process.argv.slice(2);
if (!base || !from || !to) {
  console.error("node scripts/audit-personal-merge.mjs <个人基线> <前一快照> <目标快照> [候选]");
  process.exit(2);
}
const resolve = ref => git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
const [personal, previous, target, current] = [base, from, to, candidate].map(resolve);
const roots = ["crates/", "apps/codex-plus-manager/src/", "apps/codex-plus-manager/src-tauri/", "assets/inject/"];
const paths = (...args) => git("diff", "--no-renames", "--name-only", "-z", ...args).split("\0").filter(Boolean);
const removed = ref => paths("--diff-filter=D", ref, current, "--", ...roots);
const changed = paths(previous, target);
const adjusted = new Set(paths(target, current));
const difference = (a, b) => [...new Set(a)].filter(x => !b.has(x)).sort();
function lost(path, pattern) {
  const values = ref => [...git("show", ref + ":" + path).matchAll(pattern)].map(m => m[1]);
  return difference(values(personal), new Set(values(current)));
}
const manager = "apps/codex-plus-manager/src-tauri/src/";
const missingPaths = removed(personal);
const report = {
  refs: { personal, previous, target, current },
  changedInSnapshot: changed.length,
  identicalToTarget: changed.filter(path => !adjusted.has(path)),
  reviewCombinedEdits: changed.filter(path => adjusted.has(path)),
  missingTargetPaths: removed(target),
  missingPersonalPaths: missingPaths,
  missingPersonalTestPaths: missingPaths.filter(path => /\/tests\/|\.test\./.test(path)),
  missingSettingNames: lost("crates/codex-plus-core/src/settings.rs", /^    pub (\w+):/gm),
  missingCommandRegistrations: lost(manager + "lib.rs", /^\s*(?:commands|gateway_commands)::(\w+),/gm),
  missingStartupOptions: lost(manager + "main.rs", /"(--codex-plus-[^"]+)"/g),
};
console.log(JSON.stringify(report, null, 2));
