import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(new URL("../../../assets/extensions/compact-session-title/title.js", import.meta.url), "utf8");
const main = readFileSync(new URL("../../../assets/extensions/compact-session-title/main.js", import.meta.url), "utf8");

function compact(value: string, maxLength = 18, firstMessage = "") {
  const context = createContext({});
  runInContext(`${source}\nthis.compact = compactCodexPlusSessionTitle;`, context);
  return (context as typeof context & { compact: (value: string, maxLength: number, firstMessage: string) => string })
    .compact(value, maxLength, firstMessage);
}

test("removes conversational padding and local paths", () => {
  assert.equal(
    compact("帮我检查一下 D:\\codex_cli\\docs\\windows-local-app-launch.md 并整理相关文档"),
    "检查并整理相关文档",
  );
});

test("uses the first message for a generic title and respects the limit", () => {
  const title = compact("新对话", 13, "请帮我修复 Codex++ 启动问题");
  assert.equal(title, "修复 Codex++ 启动");
  assert.ok([...title].length <= 13);
});

test("removes Markdown heading marks before shortening or falling back to the first message", () => {
  assert.equal(compact("# 侧栏标题回读"), "侧栏标题回读");
  assert.equal(compact("  ######\t题目标记核对 ###  "), "题目标记核对");
  assert.equal(compact("## 新对话", 18, "# 请帮我核对标题"), "核对标题");
  assert.equal(compact("###", 18, "#\n纯文本回退"), "纯文本回退");
  assert.equal(compact("## 中文长标题示例需要缩短", 8), "中文长标题示例需");
});

test("preserves hashes that are part of a title", () => {
  for (const plain of ["#123 问题复核", "C# 启动检查", "####### 保留原意", "版本 # 标记"]) {
    assert.equal(compact(plain), plain);
  }
});

test("takes the first non-empty line and prefers the first sentence clause before punctuation stripping", () => {
  assert.equal(compact("第一行标题\n第二行详细说明不会混进来"), "第一行标题");
  assert.equal(
    compact("排查网关超时问题。下面是完整的复现日志与抓包细节说明", 18),
    "排查网关超时问题",
  );
});

function completionFixture({
  old = false, firstTurn = "turn-1", newerTitle = "", historyTitle = "",
  useNative = false, nativeStatus = "completed", nativeHasMore = false,
  original = "请帮我确认一下自动标题缩短功能的中文长标题示例是否能够正常显示",
} = {}) {
  const renames: [string, string][] = [];
  let lists = 0;
  const listeners = new Map<string, (event: object) => Promise<void>>();
  let poll: () => Promise<void>;
  const createdAt = Math.floor(Date.now() / 1000) - (old ? 60 : 0);
  const services = {
    sessionQuery: {
      readSession: async (id: string) => ({
        session: { id, createdAt, title: historyTitle || original },
        events: [
          { type: "turn/start", data: { turn: firstTurn } },
          { type: "user/message", data: { text: original } },
          { type: "turn/complete", data: { turn: firstTurn } },
        ],
      }),
      readTitle: async () => newerTitle || original,
    },
    sessions: {
      list: async () => ({ data: [{ id: "test-thread", createdAt, name: lists++ && newerTitle ? newerTitle : original, preview: original }] }),
      rename: async (id: string, title: string) => { renames.push([id, title]); },
    },
  };
  let handler: (value: object, next: (value: object) => object) => Promise<object>;
  const context = createContext({
    setTimeout, clearTimeout,
    nativeClientStub: { sendRequest: async () => ({ data: [{ id: firstTurn, status: nativeStatus }], nextCursor: nativeHasMore ? "older" : null }) },
    codexPlus: {
      extension(apply: (ctx: object) => void) {
        apply({
          config: { maxLength: 18 },
          get: (name: keyof typeof services) => useNative && name === "sessionQuery" ? undefined : services[name],
          intercept: (_: string, next: typeof handler) => { handler = next; },
          on: (event: string, listener: (event: object) => Promise<void>) => listeners.set(event, listener),
          setInterval: (callback: typeof poll) => { poll = callback; },
          waterfall: (_: string, value: object) => handler(value, (input) => input),
        });
      },
    },
  });
  runInContext(`${source}\n${main.replace("await compactTitleLocalClient()", "nativeClientStub")}`, context);
  const notify = (status = "completed") => listeners.get("codex/turn/completed")!({ threadId: "test-thread", turn: { id: "turn-1", status } });
  return { renames, notify, poll: () => poll() };
}

test("first native completion shortens the stored title", async () => {
  const { renames, notify } = completionFixture();
  await notify();
  assert.deepEqual(renames, [["test-thread", "确认自动标题缩短功能的中文长标题示例"]]);
});

test("the native list catches a background completion only once", async () => {
  const { renames, poll, notify } = completionFixture();
  await poll();
  await poll();
  await notify();
  assert.deepEqual(renames, [["test-thread", "确认自动标题缩短功能的中文长标题示例"]]);
});

test("first completion saves a short Markdown heading as plain text", async () => {
  const { renames, notify } = completionFixture({ original: "# 侧栏标题回读", historyTitle: "首条消息内容" });
  await notify();
  assert.deepEqual(renames, [["test-thread", "侧栏标题回读"]]);
});

test("native fallback only renames a completed first turn", async () => {
  for (const options of [{}, { nativeStatus: "inProgress" }, { nativeStatus: "failed" }, { nativeHasMore: true }]) {
    const { renames, poll } = completionFixture({ original: "# 标题核对", useNative: true, ...options });
    await poll();
    assert.deepEqual(renames, Object.keys(options).length ? [] : [["test-thread", "标题核对"]]);
  }
});

test("ignores old sessions, later turns, aborted turns, and titles changed during processing", async () => {
  for (const fixture of [completionFixture({ old: true }), completionFixture({ firstTurn: "earlier" }), completionFixture({ newerTitle: "用户刚修改的标题" })]) {
    await fixture.notify();
    assert.deepEqual(fixture.renames, []);
  }
  const aborted = completionFixture();
  await aborted.notify("interrupted");
  assert.deepEqual(aborted.renames, []);
});
