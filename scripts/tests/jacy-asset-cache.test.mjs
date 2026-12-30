import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cacheAssets } from "../jacy-asset-cache.mjs";

const tag = "v1.2.3.4";
const base = "CodexPlusPlus-1.2.3.4-windows-x64";
const zip = base + ".zip";
const setup = base + "-setup.exe";
const info = "build-info.json";
const asset = name => ({
  name, size: Buffer.byteLength(name), digest: "sha256:" + createHash("sha256").update(name).digest("hex"),
});
const contents = (path, name) => readFile(join(path, name), "utf8");
const noNetwork = () => assert.fail("自动测试不应调用外部传输");

async function fixture(t, names = [zip]) {
  const root = await mkdtemp(join(tmpdir(), "codexpp-cache-test-"));
  t.after(async () => {
    for (const name of await readdir(root)) {
      const path = join(root, name);
      const entry = await lstat(path);
      if (entry.isDirectory()) await rmdir(path);
      else await unlink(path);
    }
    await rmdir(root);
  });
  return { transport: { target: "jacy", commonArgs: ["-o", "ConnectTimeout=8"] },
    tag, localStage: root, files: names.map(asset) };
}

async function copy({ source, stage, temp }) {
  assert.match(temp, /^\.jacy-asset-[\da-f-]+\.part$/);
  const name = source.split("/").at(-1);
  assert.equal(source, "E:/codexpp-preflight/release/" + tag + "/" + name);
  assert.equal((await lstat(join(stage, temp))).size, 0);
  await writeFile(join(stage, temp), name);
}

test("只复用大小与摘要匹配的本地附件，损坏同名文件备份后才归位", async t => {
  const options = await fixture(t, [zip, setup, info]);
  const root = options.localStage;
  const original = "x".repeat(zip.length);
  await writeFile(join(root, zip), original);
  await writeFile(join(root, info), info);
  const result = await cacheAssets(options, copy);
  assert.deepEqual(result.reused, [info]);
  assert.deepEqual(result.downloaded, [zip, setup]);
  assert.equal(result.backups.length, 1);
  assert.ok(result.backups[0].startsWith(zip + ".backup-"));
  assert.equal(await contents(root, result.backups[0]), original);
  assert.equal(await contents(root, zip), zip);
  assert.equal(await contents(root, setup), setup);
  assert.equal((await readdir(root)).length, 4);
  assert.deepEqual(await cacheAssets(options, noNetwork), {
    reused: [zip, setup, info], downloaded: [], backups: [],
  });
});

test("先验证整批清单及源路径，不允许跨版本、重复、路径穿越或非原始附件", async t => {
  const options = await fixture(t);
  for (const name of [zip, "../" + info, "..\\" + info, "v1.zip", "latest.json", "SHA256SUMS.txt", zip + ":data"]) {
    await assert.rejects(cacheAssets({ ...options, files: [asset(zip), asset(name)] }, noNetwork), /清单/);
  }
  for (const change of [{ digest: "bad" }, { size: 0 }, { size: NaN }, { size: 1.1 }]) {
    await assert.rejects(cacheAssets({ ...options, files: [{ ...asset(zip), ...change }] }, noNetwork), /清单/);
  }
  for (const patch of [{ tag: "../v1.2.3.4" }, { localStage: "relative" },
    { transport: { target: "-option", commonArgs: [] } }, { transport: { target: "jacy:other", commonArgs: [] } }]) {
    await assert.rejects(cacheAssets({ ...options, ...patch }, noNetwork), /无效/);
  }
  assert.deepEqual(await readdir(options.localStage), []);
});

test("断线或下载摘要错误都保留原件、清除本次临时文件，重试只补缺件", async t => {
  const options = await fixture(t, [info, zip]);
  const root = options.localStage;
  await writeFile(join(root, zip), "partial");
  for (const interrupted of [true, false]) {
    await assert.rejects(cacheAssets(options, async job => {
      if (job.source.endsWith(info)) return copy(job);
      await writeFile(join(job.stage, job.temp), "x".repeat(zip.length));
      if (interrupted) throw new Error("interrupted");
    }), interrupted ? /interrupted/ : /校验值/);
    assert.equal(await contents(root, zip), "partial");
    assert.equal(await contents(root, info), info);
    assert.deepEqual((await readdir(root)).sort(), [info, zip].sort());
  }
  const result = await cacheAssets(options, copy);
  assert.deepEqual(result.reused, [info]);
  assert.equal(await contents(root, result.backups[0]), "partial");
  assert.equal(await contents(root, zip), zip);
});

test("提前 ZIP 下载过程中其他任务新建同名文件时保留对方内容", async t => {
  const options = await fixture(t);
  await assert.rejects(cacheAssets(options, async job => {
    await copy(job);
    await writeFile(join(job.stage, zip), "other task");
  }), /同名文件发生变化/);
  assert.equal(await contents(options.localStage, zip), "other task");
  assert.deepEqual(await readdir(options.localStage), [zip]);
});

test("完整清单下载前拒绝目标为目录或目录链接", async t => {
  const options = await fixture(t, [zip, setup]);
  const root = options.localStage;
  await mkdir(join(root, setup));
  await assert.rejects(cacheAssets(options, noNetwork), /链接或目录/);
  await symlink(join(root, setup), join(root, zip), "junction");
  await assert.rejects(cacheAssets(options, noNetwork), /链接或目录/);
  await assert.rejects(cacheAssets({ ...options, localStage: join(root, zip) }, noNetwork), /链接/);
  assert.deepEqual(await readdir(join(root, setup)), []);
});
