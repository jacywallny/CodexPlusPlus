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
  ai = false, reply = '{"title":"PMUT 阵列电极标注"}', customName = "", provider = "nanlab", timeout = false,
  old = false, firstTurn = "turn-1", newerTitle = "", historyTitle = "",
  useNative = false, nativeStatus = "completed", nativeHasMore = false,
  available = ["nanlab/test"], direct = "", stale = false, switched = false,
  renameFailures = 0, missingLatest = false, secondTurn = false, browser = {},
  original = "请帮我确认一下自动标题缩短功能的中文长标题示例是否能够正常显示",
} = {}) {
  const renames: [string, string][] = [];
  const requests: string[] = [];
  let checks = 0;
  const selected: string[] = [];
  let listener: (event: object) => void;
  const aiStub = {
    subscribe: async (subscription: { listener: typeof listener }) => { listener = subscription.listener; return {}; },
    sendRequest: async (method: string, params: { model?: string, input?: { text: string }[] }) => {
      requests.push(method);
      if (method === "model/list") return { data: available.map(model => ({ model })) };
      if (method === "thread/start") {
        selected.push(params.model!);
        return { thread: { id: "temporary", ephemeral: true }, model: params.model };
      }
      if (method === "turn/start") {
        const input = JSON.parse(params.input![0].text);
        assert.equal(input.answer, "PMUT 阵列电极");
        assert.equal(input.question, original);
        const turn = { id: "summary", status: "completed", items: [{ type: "agentMessage", text: reply }] };
        if (!timeout) listener({ params: { threadId: "temporary", turn } });
        return { turn };
      }
      return {};
    },
  };
  let lists = 0, reads = 0, writes = 0;
  const listeners = new Map<string, (event: object) => Promise<void>>();
  let poll: () => Promise<void>;
  const now = Date.now();
  const createdAt = Math.floor(now / 1000) - (old ? 60 : 0);
  const services = {
    sessionQuery: {
      readSession: async (id: string) => ({
        session: { id, createdAt, title: historyTitle || original },
        events: [
          { type: "turn/start", data: { turn: firstTurn } },
          { type: "user/message", data: { text: original } },
          { type: "turn/complete", data: { turn: firstTurn, lastMessage: "PMUT 阵列电极" } },
          ...(secondTurn && reads++ > 0 ? [{ type: "turn/start", data: { turn: "turn-2" } }] : []),
        ],
      }),
      readTitle: async () => newerTitle || original,
    },
    sessions: {
      list: async () => ({ data: missingLatest && lists > 0 ? [] : [{ id: "test-thread", createdAt, name: lists++ && newerTitle ? newerTitle : customName || original, preview: original }] }),
      rename: async (id: string, title: string) => {
        if (++writes <= renameFailures) throw new Error("write failed");
        renames.push([id, title]);
      },
    },
  };
  let handler: (value: object, next: (value: object) => object) => Promise<object>;
  const context = createContext({
    Date: { now: () => now }, crypto: globalThis.crypto, TextEncoder,
    navigator: { locks: { request: (_: string, fn: () => unknown) => fn() } },
    localStorage: { getItem: () => null, setItem: () => {} },
    ...browser,
    setTimeout: timeout ? (fn: () => void) => setTimeout(fn, 1) : setTimeout, clearTimeout,
    nativeClientStub: ai ? aiStub : { sendRequest: async () => ({ data: [{ id: firstTurn, status: nativeStatus }], nextCursor: nativeHasMore ? "older" : null }) },
    codexPlus: {
      extension(apply: (ctx: object) => void) {
        apply({
          config: { maxLength: 18, provider, model: "test", useAI: ai },
          call: async (route: string) => {
            if (route === "/settings/public") checks++;
            const id = switched && checks > 1 ? "relay-2" : "relay-1";
            return route === "/settings/public"
              ? { relayProfilesEnabled: true, activeProfile: { id, name: direct, relayMode: "pureApi", aggregate: false } }
              : { model_provider: stale ? "old" : id, provider_name: direct, models: ["test"] };
          },
          get: (name: keyof typeof services) => useNative && name === "sessionQuery" ? undefined : services[name],
          intercept: (_: string, next: typeof handler) => { handler = next; },
          on: (event: string, listener: (event: object) => Promise<void>) => listeners.set(event, listener),
          setInterval: (callback: typeof poll) => { poll = callback; },
          waterfall: (_: string, value: object) => handler(value, (input) => input),
        });
      },
    },
  });
  runInContext(`${source}\n${main.replaceAll("await compactTitleLocalClient()", "nativeClientStub")}`, context);
  const notify = (status = "completed") => listeners.get("codex/turn/completed")!({ threadId: "test-thread", turn: { id: "turn-1", status } });
  return { renames, notify, requests, selected, writes: () => writes, poll: () => poll() };
}

test("direct provider uses the unprefixed model, gateway model takes precedence", async () => {
  for (const available of [["test"], ["nanlab/test", "test"]]) {
    const f = completionFixture({ ai: true, direct: "nanlab", available });
    await f.notify();
    assert.deepEqual(f.selected, [available[0]]);
    assert.deepEqual(f.renames, [["test-thread", "PMUT 阵列电极标注"]]);
  }
});

test("never submits the exchange to an unrelated, stale or switched direct profile", async () => {
  for (const options of [{ direct: "another" }, { stale: true }, { switched: true }]) {
    const f = completionFixture({ ai: true, direct: "nanlab", available: ["test"], ...options });
    await f.notify();
    assert.ok(!f.requests.includes("turn/start"));
    if (options.switched) assert.ok(f.requests.includes("thread/unsubscribe"));
    assert.deepEqual(f.renames, []);
  }
});

test("AI fallback keeps a whole clause or leaves a long title alone", async () => {
  const f = completionFixture({ ai: true, reply: "invalid", original: "检查一下我的虚拟测试台，有没有bug，检查一下物理引擎，有没有可以升级的地方" });
  await f.notify();
  assert.deepEqual(f.renames, [["test-thread", "检查我的虚拟测试台"]]);
  const long = completionFixture({ ai: true, timeout: true });
  await long.notify();
  assert.deepEqual(long.renames, []);
});

test("summarizes the first exchange once with the selected provider and releases the ephemeral thread", async () => {
  const f = completionFixture({ ai: true });
  await f.notify();
  await f.poll();
  assert.deepEqual(f.renames, [["test-thread", "PMUT 阵列电极标注"]]);
  assert.deepEqual(f.requests, ["model/list", "thread/start", "turn/start", "thread/unsubscribe"]);
});

test("unavailable providers, malformed titles and timeouts use local rules", async () => {
  for (const options of [{ provider: "unknown" }, { reply: "not JSON" }, { timeout: true }]) {
    const f = completionFixture({ ai: true, original: "请帮我修改一下图注", ...options });
    await f.notify();
    assert.deepEqual(f.renames, [["test-thread", "修改图注"]]);
    if (options.provider) assert.deepEqual(f.requests, ["model/list"]);
    if (options.timeout) assert.ok(f.requests.includes("turn/interrupt"));
  }
});

test("respects explicit names before and during title generation", async () => {
  for (const options of [{ customName: "保留名称" }, { newerTitle: "刚刚改名" }]) {
    const f = completionFixture({ ai: true, ...options });
    await f.notify();
    assert.deepEqual(f.renames, []);
    if (options.customName) assert.deepEqual(f.requests, []);
  }
});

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

test("rename failures only retry the write, even after repeated polling", async () => {
  for (const renameFailures of [1, 9]) {
    const f = completionFixture({ ai: true, renameFailures });
    await Promise.all([f.notify(), f.poll()]);
    for (let i = 0; i < 4; i++) await f.poll();
    assert.equal(f.requests.filter(method => method === "turn/start").length, 1);
    assert.equal(f.writes(), Math.min(renameFailures + 1, 3));
    assert.equal(f.renames.length, renameFailures === 1 ? 1 : 0);
  }
});

test("a missing row or second turn after generation cannot resubmit or overwrite", async () => {
  for (const options of [{ missingLatest: true }, { secondTurn: true }]) {
    const f = completionFixture({ ai: true, ...options });
    await f.notify();
    await f.poll();
    assert.equal(f.requests.filter(method => method === "turn/start").length, 1);
    assert.equal(f.writes(), 0);
  }
});

test("two windows and reload share a claim without persisting the exchange", async () => {
  const stored = new Map<string, string>();
  let queue = Promise.resolve();
  const browser = { crypto: globalThis.crypto, TextEncoder,
    navigator: { locks: { request: (_: string, run: () => void) => (queue = queue.then(run)) } },
    localStorage: { getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value) } };
  const windows = [0, 1, 2].map(() => completionFixture({ ai: true, browser }));
  await Promise.all(windows.slice(0, 2).map(w => w.notify()));
  await windows[2].notify();
  assert.equal(windows.flatMap(w => w.requests).filter(m => m === "turn/start").length, 1);
  assert.equal(windows.flatMap(w => w.renames).length, 1);
  assert.doesNotMatch(JSON.stringify([...stored]), /test-thread|turn-1|PMUT|标题/);
});

test("host title hook delegates to the compact title owner without rewriting manual names", async () => {
  const code = readFileSync(new URL("../../../assets/inject/renderer-inject/96-builtin-extensions.js", import.meta.url), "utf8");
  const start = code.indexOf("  async function codexPlusRunSessionTitle(");
  const end = code.indexOf("\n  }", start) + 4;
  assert.ok(start > 0 && end > start);
  const notifications: string[] = [];
  const run = new Function("codexPlusExtensionListeners", "codexPlusEmitExtensionEvent",
    code.slice(start, end) + "\nreturn codexPlusRunSessionTitle;")(
      new Map([["codexpp/compact-title-request", new Set(["user:compact-session-title"])]]),
      (name: string) => notifications.push(name),
    );
  await run("test", "user", "reply");
  assert.deepEqual(notifications, ["codexpp/compact-title-request"]);
});
