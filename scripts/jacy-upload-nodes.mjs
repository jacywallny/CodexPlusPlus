import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("./jacy-upload-nodes.py", import.meta.url));
const allowed = new Set(["SYSTEMROOT", "WINDIR", "TEMP", "TMP", "APPDATA",
  "CODEXPP_UPLOAD_PROFILE", "CODEXPP_MIHOMO"]);

function helperEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => allowed.has(key.toUpperCase())));
}

function parseRoutes(data) {
  let info;
  try { info = JSON.parse(data); } catch { return []; }
  if (!Number.isSafeInteger(info?.total) || info.total < 1 || info.total > 80 ||
      !Number.isSafeInteger(info.live) || info.live < 1 || info.live > info.total ||
      !Array.isArray(info.routes)) return [];
  const nodes = [], ports = new Set();
  for (const item of info.routes) {
    const { node, port } = item ?? {};
    if (!Number.isSafeInteger(node) || node < 1 || node > info.total ||
        typeof port !== "string" || !/^[1-9]\d{0,4}$/.test(port) || +port > 65535 ||
        ports.has(port) || nodes.some(r => r.node === node)) continue;
    nodes.push({ host: "local", mode: "proxy", port, node });
    ports.add(port);
    if (nodes.length === Math.min(info.live, 6)) break;
  }
  if (nodes.length) {
    console.error("[jacy-dev] 隔离节点 TLS 通过 " + info.live + "/" + info.total +
      "，提供 " + nodes.length + " 个隔离候选");
  }
  return nodes;
}

function discover(child, timeout) {
  return new Promise(resolve => {
    let data = "";
    const timer = setTimeout(finish, timeout);
    function finish() {
      clearTimeout(timer);
      child.stdout.off("data", receive);
      child.off("exit", finish);
      child.off("close", finish);
      child.off("error", finish);
      child.stdout.off("error", finish);
      resolve(data.includes("\n") && data.length <= 4096 ? parseRoutes(data) : []);
    }
    function receive(chunk) {
      data += chunk;
      if (data.length > 4096 || data.includes("\n")) finish();
    }
    child.once("error", finish);
    child.once("exit", finish);
    child.once("close", finish);
    child.stdout.once("error", finish);
    child.stdout.on("data", receive);
  });
}

function waitForClose(closed, timeout) {
  let timer;
  return Promise.race([
    closed,
    new Promise(resolve => { timer = setTimeout(() => resolve(false), timeout); }),
  ]).finally(() => clearTimeout(timer));
}

// Keep the isolated core alive only while the sample and release uploads need it.
// All normal and forced shutdowns target the owned child handle, never a process name.
export async function withUploadNodes(options, run) {
  return runWithUploadNodes(options, run);
}

export async function runWithUploadNodes(options, run, {
  launch = spawn, env = process.env, platform = process.platform,
  startupMs = 60_000, graceMs = 8_000, killMs = 3_000,
} = {}) {
  const baseline = () => run({ ...options, nodes: [] });
  if (options.jacyOnly || env.CODEXPP_UPLOAD_NODES === "0" || platform !== "win32") return baseline();
  const py = env.CODEXPP_UPLOAD_PYTHON || "D:\\Python313\\python.exe";
  let child;
  try {
    child = launch(py, ["-I", "-B", helper], {
      windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env: helperEnvironment(env),
    });
  } catch {
    return baseline();
  }
  const closed = new Promise(resolve => child.once("close", () => resolve(true)));
  // Pipes may close between a liveness check and end(), including after spawn failure.
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  try {
    const nodes = await discover(child, startupMs);
    if (nodes.length && child.exitCode === null && child.signalCode === null) {
      const onExit = () => {
        nodes.length = 0;
        console.error("[jacy-dev] 隔离代理提前退出，相关上传线路已失效");
      };
      child.once("exit", onExit);
      try { return await run({ ...options, nodes }); }
      finally { child.off("exit", onExit); }
    }
  } finally {
    // On discovery timeout complete teardown BEFORE running any other route.
    child.stdin.end();
    if (!await waitForClose(closed, graceMs)) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch { /* Races with child exit are checked below. */ }
      }
      if (!await waitForClose(closed, killMs)) {
        child.stdout.destroy();
        child.stdin.destroy();
        child.unref();
        throw new Error("无法确认本次隔离代理已退出");
      }
      console.error("[jacy-dev] 已强制关闭本次隔离代理");
    }
  }
  console.error("[jacy-dev] 未发现可用隔离节点，继续实测原有线路");
  return baseline();
}
