// The original files live on JACY. Never trust a file solely because a previous
// scp created it. A download becomes visible under its release name only after
// both its size and SHA-256 match the JACY manifest.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

function validateInputs({ transport, tag, localStage, files }) {
  if (typeof tag !== "string" || !/^v\d+\.\d+\.\d+(?:\.[1-9]\d*)?$/.test(tag) ||
      typeof localStage !== "string" || !isAbsolute(localStage) || localStage.includes("\0") ||
      typeof transport?.target !== "string" || !/^(?:[\w.-]+@)?[\w][\w.-]*$/.test(transport.target) ||
      transport.target.startsWith("-") || !Array.isArray(transport.commonArgs) ||
      !transport.commonArgs.every(arg => typeof arg === "string" && !/[\0\r\n]/.test(arg))) {
    throw new Error("上传缓存目录、版本或传输目标无效");
  }
  const base = "CodexPlusPlus-" + tag.slice(1) + "-windows-x64";
  const allowed = new Set([base + ".zip", base + "-setup.exe", "build-info.json"]);
  if (!Array.isArray(files) || !files.length || files.length > allowed.size) {
    throw new Error("上传缓存需要一至三个原始附件");
  }
  return files.map(file => {
    if (!allowed.delete(file?.name) || !Number.isSafeInteger(file.size) || file.size < 1 ||
        typeof file.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(file.digest)) {
      throw new Error("附件清单有误，拒绝下载");
    }
    return { name: file.name, size: file.size, digest: file.digest };
  });
}

function download({ transport, source, stage, temp }) {
  const args = [...transport.commonArgs, "-q", "-o", "BatchMode=yes", "-o", "ServerAliveInterval=12",
    "-o", "ServerAliveCountMax=8", transport.target + ":" + source, "./" + temp];
  return new Promise((ok, fail) => {
    const child = spawn("scp", args, {
      cwd: stage, windowsHide: true, stdio: "ignore", timeout: 10 * 60_000,
    });
    child.once("error", () => fail(new Error("无法启动附件传输")));
    child.once("close", code => code === 0 ? ok() : fail(new Error("附件传输中断，保留原文件")));
  });
}

async function regularFile(path) {
  try {
    const entry = await lstat(path, { bigint: true });
    if (!entry.isFile()) throw new Error("拒绝通过链接或目录读写上传缓存");
    return entry;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function sameEntry(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function matches(path, entry, file) {
  if (!entry || entry.size !== BigInt(file.size)) return false;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (!sameEntry(entry, await regularFile(path))) throw new Error("缓存文件校验期间发生变化");
  return file.digest === "sha256:" + hash.digest("hex");
}

export async function cacheAssets({ transport, tag, localStage, files }, copy = download) {
  const plan = validateInputs({ transport, tag, localStage, files });
  const stage = resolve(localStage);
  await mkdir(stage, { recursive: true });
  if (!(await lstat(stage)).isDirectory()) throw new Error("上传缓存目录不能是链接");
  const results = { reused: [], downloaded: [], backups: [] };
  const pending = [];
  // Reject invalid entries before any data is pulled.
  for (const file of plan) {
    const path = join(stage, file.name);
    const entry = await regularFile(path);
    if (await matches(path, entry, file)) results.reused.push(file.name);
    else pending.push({ file, path, entry });
  }

  for (const { file, path, entry } of pending) {
    const temp = ".jacy-asset-" + randomUUID() + ".part";
    const partial = join(stage, temp);
    const handle = await open(partial, "wx", 0o600);
    await handle.close();
    try {
      await copy({ transport, source: "E:/codexpp-preflight/release/" + tag + "/" + file.name, stage, temp });
      if (!await matches(partial, await regularFile(partial), file)) {
        throw new Error("下载的附件与 JACY 校验值不一致：" + file.name);
      }
      const current = await regularFile(path);
      if (entry && !sameEntry(entry, current) || !entry && current) {
        throw new Error("下载期间本地同名文件发生变化，停止归位：" + file.name);
      }
      let backup;
      if (entry) {
        backup = file.name + ".backup-" + randomUUID();
        if (await regularFile(join(stage, backup))) throw new Error("备份名称冲突");
        await rename(path, join(stage, backup));
        results.backups.push(backup);
      }
      try {
        // An atomic, no-replace link also protects a file concurrently placed by
        // another process after the preflight. The temporary name is ours alone.
        await link(partial, path);
      } catch (error) {
        if (backup) {
          await link(join(stage, backup), path).catch(() => {});
          throw new Error("附件归位失败，原件已保留在 " + backup, { cause: error });
        }
        throw error;
      }
      results.downloaded.push(file.name);
    } finally {
      await unlink(partial).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
  }
  return results;
}
