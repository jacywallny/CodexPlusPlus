import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";

const catalog = readFileSync(new URL("../../../assets/inject/renderer-inject/70-model-catalog.js", import.meta.url), "utf8");
const helpers = catalog.slice(catalog.indexOf("  function codexPerModelContextEnabled("),
  catalog.indexOf("  function patchAppServerModelRequestClient("));
const service = readFileSync(new URL("../../../assets/inject/renderer-inject/30-service-tier.js", import.meta.url), "utf8");
const reload = service.slice(service.indexOf("  async function resumeCodexThreadAfterClose("),
  service.indexOf("  function codexManagedSessionConnection("))
  + service.slice(service.indexOf("  function codexThreadReloadParams("),
  service.indexOf("  async function reloadCodexManagedSessionConnection("));

function runtime() {
  const calls: { method: string; params: any; options: any }[] = [];
  const state = {
    relayMode: "aggregate", profileEnabled: true, hostId: "local", status: "idle", turns: 1, fail: "", unloaded: false, ephemeral: false,
    unloadPolls: 0, unsubscribed: false, closing: 0, nativeWindow: 131072, sentWindows: [] as number[],
    nativeCatalog: ["selected", "other"],
    runtime: { status: "ok", models: {
      selected: { model_context_window: 131072, model_auto_compact_token_limit: 117964 },
      other: { model_context_window: 65536, model_auto_compact_token_limit: 50000 },
    } } as any,
  };
  const snapshot = {
    thread: { id: "thread", status: { type: "idle" } }, model: "selected", modelProvider: "fixture",
    cwd: "C:/project", approvalPolicy: "never", approvalsReviewer: "user", reasoningEffort: "high",
    runtimeWorkspaceRoots: ["C:/project", "C:/data"], serviceTier: "default",
    sandbox: { type: "workspaceWrite", writableRoots: ["C:/data"], networkAccess: true,
      excludeTmpdirEnvVar: true, excludeSlashTmp: false },
  };
  const storage = new Map<string, string>();
  const storageApi = {
    get length() { return storage.size; },
    key: (index: number) => [...storage.keys()][index],
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  const view = { id: "thread", label: "Selected", host: "local", placement: "thread" };
  const trigger = { getBoundingClientRect: () => ({ width: 80 }), querySelector: () => ({ textContent: view.label }) };
  const composer = { getBoundingClientRect: () => ({ width: 300 }), querySelectorAll: () => [trigger],
    getAttribute: () => view.placement };
  const events: string[] = [];
  let now = Date.now();
  const send = async (method: string, params: any, options: any) => {
    calls.push({ method, params, options });
    if (state.fail === method && (method !== "thread/resume" || params.config)) throw new Error("fixture failure");
    if (method === "thread/read") return { thread: { ...snapshot, ...snapshot.thread, ephemeral: state.ephemeral,
      status: { type: state.unloaded ? "notLoaded" : state.status } } };
    if (method === "model/list") return { data: state.nativeCatalog.map((model) => ({ model })), nextCursor: null };
    if (method === "thread/turns/list") return { data: state.turns ? [{}] : [] };
    if (method === "thread/unsubscribe") {
      state.unsubscribed = true;
      state.unloaded = state.unloadPolls === 0;
    }
    if (method === "thread/loaded/list") {
      if (state.unsubscribed && state.unloadPolls > 0 && --state.unloadPolls === 0) state.unloaded = true;
      return { data: state.unloaded ? [] : ["thread"] };
    }
    if (method === "thread/resume") {
      if (params.config && state.closing > 0) {
        state.closing--;
        throw new Error("thread thread is closing; retry thread/resume after the thread is closed");
      }
      if (state.unloaded && params.config) state.nativeWindow = params.config.model_context_window;
      state.unsubscribed = state.unloaded = false;
      return snapshot;
    }
    if (method === "turn/start") state.sentWindows.push(state.nativeWindow);
    return {};
  };
  const context = vm.createContext({
    window: { __codexSessionDeleteBridge: {}, localStorage: storageApi }, Map, Set,
    Date: { now: () => now },
    setTimeout: (callback: () => void, delay: number) => { now += delay; callback(); },
    codexPlusModelCollectionSnapshots: new WeakMap(),
    document: {
      querySelectorAll: () => [composer],
      querySelector: () => ({ getAttribute: () => view.host }),
    },
    codexPlusCurrentSessionId: () => view.id,
    currentSessionRef: () => ({ session_id: view.id, host_id: view.host }),
    normalizedCodexThreadUuid: (id: string) => id,
    codexPlusModelMetadata: () => null,
    codexPlusModelPickerNativeLabelKey: (label: string) => label.toLowerCase(),
    codexPlusEmitExtensionEvent: (event: string) => events.push(event),
    codexPlusAppServerClient: () => ({ hostId: "local" }),
    codexPlusRpcContextSendRequest: () => send,
    codexRemoteSessionActiveProfile: () => state.profileEnabled ? { relayMode: state.relayMode } : null,
    codexModelCatalog: { get runtimeContext() { return state.runtime; } },
    loadCodexModelCatalog: async () => ({ model: "selected", runtimeContext: state.runtime }),
    codexBridgePreparationReadTimeoutMs: 8000,
    codexManagedSessionRecoveryOptions: () => ({ timeoutMs: 5000 }),
    applyCodexRemoteSessionProviderOverride: (_method: string, params: any) => params,
    applyCodexManagedSessionConnection: (_method: string, params: any) => params,
    modelResponseHostId: (params: any, fallback: string) => params?.hostId || fallback,
    sendCodexPlusDiagnostic() {},
  });
  vm.runInContext(reload + helpers
    + "\nglobalThis.api = { prepare: prepareCodexThreadContextStart, note: noteCodexThreadRuntimeContext, refresh: refreshCodexThreadModelBeforeTurn, session: codexSessionContextService() };", context);
  const api = context.api;
  const client = { hostId: "local" };
  const turn = { threadId: "thread", collaborationMode: { settings: { model: "selected", reasoning_effort: "max" } } };
  const refresh = () => api.refresh(client, send, "turn/start", turn, { clientUserMessageId: "user-message" });
  return { api, context, calls, state, snapshot, send, client, turn, refresh, view, events, storage };
}

describe("runtime context refresh", () => {
  it("handles closing even after the loaded list has dropped the thread", async () => {
    const env = runtime();
    env.state.closing = 2;
    assert.equal(await env.refresh(), true);
    assert.equal(env.calls.filter(c => c.method === "thread/unsubscribe").length, 1);
    assert.equal(env.calls.filter(c => c.method === "thread/resume" && c.params.config).length, 3);
    assert.equal(env.calls.some(c => c.method === "turn/start"), false);
    assert.equal(env.context.window.__codexPlusContextRefreshPending.size, 0);
  });

  it("bounds repeated closing, preserves the last error and allows a later refresh", async () => {
    const env = runtime();
    env.state.closing = Infinity;
    const before = env.context.Date.now();
    await assert.rejects(env.refresh(), /is closing; retry thread\/resume/);
    assert.equal(env.context.Date.now() - before, 1850);
    assert.equal(env.calls.filter(c => c.method === "thread/resume" && c.params.config).length, 5);
    assert.equal(env.context.window.__codexPlusContextRefreshPending.size, 0);
    env.state.closing = 0;
    assert.equal(await env.refresh(), true);
  });

  it("stops during backoff if cancellation or a new context invalidates the request", async () => {
    for (const cancel of [true, false]) {
      const env = runtime();
      const controller = new AbortController();
      env.state.closing = 1;
      env.context.setTimeout = (callback: () => void) => {
        if (cancel) controller.abort(new Error("cancelled"));
        else env.state.runtime.models.selected.model_context_window *= 2;
        callback();
      };
      await assert.rejects(env.api.refresh(env.client, env.send, "turn/start", env.turn,
        { signal: controller.signal }), cancel ? /cancelled/ : /上下文配置已变化/);
      assert.equal(env.calls.filter(c => c.method === "thread/resume" && c.params.config).length, 1);
      assert.equal(env.context.window.__codexPlusContextRefreshPending.size, 0);
    }
  });

  it("applies a saved context while opening an old conversation after restart", async () => {
    const env = runtime();
    env.state.unloaded = true;
    env.state.unloadPolls = Infinity;
    env.storage.set('codex-plus:thread-context:["thread","selected"]', "400000");
    const original = { threadId: "thread", excludeTurns: true, config: { unrelated: true } };
    const params = await env.api.prepare("thread/resume", original, "local", env.send);
    assert.equal(params.config.unrelated, true);
    assert.equal(params.excludeTurns, true);
    assert.equal(params.config.model_context_window, 400000);
    assert.ok(params.config.model_auto_compact_token_limit > 0);
    const result = await env.send("thread/resume", params, {});
    env.api.note("thread/resume", params, result, "local");
    assert.equal(await env.refresh(), null);
    await env.send("turn/start", env.turn, {});
    assert.deepEqual(env.state.sentWindows, [400000]);
    assert.deepEqual(env.calls.map((call) => call.method), ["thread/read", "model/list", "thread/resume", "turn/start"]);
  });

  it("checks the cold resume over the original local host envelope", async () => {
    const env = runtime();
    env.state.unloaded = true;
    const headers = { hostId: "local", connectionId: "fixture" };
    const request = { ...headers, method: "thread/resume", params: { threadId: "thread" } };
    const send = async (method: string, envelope: any, options: any) => {
      assert.equal(method, "send-cli-request-for-host");
      assert.equal(envelope.connectionId, "fixture");
      return env.send(envelope.method, envelope.params, options);
    };
    const params = await env.api.prepare("send-cli-request-for-host", request, "local", send);
    assert.deepEqual(env.calls.map((call) => call.method), ["thread/read"]);
    assert.equal(params.params.config.model_context_window, 131072);
    env.api.note("send-cli-request-for-host", params, await send("send-cli-request-for-host", params, {}), "local");
    assert.equal(await env.refresh(), null);
    assert.equal(env.calls.length, 2);
  });

  it("loads the catalog for a cold resume before the initial catalog snapshot arrives", async () => {
    const env = runtime();
    env.state.unloaded = true;
    env.state.relayMode = "official";
    const runtimeContext = env.state.runtime;
    env.state.runtime = null;
    env.context.loadCodexModelCatalog = async () => ({ model: "selected", runtimeContext });
    const params = await env.api.prepare("thread/resume", { threadId: "thread", excludeTurns: true }, "local", env.send);
    assert.equal(params.config.model_context_window, 131072);
    assert.deepEqual(env.calls.map((call) => call.method), ["thread/read"]);
  });

  it("does not remember a cold restore that used a different model", async () => {
    const env = runtime();
    env.state.unloaded = true;
    const request = { threadId: "thread" };
    const params = await env.api.prepare("thread/resume", request, "local", env.send);
    assert.equal(params.config.model_context_window, 131072);
    const result = await env.send("thread/resume", params, {});
    env.api.note("thread/resume", params, { ...result, model: "other" }, "local");
    assert.equal(env.context.window.__codexPlusThreadContexts?.has("thread"), undefined);
    assert.equal(await env.refresh(), true);
    assert.ok(env.calls.some((call) => call.method === "thread/unsubscribe"));
  });

  it("leaves warm, remote and explicitly configured resumes alone", async () => {
    const env = runtime();
    const request = { threadId: "thread" };
    assert.equal(await env.api.prepare("thread/resume", request, "local", env.send), request);
    env.state.unloaded = true;
    const compactOnly = { ...request, config: { model_auto_compact_token_limit: 80000 } };
    assert.equal(await env.api.prepare("thread/resume", compactOnly, "local", env.send), compactOnly);
    assert.equal(await env.api.prepare("thread/resume", request, "remote", env.send), request);
    env.state.nativeCatalog = ["other"];
    env.storage.set('codex-plus:thread-context:["thread","selected"]', "400000");
    assert.equal(await env.api.prepare("thread/resume", request, "local", env.send), request);
    assert.deepEqual(env.calls.map((call) => call.method), ["thread/read", "thread/read", "model/list"]);
  });

  it("resumes an unloaded conversation once with its actual context and permissions", async () => {
    const env = runtime();
    env.state.unloaded = true;
    env.state.nativeWindow = 65536;
    assert.equal(await env.refresh(), true);
    assert.deepEqual(env.calls.map((call) => call.method), ["thread/read", "thread/turns/list", "thread/resume"]);
    assert.equal(env.calls.at(-1)!.params.modelProvider, "fixture");
    assert.equal(env.calls.at(-1)!.params.approvalPolicy, "never");
    assert.equal(env.state.nativeWindow, 131072);
  });

  it("persists an override without waiting for native unload or blocking stop", async () => {
    const env = runtime();
    env.state.unloadPolls = Infinity;
    await env.api.session.set("thread", "selected", 400000);
    await env.send("turn/interrupt", { threadId: "thread" }, {});
    assert.equal(env.api.session.read().override, 400000);
    assert.equal(env.calls.some((call) => call.method === "thread/unsubscribe"), false);
    assert.equal(env.calls.at(-1)!.method, "turn/interrupt");
  });

  it("waits for a cold resume before sending the first turn with a deferred override", async () => {
    const env = runtime();
    env.state.status = "active";
    assert.equal(await env.api.session.set("thread", "selected", 400000), null);
    env.state.status = "idle";
    env.state.unloadPolls = 3;
    await env.refresh();
    await env.send("turn/start", env.turn, {});
    assert.deepEqual(env.state.sentWindows, [400000]);
    assert.equal(env.calls.filter((call) => call.method === "thread/loaded/list").length, 3);
  });

  it("preserves a deferred override when another subscriber prevents unloading", async () => {
    const env = runtime();
    env.state.status = "active";
    await env.api.session.set("thread", "selected", 400000);
    env.state.status = "idle";
    env.state.unloadPolls = Infinity;
    await assert.rejects(env.refresh(), /尚未卸载/);
    assert.equal(env.context.window.__codexPlusThreadContexts.size, 0);
    assert.equal(env.api.session.read().override, 400000);
    env.state.unloadPolls = 1;
    await env.refresh();
    await env.send("turn/start", env.turn, {});
    assert.deepEqual(env.state.sentWindows, [400000]);
  });

  it("keeps a saved override when the native catalog has not loaded the model", async () => {
    const env = runtime();
    env.state.nativeCatalog = ["other"];
    await env.api.session.set("thread", "selected", 400000);
    env.calls.length = 0;
    await assert.rejects(env.refresh(), /尚未加载.*重启/);
    assert.equal(env.api.session.read().override, 400000);
    assert.deepEqual(env.calls.map((call) => call.method), ["thread/read", "model/list"]);
  });

  it("sets and resets only the selected local thread and model, without inheriting on fork", async () => {
    const env = runtime();
    const session = env.api.session;
    env.state.runtime.effectiveWindowPercents = { selected: 95 };
    assert.equal(session.read().defaultWindow, 131072);
    assert.equal(await session.set("thread", "selected", 200000), null);
    assert.equal(await env.refresh(), true);
    assert.equal(session.read().effectiveWindow, 190000);
    assert.equal(env.calls.at(-1)!.params.config.model_context_window, 200000);
    assert.equal(env.calls.at(-1)!.params.config.model_auto_compact_token_limit, 179998);
    const fork = await env.api.prepare("thread/fork", { threadId: "thread", model: "selected" }, "local");
    assert.equal(fork.config.model_context_window, 131072);
    env.view.label = "Other";
    assert.equal(session.read().config.model_context_window, 65536);
    await assert.rejects(session.set("thread", "selected", 250000), /已切换/);
    env.view.label = "Selected";
    env.view.id = "other-thread";
    assert.equal(session.read().override, null);
    env.view.id = "thread";
    env.view.host = "remote";
    assert.equal(session.read(), null);
    env.view.host = "local";
    env.view.placement = "home";
    assert.equal(session.read().threadId, "");
    await assert.rejects(session.set("", "selected", 250000), /已切换/);
    env.view.placement = "thread";
    env.state.runtime.models.selected.model_context_window = 150000;
    await session.set("thread", "selected", null);
    assert.equal(await env.refresh(), true);
    assert.equal(env.storage.size, 0);
    assert.equal(env.calls.at(-1)!.params.config.model_context_window, 150000);
    assert.deepEqual(env.events, ["session-context/changed", "session-context/changed"]);
  });

  it("does not interrupt a running turn and rolls back a failed edit", async () => {
    const env = runtime();
    const session = env.api.session;
    env.state.status = "active";
    assert.equal(await session.set("thread", "selected", 250000), null);
    assert.deepEqual(env.calls.map((call) => call.method), ["thread/read"]);
    env.state.status = "idle";
    assert.equal(await env.refresh(), true);
    assert.equal(env.calls.at(-1)!.params.config.model_context_window, 250000);
    env.state.fail = "thread/read";
    await assert.rejects(session.set("thread", "selected", null), /fixture failure/);
    assert.equal(session.read().override, 250000);
    await assert.rejects(session.set("thread", "selected", 0), /正整数/);
    env.state.fail = "";
    env.state.runtime = { status: "failed", message: "fixture catalog unavailable" };
    await assert.rejects(session.refresh(), /fixture catalog unavailable/);
    assert.equal(session.read(), null);
  });

  it("does not read or update a thread of unknown or mismatched ownership", async () => {
    const env = runtime();
    const session = env.api.session;
    for (const ref of [{ session_id: "thread" }, { session_id: "other", host_id: "local" },
      { session_id: "thread", host_id: "remote-ssh:fixture" }]) {
      env.context.currentSessionRef = () => ref;
      assert.equal(session.read(), null);
      await assert.rejects(session.set("thread", "selected", 250000), /已切换/);
    }
    assert.equal(env.storage.size, 0);
    assert.equal(env.calls.length, 0);
  });

  it("retains legacy overrides until pruning, expires dated overrides and bounds storage", async () => {
    const env = runtime();
    const session = env.api.session;
    const key = 'codex-plus:thread-context:["thread","selected"]';
    const now = Date.now();
    env.storage.set(key, "400000");
    assert.equal(session.read().override, 400000);
    env.storage.set(key, `400000:${now - 91 * 86400000}`);
    assert.equal(session.read().override, null);
    env.storage.set("unrelated", "keep");
    for (let index = 0; index < 256; index++) {
      env.storage.set(`codex-plus:thread-context:["other-${index}","selected"]`, `400000:${now - index - 1}`);
    }
    env.storage.set('codex-plus:thread-context:["expired","selected"]', `400000:${now - 91 * 86400000}`);
    await session.set("thread", "selected", 200000);
    assert.equal(env.storage.size, 257);
    assert.equal(env.storage.get("unrelated"), "keep");
    assert.equal(env.storage.has('codex-plus:thread-context:["expired","selected"]'), false);
    assert.equal(env.storage.has('codex-plus:thread-context:["other-255","selected"]'), false);
    assert.equal(session.read().override, 200000);
  });

  it("configures a fresh thread before its first turn without unloading it", async () => {
    const env = runtime();
    const params = await env.api.prepare("thread/start", { model: "selected", config: { unrelated: true } }, "local");
    assert.equal(params.config.unrelated, true);
    assert.equal(params.config.model_context_window, 131072);
    assert.equal(params.config.thread_unload_delay_secs, 0);
    assert.equal(env.api.session.read().config.thread_unload_delay_secs, undefined);
    env.api.note("thread/start", params, { thread: { id: "thread" } }, "local");
    env.state.turns = 0;
    assert.equal(await env.refresh(), null);
    assert.equal(env.calls.length, 0);
  });

  it("preserves explicit unload delays and leaves unmanaged starts untouched", async () => {
    const env = runtime();
    const params = { model: "selected", config: { thread_unload_delay_secs: 12 } };
    const prepared = await env.api.prepare("thread/start", params, "local");
    assert.equal(prepared.config.thread_unload_delay_secs, 12);
    assert.equal(prepared.config.model_context_window, 131072);
    const raw = { model: "selected" };
    assert.equal(await env.api.prepare("thread/start", raw, "remote"), raw);
    const unknown = { model: "unmanaged" };
    assert.equal(await env.api.prepare("thread/start", unknown, "local"), unknown);
    env.state.runtime = null;
    env.state.relayMode = "official";
    assert.equal(await env.api.prepare("thread/start", raw, "local"), raw);
  });

  it("applies same-model increases, decreases and compact-only changes once", async () => {
    const env = runtime();
    for (const [window, compact] of [[131072, 117964], [262144, 200000], [65536, 50000], [65536, 40000]]) {
      env.state.runtime.models.selected = { model_context_window: window, model_auto_compact_token_limit: compact };
      env.calls.length = 0;
      assert.equal(await env.refresh(), true);
      assert.deepEqual(env.calls.map(call => call.method),
        ["thread/read", "thread/turns/list", "thread/resume", "thread/unsubscribe", "thread/loaded/list", "thread/resume"]);
      assert.equal(env.calls.at(-1)!.params.config.model_context_window, window);
      assert.equal(env.calls.at(-1)!.params.config.model_auto_compact_token_limit, compact);
      assert.equal(env.calls.at(-1)!.params.config.thread_unload_delay_secs, 0);
      assert.equal(env.calls[2].params.config, undefined, "the warm snapshot must stay read-only");
      env.calls.length = 0;
      assert.equal(await env.refresh(), null);
      assert.equal(env.calls.length, 0);
    }
  });

  it("keeps equal-context account aliases on the native turn path even after a quota failure", async () => {
    const env = runtime();
    const params = await env.api.prepare("thread/start", { model: "selected" }, "local");
    env.api.note("thread/start", params, { thread: { id: "thread" } }, "local");
    env.state.runtime.models.alias = {
      model_auto_compact_token_limit: 117964, model_context_window: 131072,
    };
    env.state.status = "active";
    for (const model of ["alias", "selected", "alias"]) {
      env.turn.collaborationMode.settings.model = model;
      assert.equal(await env.refresh(), null);
      assert.equal(env.turn.collaborationMode.settings.model, model);
    }
    assert.equal(env.calls.length, 0, "equal limits must not unsubscribe or resume the native thread");
  });

  it("reconfirms an old signature from an injection that allowed warm resumes", async () => {
    const env = runtime();
    env.context.window.__codexPlusThreadContexts = new Map([["thread", JSON.stringify([
      "old-account-alias",
      { model_auto_compact_token_limit: 117964, model_context_window: 131072 },
    ])]]);
    env.state.nativeWindow = 65536;
    assert.equal(await env.refresh(), true);
    assert.equal(env.state.nativeWindow, 131072);
  });

  it("still checks thread safety when an account alias changes the actual context limits", async () => {
    const env = runtime();
    const params = await env.api.prepare("thread/start", { model: "selected" }, "local");
    env.api.note("thread/start", params, { thread: { id: "thread" } }, "local");
    env.turn.collaborationMode.settings.model = "other";
    env.state.status = "active";
    await assert.rejects(env.refresh(), /当前回复/);
    assert.deepEqual(env.calls.map(call => call.method), ["thread/read"]);
  });

  it("refreshes context after a finished turn leaves a system error status", async () => {
    const env = runtime();
    env.state.status = "systemError";
    env.snapshot.thread.status.type = "systemError";
    assert.equal(await env.refresh(), true);
    assert.deepEqual(env.calls.map(call => call.method),
      ["thread/read", "thread/turns/list", "thread/resume", "thread/unsubscribe", "thread/loaded/list", "thread/resume"]);
    assert.equal(env.calls.at(-1)!.params.config.model_context_window, 131072);
  });

  it("uses collaboration-mode model selection and preserves permissions and workspace settings", async () => {
    const env = runtime();
    env.turn.collaborationMode.settings.model = "other";
    await env.refresh();
    const params = env.calls.at(-1)!.params;
    assert.equal(params.model, "other");
    assert.equal(params.modelProvider, "fixture");
    assert.equal(params.config.model_reasoning_effort, "max");
    assert.equal(params.config.model_context_window, 65536);
    assert.deepEqual(params.runtimeWorkspaceRoots, env.snapshot.runtimeWorkspaceRoots);
    assert.equal(params.cwd, env.snapshot.cwd);
    assert.equal(params.approvalPolicy, "never");
    assert.equal(params.serviceTier, "default");
    assert.equal(params.sandbox, "workspace-write");
    assert.deepEqual(Array.from(params.config.sandbox_workspace_write.writable_roots), ["C:/data"]);
    assert.equal(params.config.sandbox_workspace_write.network_access, true);
    assert.equal(env.calls[0].options.clientUserMessageId, undefined);
  });

  it("never unloads busy or fresh threads and releases its lock after errors", async () => {
    const env = runtime();
    env.state.status = "active";
    await assert.rejects(env.refresh(), /当前回复/);
    assert.deepEqual(env.calls.map(call => call.method), ["thread/read"]);
    env.state.status = "idle";
    env.state.turns = 0;
    env.calls.length = 0;
    // #3062：没有历史的新线程（26.1106 的 attachToSource 侧聊）放行原生首轮，不卸载、不记签名。
    assert.equal(await env.refresh(), null);
    assert.deepEqual(env.calls.map(call => call.method), ["thread/read", "thread/turns/list"]);
    assert.equal(env.context.window.__codexPlusThreadContexts?.size ?? 0, 0);
    env.state.turns = 1;
    env.calls.length = 0;
    assert.equal(await env.refresh(), true, "the next submission applies the context once history exists");
    assert.equal(env.calls.some(call => call.method === "thread/unsubscribe"), true);
  });

  // #3041：侧边聊天是 ephemeral 分叉，没有历史也不能卸载恢复；不报「尚无历史」，也不重建。
  it("skips ephemeral side-chat forks instead of rejecting them", async () => {
    const env = runtime();
    env.state.ephemeral = true;
    env.state.turns = 0;
    assert.equal(await env.refresh(), null);
    assert.deepEqual(env.calls.map(call => call.method), ["thread/read"]);
    env.calls.length = 0;
    assert.equal(await env.refresh(), null);
    assert.deepEqual(env.calls.map(call => call.method), [], "the fork's signature is remembered");
  });

  it("does not remember failed restores and retries on the next submission", async () => {
    const env = runtime();
    env.state.fail = "thread/resume";
    await assert.rejects(env.refresh(), /fixture failure/);
    assert.equal(env.context.window.__codexPlusThreadContexts.size, 0);
    env.state.fail = "";
    assert.equal(await env.refresh(), true);
  });

  it("propagates native unsubscribe errors before restoring or sending a turn", async () => {
    const env = runtime();
    env.state.fail = "thread/unsubscribe";
    await assert.rejects(env.refresh(), /fixture failure/);
    assert.equal(env.calls.some(call => call.method === "thread/resume" && call.params.config), false);
    assert.equal(env.context.window.__codexPlusThreadContexts.size, 0);
  });

  it("refreshes a worker's managed catalog when its provider write switch is disabled", async () => {
    const env = runtime();
    env.state.profileEnabled = false;
    const params = await env.api.prepare("thread/start", { model: "selected" }, "local");
    assert.equal(params.config.model_context_window, 131072);
    assert.equal(await env.refresh(), true);
    assert.equal(env.calls.at(-1)!.params.config.model_context_window, 131072);
  });

  it("leaves remote, official and external catalogs alone", async () => {
    const env = runtime();
    env.client.hostId = "remote";
    assert.equal(await env.refresh(), null);
    env.client.hostId = "local";
    env.state.relayMode = "official";
    env.state.runtime = null;
    assert.equal(await env.refresh(), null);
    env.state.relayMode = "aggregate";
    env.state.runtime = null;
    assert.equal(await env.refresh(), null);
    assert.equal(env.calls.length, 0);
  });

  it("surfaces catalog failures and old fixed ceilings before sending anything", async () => {
    const env = runtime();
    for (const status of ["failed", "unsupported"]) {
      env.state.runtime = { status, message: "fixture catalog error" };
      await assert.rejects(env.refresh(), /fixture catalog error/);
    }
    assert.equal(env.calls.length, 0);
  });

  it("records forked thread context on the new thread id so its first turn skips unloading (#3615)", async () => {
    const env = runtime();
    env.state.unloadPolls = Infinity;
    const forkParams = await env.api.prepare("thread/fork", { threadId: "parent-thread", model: "selected" }, "local");
    assert.equal(forkParams.config?.model_context_window, 131072);
    assert.equal(forkParams.config.thread_unload_delay_secs, 0);
    env.api.note("thread/fork", forkParams, { thread: { id: "side-thread" } }, "local");
    assert.equal(env.context.window.__codexPlusThreadContexts?.get("side-thread"), '["native",131072,117964]');
    assert.equal(env.context.window.__codexPlusThreadContexts?.has("parent-thread"), false);

    env.calls.length = 0;
    const refreshed = await env.api.refresh(
      env.client,
      env.send,
      "turn/start",
      { threadId: "side-thread", model: "selected" },
      {},
    );
    assert.equal(refreshed, null);
    assert.equal(env.calls.length, 0);
  });

  it("inherits parent context signature on experimentalPredictionMode fork without injecting config (#3615)", async () => {
    const env = runtime();
    env.context.window.__codexPlusThreadContexts = new Map([["parent-thread", '["native",131072,117964]']]);
    const raw: { threadId: string; experimentalPredictionMode: boolean; model: string; config?: unknown } = {
      threadId: "parent-thread",
      experimentalPredictionMode: true,
      model: "selected",
    };
    const forkParams = await env.api.prepare("thread/fork", raw, "local");
    assert.equal(forkParams, raw);
    assert.equal(forkParams.config, undefined);
    env.api.note("thread/fork", forkParams, { thread: { id: "side-pred" } }, "local");
    assert.equal(env.context.window.__codexPlusThreadContexts.get("side-pred"), '["native",131072,117964]');
  });
});

it("missing local steering and settings requests never replay or touch other threads", async () => {
  const source = catalog.match(/^  async function sendAppServerRequestThroughExchange\([^]*?^  }/m)![0];
  const installed = new Map([["old",1],["active",2]]);
  const notice: string[] = [];
  const request = new Function("window","sendCodexPlusDiagnostic","showToast",
    source + "\nreturn sendAppServerRequestThroughExchange;")(
    { __codexPlusThreadContexts:installed }, () => {}, (text:string) => notice.push(text));
  let sends = 0;
  for (const [hostId, method, threadId] of [["remote","turn/steer","old"],["local","turn/start","old"],
    ["local","turn/steer","active"],["local","turn/steer","old"],["remote","thread/settings/update","old"],
    ["local","thread/settings/update","old"]]) {
    const error = Error("thread not found: old");
    await assert.rejects(request({hostId},method,{threadId},async () => {sends++; throw error;}), (e:unknown) => e === error);
  }
  assert.equal(sends,6);
  assert.equal(notice.length,2);
  assert.match(notice[0],/追加没有提交/);
  assert.match(notice[1],/模型设置没有保存/);
  assert.deepEqual([...installed.keys()],["active"]);
});
