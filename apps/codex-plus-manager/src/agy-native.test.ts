import * as modelEfforts from "./model-efforts.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

const read = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
const ui = read("./AgyNative.tsx");

test("AGY 原生账号直接使用内置命令，不要求 Prism 或网关订阅", () => {
  assert.match(read("./App.tsx"), /route === "agyProviders" \|\| route === "agyNative" \?\s*\(?\s*<AgyProvidersPage/);
  assert.match(read("./routes.ts"), /agyNative/);
  assert.match(ui, /agy_native_manage/);
  assert.match(ui, /agy_native_accounts/);
  assert.doesNotMatch(ui, /Prism|access_token|refresh_token|gateway_login|save_gateway_binding/);
  assert.match(ui, /manage\("cancel"\)/);
});

test("AGY 切号确认草稿并核对目标身份和新会话", () => {
  assert.match(ui, /await appConfirm/);
  assert.match(ui, /已保存草稿/);
  assert.match(ui, /!\["ready", "unconfirmedTier", "identityConflict"\]\.includes\(snapshot\.state\)/);
  assert.match(ui, /next.active !== id/);
  assert.match(ui, /next.session === snapshot\?\.session/);
  assert.match(ui, /隔离模式已禁用真实账号操作/);
});

test("native effort catalog stays outside the shared horizontal detail flex row", () => {
  assert.match(ui, /className="effort-catalog"/);
  assert.doesNotMatch(ui, /className="gw-detail-value effort-catalog"/);
  assert.match(read("./ProviderFormDialog.css"), /\.effort-catalog\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/);
});

test("AGY 原生模型目录可折叠且默认收起", () => {
  assert.match(ui, /<details className="effort-native">/);
  assert.match(ui, /<summary className="effort-header">/);
  assert.doesNotMatch(ui, /<details\b[^>]*\bopen(?:=|\s|>)/);
  assert.match(ui, /modelFamilies\(snapshot\.models\)/);
});

const compiled = ts.transpileModule(ui, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const flush = () => new Promise<void>((done) => setImmediate(done));
const account = (id: string) => ({ id, label: "demo-" + id, available: true, saved: true });
const status = (active: string, session: string, state = "ready") => ({
  state, active, session, accounts: [account("a"), account("b")], models: ["model-" + active],
});

function mount(invoke: (cmd: string, args: any) => unknown, confirm = true) {
  const hooks: any[] = [];
  let cursor = 0;
  const effects = new Map<number, { deps: unknown[]; cleanup?: () => void }>();
  let poll: (() => unknown) | undefined;
  const listeners = new Map<string, () => unknown>();
  const busy: Array<string | null> = [];
  const jsx = (type: string, props: any) => ({ type, props });
  const modules: Record<string, unknown> = {
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    react: {
      useState(initial: unknown) {
        const i = cursor++;
        if (!(i in hooks)) hooks[i] = initial;
        return [hooks[i], (value: unknown) => { hooks[i] = value; }];
      },
      useRef(initial: unknown) { return hooks[cursor++] ??= { current: initial }; },
      useEffect(effect: () => (() => void) | undefined, deps: unknown[]) {
        const i = cursor++;
        const previous = effects.get(i);
        if (previous && deps.every((value, index) => previous.deps[index] === value)) return;
        previous?.cleanup?.();
        effects.set(i, { deps, cleanup: effect() });
      },
    },
    "@tauri-apps/api/core": { invoke },
    "./model-efforts": modelEfforts,
    "./i18n": { t: (value: string) => value },
    "./cx-layout": { CxRow: "row" },
    "./app-dialog": { appConfirm: async () => confirm },
    "./window-visibility": { startVisiblePolling: (read: () => unknown, _ms: number, immediate: boolean) => {
      assert.equal(immediate, false);
      poll = read;
      return () => { poll = undefined; };
    } },
  };
  const exports: Record<string, any> = {};
  const window = {
    addEventListener: (key: string, read: () => unknown) => listeners.set(key, read),
    removeEventListener: (key: string) => listeners.delete(key),
  };
  vm.runInNewContext(compiled, { exports, require: (name: string) => modules[name], window });
  function render() {
    cursor = 0;
    const tree = exports.AgyNative({ busy: !!busy.at(-1), setBusy: (value: string | null) => busy.push(value) });
    const buttons = new Map<string, any>();
    function visit(child: any): void {
      if (Array.isArray(child)) return child.forEach(visit);
      if (!child?.props) return;
      if (child.type === "button") buttons.set(child.props.children, child.props);
      visit(child.props.children);
    }
    visit(tree);
    return { buttons, text: JSON.stringify(tree) };
  }
  render();
  return {
    render, busy, tick: () => poll?.(), focus: () => listeners.get("focus")?.(),
    restart: () => listeners.get("agy-desktop-changed")?.(),
    unmount: () => effects.forEach(({ cleanup }) => cleanup?.()),
  };
}

test("任务或窗口阻塞时只读复查，恢复空闲后可切换并停止复查", async () => {
  for (const [state, reason] of [
    ["busy", "任务运行中"], ["noWindow", "托盘"], ["multipleWindows", "多个 AGY 窗口"],
    ["activityUnknown", "无法识别"], ["activityUnavailable", "读不到"], ["offline", "先启动"],
  ]) {
    let calls = 0;
    const ui = mount(async (cmd, args) => {
      assert.equal(cmd, "agy_native_accounts");
      assert.equal(args.target, null);
      return status("a", "old", ++calls === 1 ? state : "ready");
    });
    await flush();
    const blocked = ui.render();
    assert.ok(blocked.text.includes(reason));
    assert.ok(blocked.buttons.get("切换并重启").disabled);
    if (state === "noWindow") await ui.focus();
    else await ui.tick();
    assert.equal(ui.render().buttons.get("切换并重启").disabled, false);
    await ui.tick();
    assert.equal(calls, 2);
    await ui.focus();
    assert.equal(calls, 3);
    assert.deepEqual(ui.busy, []);
    ui.unmount();
  }
});

test("普通重启或外部重开后切号使用重新核实的会话", async () => {
  for (const event of ["restart", "focus"] as const) {
    const calls: string[] = [];
    const ui = mount(async (_cmd, args) => {
      calls.push([args.session, args.target].join("/"));
      if (args.target) return status("b", "switched");
      return status("a", calls.length === 1 ? "old" : "restarted");
    });
    await flush();
    ui.render();
    await ui[event]();
    ui.render().buttons.get("切换并重启").onClick();
    await flush();
    assert.deepEqual(calls, ["/", "/", "restarted/b"]);
    assert.match(ui.render().text, /已核验 AGY 当前登录账号/);
    ui.unmount();
  }
});

test("原生切号只接受新会话的目标身份，核验后才替换模型", async () => {
  for (const [active, session] of [["b", "new"], ["b", "old"], ["a", "new"]]) {
    const calls: string[] = [];
    const ui = mount(async (cmd, args) => {
      calls.push([cmd, args.session, args.target].join("/"));
      return args.target ? status(active, session) : status("a", "old");
    });
    await flush();
    assert.match(ui.render().text, /model-a/);
    ui.render().buttons.get("切换并重启").onClick();
    await flush();
    const verified = active === "b" && session === "new";
    const expected = ["agy_native_accounts//", "agy_native_accounts/old/b"];
    if (!verified) expected.push("agy_native_accounts//");
    assert.deepEqual(calls, expected);
    assert.deepEqual(ui.busy, ["agy-native", null]);
    const next = ui.render().text;
    if (verified) {
      assert.doesNotMatch(next, /model-a/);
      assert.match(next, /model-b/);
    } else {
      assert.match(next, /未核实目标账号/);
      assert.match(next, /model-a/);
      assert.doesNotMatch(next, /model-b/);
    }
  }
});

test("切换报错后保留原因，重读账号并使用新会话重试", async () => {
  const calls: string[] = [];
  const ui = mount(async (_cmd, args) => {
    calls.push([args.session, args.target].join("/"));
    if (args.session === "old") throw new Error("AGY 登录目录无效");
    if (args.target) return status("b", "new");
    return status("a", calls.length === 1 ? "old" : "refreshed");
  });
  await flush();
  ui.render().buttons.get("切换并重启").onClick();
  await flush();
  const view = ui.render();
  assert.match(view.text, /AGY 登录目录无效/);
  assert.match(view.text, /demo-b/);
  assert.equal(view.buttons.get("切换并重启").disabled, false);
  assert.deepEqual(calls, ["/", "old/b", "/"]);
  view.buttons.get("切换并重启").onClick();
  await flush();
  assert.equal(calls.at(-1), "refreshed/b");
  assert.match(ui.render().text, /已核验 AGY 当前登录账号/);
});

test("忙碌和隔离不可切号，取消确认不发命令，离开页面取消尚未完成的授权", async () => {
  for (const state of ["busy", "isolated", "ready"]) {
    let count = 0;
    const ui = mount(async () => { count++; return status("a", "old", state); }, false);
    await flush();
    const buttons = ui.render().buttons;
    if (state === "ready") buttons.get("切换并重启").onClick();
    else assert.ok(buttons.get("切换并重启").disabled);
    if (state === "isolated") assert.ok(buttons.get("添加 Google 账号").disabled);
    await flush();
    assert.equal(count, 1);
  }
  let cancel!: (e: Error) => void;
  const actions: string[] = [];
  const ui = mount(async (cmd, args) => {
    if (cmd === "agy_native_accounts") return status("a", "old");
    actions.push(args.action);
    if (args.action === "login") return new Promise((_, reject) => { cancel = reject; });
    if (args.action === "cancel") cancel(new Error("cancel"));
  });
  await flush();
  ui.render().buttons.get("添加 Google 账号").onClick();
  await flush();
  ui.unmount();
  await flush();
  assert.deepEqual(actions, ["login", "cancel"]);
  assert.deepEqual(ui.busy, ["agy-native", null]);
});

test("个人身份未核实则提示原因，其中异常层位仍允许切回正常账号，已保存的账号类型不决定宿主身份", async () => {
  for (const [state, reason, allowSwitch] of [
    ["invalidAuth", "有效的登录状态", false], ["missingEmail", "有效的账号邮箱", false],
    ["unconfirmedTier", "套餐信息不足", true], ["identityConflict", "身份信息冲突", true],
    ["unsupported", "未确认 AGY 个人登录", false], ["ready", "已单独授权", true],
  ] as const) {
    const ui = mount(async () => ({
      ...status("other", "session", state),
      accounts: ["a", "b"].map(id => ({ ...account(id), slot: "Classic" })),
    }));
    await flush();
    const view = ui.render();
    assert.ok(view.text.includes(reason), state);
    assert.equal(view.buttons.get("切换并重启").disabled, !allowSwitch);
    ui.unmount();
  }
});

test("重启后状态读取失败立即撤销旧身份，复查成功后才恢复切号", async () => {
  let calls = 0;
  const ui = mount(async () => {
    if (++calls === 2) throw Error("busy");
    return calls === 1 ? status("a","old") : status("b","new");
  });
  await flush(); ui.render(); await ui.restart(); await flush();
  const pending = ui.render();
  assert.ok(!pending.text.includes("model-a"));
  assert.equal(pending.buttons.get("切换并重启").disabled, true);
  await ui.tick();
  assert.ok(ui.render().text.includes("model-b"));
  assert.equal(calls, 3);
  ui.unmount();
});

test("AGY 网关同时接通模型菜单、档位选择和可选本地标题", () => {
  const gateway = "../../../crates/codex-plus-core/src/gateway/";
  assert.match(read(gateway + "agents/connect.rs"), /agy::project\(&mut wiring/);
  const server = read(gateway + "server.rs");
  assert.match(server, /agent\.as_str\(\) == "agy" && let Dialect::Gemini/);
  assert.match(server, /agy::apply_menu_choice\(model, &mut request\)/);
  assert.match(server, /streaming && gateway\.agy_local_title/);
  assert.match(read("./GatewayPage.tsx"), /"save_gateway_agy_local_title"/);
  assert.match(read("../src-tauri/src/lib.rs"), /gateway_commands::save_gateway_agy_local_title/);
});

test("删除前复核供应商归属，只有成功移除的记录才可触发登录清理", () => {
  for (const file of ["GatewayProviders", "ClaudeProviders", "CodexConnectionMode"]) {
    assert.match(read("./" + file + ".tsx"), /"delete_gateway_provider", \{ id: entry\.id, poolOwner: entry\.poolOwner/);
  }
  assert.match(read("../../../assets/inject/renderer-inject/44-provider-gateway.js"), /"delete_gateway_provider", \{ id: entry\.id, poolOwner: entry\.poolOwner/);
  const commands = read("../src-tauri/src/gateway_commands.rs");
  const deletion = commands.slice(commands.indexOf("pub fn delete_gateway_provider("), commands.indexOf("/// 开启文件上传只对单 Key"));
  assert.match(deletion, /delete_manager_provider\([^;]*\.map\(\|relay\| \{[\s\S]*chatgpt_api_revoke\(&relay\)/);
  assert.doesNotMatch(deletion, /return_lent_login|GatewayStore::default/);
});

test("旧授权缺少桌面 aicode 权限时明确提示并绑定目标账号重新授权", async () => {
  const connection = read("./AgyConnection.tsx");
  assert.match(connection, /agyAccountUnavailableText\(account\)/);
  assert.match(connection, /重新授权/);
  const calls: Array<{ action: string; id: string | null }> = [];
  const ui = mount(async (cmd, args) => {
    if (cmd === "agy_native_accounts") {
      return {
        state: "ready",
        active: "a",
        session: "s1",
        accounts: [
          account("a"),
          { id: "b", label: "demo-b", available: false, saved: true, reason: "missingScope" },
        ],
        models: ["model-a"],
      };
    }
    calls.push({ action: args.action, id: args.id });
  });
  await flush();
  const view = ui.render();
  assert.match(view.text, /旧授权缺少桌面权限（aicode），请重新授权/);
  view.buttons.get("重新授权").onClick();
  await flush();
  assert.deepEqual(calls, [{ action: "login", id: "b" }]);
  ui.unmount();
});
