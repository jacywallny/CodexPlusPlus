import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function pwsh(script) {
  return "pwsh -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand " + Buffer.from(script, "utf16le").toString("base64");
}

// 构建期间允许长时间无输出。只为本次连接补上心跳，不改动用户的 OpenSSH 配置。
function connectionArgs(transport) {
  const args = [...transport.commonArgs];
  for (const [key, value] of [["BatchMode", "yes"], ["ServerAliveInterval", "15"], ["ServerAliveCountMax", "4"]]) {
    if (!args.some(arg => arg.replace(/^-o/i, "").toLowerCase().startsWith(key.toLowerCase() + "="))) {
      args.push("-o", key + "=" + value);
    }
  }
  return args;
}

// 不缓存完整编译日志，也不把异常内容、命令行或远端输出原样带入发布记录。
// 只接受完整独立行。丢弃超长行时要把它的尾部一并跳过。
function lines(stream, receive) {
  let pending = "";
  let skip = false;
  stream.setEncoding("utf8");
  stream.on("data", chunk => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf("\n", start);
      const part = chunk.slice(start, end === -1 ? undefined : end);
      skip ||= pending.length + part.length > 4096;
      if (!skip) pending += part;
      if (end === -1) return;
      if (!skip) receive(pending.replace(/\r$/, ""));
      pending = "";
      skip = false;
      start = end + 1;
    }
  });
  stream.once("end", () => {
    if (pending && !skip) receive(pending.replace(/\r$/, ""));
  });
}

function execute(spawnChild, command, args, receive) {
  return new Promise((resolve, reject) => {
    let child;
    const failure = new Error(`JACY ${command} 启动或通信失败`);
    try {
      child = spawnChild(command, args, {
        windowsHide: true,
        stdio: ["ignore", receive ? "pipe" : "ignore", "ignore"],
        ...(receive ? {} : { timeout: 60000 }),
      });
    } catch {
      reject(failure);
      return;
    }
    let failed = false;
    child.once("error", () => { failed = true; });
    if (receive) {
      child.stdout.once("error", () => { failed = true; });
      lines(child.stdout, receive);
    }
    // exit 还可能有尾部输出。close 之后再核对打包回执。
    child.once("close", code => {
      if (failed) reject(failure);
      else if (code !== 0) reject(new Error(`JACY ${command} 失败 (exit ${code ?? "signal"})`));
      else resolve();
    });
  });
}

// onZipReady 同步通知调用方启动后续工作。调用方持有并收尾上传任务。
export async function runPackStream({ transport, script, onZipReady }, spawnChild = spawn) {
  if (!transport?.target || /^-|[\s\0]/.test(transport.target) || !Array.isArray(transport.commonArgs) ||
      typeof script !== "string" || !script.trim() || (onZipReady != null && typeof onZipReady !== "function")) {
    throw new Error("JACY 打包参数无效");
  }
  const args = connectionArgs(transport);
  const name = "jacy-pack-" + randomUUID() + ".ps1";
  const local = join(tmpdir(), name);
  const remote = "E:/codexpp-preflight/" + name;
  const cleanup = `if (Test-Path -LiteralPath '${remote}') { Remove-Item -LiteralPath '${remote}' -Force -ErrorAction Stop }`;
  const run = `$ErrorActionPreference = 'Stop'; $global:LASTEXITCODE = 0
try { & '${remote}'; $result = $LASTEXITCODE } finally { ${cleanup} }
exit $result`;
  let exeHash = null;
  let zipHash = null;
  let problem;
  let stage = "上传打包脚本";
  const running = new Set();
  function receive(line) {
    if (problem) return;
    const started = /^\[jacy-dev\] 启动 (preflight|rust|frontend|build|releaseTests)$/.exec(line);
    const finished = /^\[jacy-dev\] (preflight|rust|frontend|build|releaseTests) (?:完成 \d+ ms|复用全量通过记录 [0-9a-f]{9})$/.exec(line);
    if (started || finished) {
      if (started) running.add(started[1]);
      else running.delete(finished[1]);
      stage = running.size ? "正在执行 " + [...running].join("、") : "已完成 " + finished[1];
      console.error(line);
      return;
    }
    if (/^JACY_TIMING frontend=\d+(?:\.\d+)?s, parallel=\d+(?:\.\d+)?s, cargo-release=\d+(?:\.\d+)?s, pack=\d+(?:\.\d+)?s, total=\d+(?:\.\d+)?s$/.test(line)) {
      stage = "打包收尾";
      console.error(line);
      return;
    }
    if (!/^JACY_(?:ZIP_READY|RELEASE_PACKAGED)=/.test(line)) return;
    const marker = /^JACY_(ZIP_READY|RELEASE_PACKAGED)=([0-9a-f]{64})$/.exec(line);
    if (!marker || exeHash || (marker[1] === "ZIP_READY" && zipHash)) {
      problem = new Error("JACY 打包回执格式、顺序或数量异常");
    } else if (marker[1] === "ZIP_READY") {
      zipHash = marker[2];
      stage = "ZIP 已完成，等待安装包和打包回执";
      try { onZipReady?.(zipHash); } catch { problem = new Error("JACY ZIP 就绪回调失败"); }
    } else {
      exeHash = marker[2];
      stage = "已收到打包回执，等待远端退出";
    }
  }

  // 即便脚本较短，也只在 ssh 命令里引用临时文件，不传入构建脚本正文。
  let uploaded = false;
  try {
    const file = await open(local, "wx", 0o600);
    try {
      try { await file.writeFile("\uFEFF" + script + "\n", "utf8"); }
      finally { await file.close(); }
      uploaded = true; // SCP 失败也可能留下未写完的远端文件。
      await execute(spawnChild, "scp", [...args, "-q", local, transport.target + ":" + remote]);
    } finally {
      await unlink(local);
    }
    stage = "远端环境检查及前端准备";
    await execute(spawnChild, "ssh", [...args, transport.target, pwsh(run)], receive);
  } catch (error) {
    if (uploaded) {
      // 断线时不能依赖远端 finally 一定执行。只重试清理，不重跑构建。
      try {
        await execute(spawnChild, "ssh", [...args, transport.target, pwsh("$ErrorActionPreference = 'Stop'; " + cleanup)]);
      } catch {
        throw new Error(`JACY 打包失败（${stage}），无法确认临时脚本已清理 ${remote}`);
      }
    }
    throw new Error(`${error.message}（${stage}）`);
  }
  if (problem) throw problem;
  if (!exeHash) throw new Error("JACY 未返回 JACY_RELEASE_PACKAGED");
  if (onZipReady && !zipHash) throw new Error("JACY 未返回 JACY_ZIP_READY");
  return { exeHash, zipHash };
}
