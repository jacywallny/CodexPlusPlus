import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";

it("个人版启动不请求广告，侧栏工具和设置仍能加载", async () => {
  const source = await readFile(new URL("./App.tsx", import.meta.url), "utf8");
  assert.match(source, /const PERSONAL_PROMOTIONS_ENABLED = false;/);
  const effect = source.slice(source.indexOf("    void refreshTools(true);"));
  const startup = effect.slice(0, effect.indexOf("  }, []);"));
  const events: string[] = [];
  const noOp = async () => {};
  const dependencies = {
    PERSONAL_PROMOTIONS_ENABLED: false,
    refreshTools: async () => { events.push("tools"); },
    run: async (task: () => Promise<unknown>) => await task(),
    call: async () => ({ showUpdate: false }),
    consumePendingManagerNavigation: async () => false,
    setRoute: noOp,
    checkUpdate: noOp,
    refreshOverview: async () => { events.push("overview"); },
    refreshAds: async () => { events.push("ads"); },
    refreshSettings: async () => { events.push("settings"); },
    refreshRelay: noOp,
    refreshEnvConflicts: noOp,
    refreshProviderSyncTargets: noOp,
    refreshPendingProviderImport: noOp,
    refreshPendingDreamSkinCommunity: noOp,
    releaseMainWindowWhenHidden: () => {},
  };
  // 仅去掉 TS 泛型，让实际启动 effect 在受控异步依赖中运行。
  new Function(...Object.keys(dependencies), startup.replace(/call<StartupResult>/g, "call"))(
    ...Object.values(dependencies),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["tools", "settings", "overview"]);
});

it("工具先到时不短暂显示四个 Agent，设置和使用模式就绪后只列出保留的入口", async () => {
  const source = await readFile(new URL("./App.tsx", import.meta.url), "utf8");
  const block = source.slice(source.indexOf("  const modeTools ="), source.indexOf("  const soloAgent = singleAgent(agentFocus)"));
  const tools = ["codex", "claude", "claude-desktop", "agy"].map((id) => ({ id, switchable: true }));
  const render = new Function("settingsLoaded", "agentFocusChecking", "toolEntries", "settingsForm", "agentFocus",
    "useMemo", "normalizeHiddenSidebarAgents", "agentVisible", block + "\nreturn shownTools.map(entry => entry.id);");
  const { normalizeHiddenSidebarAgents, agentVisible } = await import("./agent-focus-model.ts");
  const shown = (loaded: boolean, checking: boolean, hiddenSidebarAgents?: string[], mode = "all") =>
    render(loaded, checking, tools, { hiddenSidebarAgents }, mode, (read: () => unknown) => read(), normalizeHiddenSidebarAgents, agentVisible);
  assert.deepEqual(shown(false, false), []);
  assert.deepEqual(shown(true, true), []);
  assert.deepEqual(shown(true, false, ["claude", "claude-desktop"]), ["codex", "agy"]);
  assert.deepEqual(shown(true, false, [], "codex"), ["codex"]);
  assert.deepEqual(shown(true, false), tools.map(({ id }) => id));
});
