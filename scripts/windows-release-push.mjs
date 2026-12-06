// 个人 Windows 版：把已验证的提交快进到 fork/main，默认只做远端预检和 dry-run。
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { root } from "./release-meta.mjs";

const forkUrl = "https://github.com/jacywallny/CodexPlusPlus.git";
const mainRef = "refs/heads/main";
const proxy = "http://127.0.0.1:7897";
const sha = /^[0-9a-f]{40}$/;
const connectionError =
  /Recv failure:|Send failure:|empty reply from server|failed to connect|could not (?:resolve (?:host|proxy)|connect)|connection (?:was )?(?:reset|refused|closed|timed out)|operation timed out|network is unreachable|TLS connection was non-properly terminated|SSL_ERROR_SYSCALL/i;

function git(args, options) {
  const env = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  if (options.useProxy) {
    // 只在这个 Git 进程中取消代理绕过。
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "no_proxy") delete env[key];
    }
  }
  return spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env,
    timeout: options.timeout,
    windowsHide: true,
  });
}

function requireSuccess(result, stage) {
  if (result.status === 0 && !result.error) return result.stdout.trim();
  const detail = result.stderr?.trim() || result.stdout?.trim() || result.error?.message;
  throw new Error(`${stage}失败（${result.error?.code || result.signal || result.status}）${detail ? `\n${detail}` : ""}`);
}

function isConnectionError(result) {
  return result.error?.code === "ETIMEDOUT" ||
    (result.status !== 0 && connectionError.test(result.stderr || ""));
}

export function updatePersonalMain(expectedMain, commit, { apply = false, runGit = git, output = console } = {}) {
  if (!sha.test(expectedMain) || !sha.test(commit)) {
    throw new Error("用法：node scripts/windows-release-push.mjs <已确认的远端 main SHA> <已验证的提交 SHA> [--dry-run|--apply]");
  }

  const pushUrl = requireSuccess(runGit(["remote", "get-url", "--push", "--all", "fork"], {}), "读取 fork 推送地址");
  if (pushUrl !== forkUrl) throw new Error("fork 必须只配置个人仓库的 HTTPS 推送地址");
  requireSuccess(runGit(["merge-base", "--is-ancestor", expectedMain, commit], {}), "本地快进校验");

  let useProxy = false;
  const remoteGit = (args, timeout) => runGit([
    "-c", "http.version=HTTP/1.1",
    ...(useProxy ? ["-c", `http.${forkUrl}.proxy=${proxy}`] : []),
    ...args,
  ], { useProxy, timeout });

  // 整次预检只允许一次代理回退，成功后后面的 Git 命令沿用该路线。
  const checkRemote = (stage, args) => {
    const first = remoteGit(args, 20_000);
    if (useProxy || !isConnectionError(first)) return requireSuccess(first, stage);

    output.warn(`${stage}遇到连接错误，临时使用 ${proxy} 重试一次。\n${first.stderr?.trim() || first.error?.message || ""}`);
    useProxy = true;
    return requireSuccess(remoteGit(args, 20_000), `${stage}代理重试`);
  };
  const readMainArgs = ["ls-remote", "--exit-code", forkUrl, mainRef];
  const readMain = () => {
    const [readSha, ref] = checkRemote("读取远端 main", readMainArgs).split("\t");
    if (!sha.test(readSha) || ref !== mainRef) throw new Error("远端未返回唯一的 main 提交");
    return readSha;
  };

  const currentMain = readMain();
  if (currentMain !== expectedMain) {
    throw new Error(`远端 main 已变化，停止发布。预期 ${expectedMain}，实际 ${currentMain}`);
  }
  output.log(`远端 main 预检通过：${currentMain}`);

  const refspec = `${commit}:${mainRef}`;
  checkRemote("Git 推送 dry-run", ["push", "--dry-run", "--no-follow-tags", forkUrl, refspec]);
  output.log(`Git 推送 dry-run 通过：${commit} → fork/main`);
  if (!apply) return;

  // 正式推送失败可能是远端已接收而响应丢失。只查询结果，不自动重发。
  const pushed = remoteGit(["push", "--no-follow-tags", forkUrl, refspec], undefined);
  if (pushed.status !== 0 || pushed.error) {
    try {
      requireSuccess(pushed, "正式推送");
    } catch (error) {
      output.error(error.message);
    }
  }
  const actual = readMain();
  if (actual !== commit) throw new Error(`远端 main 未指向目标 ${commit}，实际 ${actual}`);
  output.log(`已核验远端 main：${actual}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [expectedMain, commit, mode, ...extra] = process.argv.slice(2);
    if (extra.length || ![undefined, "--dry-run", "--apply"].includes(mode)) {
      throw new Error("选项只支持 --dry-run 或 --apply");
    }
    updatePersonalMain(expectedMain, commit, { apply: mode === "--apply" });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
