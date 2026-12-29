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
  assert.match(ui, /\["ready", "unconfirmedTier", "identityConflict"\]\.includes\(snapshot\.state\)/);
  assert.match(ui, /next.active !== id/);
  assert.match(ui, /next.session === currentSnapshot\?\.session/);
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

const compile = (source: string) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const compiled = compile(ui);
const connection = compile(read("./AgyConnection.tsx"));
const flush = () => new Promise<void>((done) => setImmediate(done));
const account = (id: string) => ({ id, label: "demo-" + id, available: true, saved: true });
const status = (active: string, session: string, state = "ready") => ({
  state, active, session, accounts: [account("a"), account("b")], models: ["model-" + active],
});

function mount(invoke: (cmd: string, args: any) => unknown, confirm = true, launch = false) {
  const hooks: any[] = [];
  let cursor = 0;
  const effects = new Map<number, { deps: unknown[]; cleanup?: () => void }>();
  let poll: (() => unknown) | undefined;
  const listeners = new Map<string, () => unknown>();
  const busy: Array<string | null> = [];
  const notices: string[] = [];
  const events: string[] = [];
  const prompts: string[] = [];
  const jsx = (type: string, props: any) => ({ type, props });
  const modules: Record<string, unknown> = {
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    react: {
      lazy: () => null,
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
    "./app-dialog": { appConfirm: async (message: string) => { prompts.push(message); return confirm; } },
    "@/components/ui/button": { Button: "button" },
    "lucide-react": { Play: "play", RotateCw: "restart", Loader2: "loading" },
    "./window-visibility": { startVisiblePolling: (read: () => unknown, _ms: number, immediate: boolean) => {
      assert.equal(immediate, false);
      poll = read;
      return () => { poll = undefined; };
    } },
  };
  const exports: Record<string, any> = {};
  const window = {
    dispatchEvent: (event: Event) => events.push(event.type),
    addEventListener: (key: string, read: () => unknown) => listeners.set(key, read),
    removeEventListener: (key: string) => listeners.delete(key),
  };
  vm.runInNewContext(launch ? connection : compiled, { exports, require: (name: string) => modules[name], window, Event });
  function render(taskRunning = false) {
    cursor = 0;
    const tree = launch
      ? exports.AgyLaunchButton({ busy: !!busy.at(-1), taskRunning, notify: async (_: string, message: string) => { notices.push(message); } })
      : exports.AgyNative({ busy: !!busy.at(-1), setBusy: (value: string | null) => busy.push(value) });
    const buttons = new Map<string, any>();
    function visit(child: any): void {
      if (Array.isArray(child)) return child.forEach(visit);
      if (!child?.props) return;
      if (child.type === "button") buttons.set(launch ? child.props.children.at(-1) : child.props.children, child.props);
      visit(child.props.children);
    }
    visit(tree);
    return { buttons, text: JSON.stringify(tree) };
  }
  render();
  return {
    render, busy, notices, prompts, events, tick: () => poll?.(), focus: () => listeners.get("focus")?.(),
    restart: () => listeners.get("agy-desktop-changed")?.(),
    unmount: () => effects.forEach(({ cleanup }) => cleanup?.()),
  };
}

test("直连时丢弃旧账号，保留恢复入口，重启后重新读取原生会话", async () => {
  let calls = 0;
  const app = mount(async (_cmd, args) => {
    assert.equal(args.target, null);
    if (++calls === 2) throw Error("请先恢复 AGY 原生登录并重启");
    return status("a", "session");
  });
  await flush();
  assert.ok(app.render().buttons.has("切换并重启"));
  await app.focus();
  assert.match(app.render().text, /请先恢复 AGY 原生登录并重启/);
  assert.ok(!app.render().buttons.has("切换并重启"));
  await app.tick();
  assert.equal(calls, 2);
  await app.restart();
  assert.equal(app.render().buttons.get("切换并重启").disabled, false);
  const source = read("./AgyConnection.tsx");
  assert.match(source, /nativeAccounts = isOfficialActive &&/);
  assert.match(source, /当前使用 API 直连。请先恢复官方订阅/);
  assert.doesNotMatch(source, /selectAgyDirect\(run, null\)\.then/);
});

test("首次探测失败会重查，连续不可读限次暂停，回到前台可恢复", async () => {
  let calls = 0;
  let ready = false;
  const app = mount(async (_cmd, args) => {
    assert.equal(args.target, null);
    if (++calls === 1) throw Error("unavailable");
    return ready ? status("a", "new") : status("", "", "unknown");
  });
  await flush();
  assert.match(app.render().text, /无法确认 AGY 桌面状态/);
  for (let i = 0; i < 25; i++) { await app.tick(); app.render(); }
  assert.equal(calls, 12);
  assert.match(app.render().text, /自动检测已暂停/);
  ready = true;
  await app.focus();
  assert.equal(app.render().buttons.get("切换并重启").disabled, false);
  assert.doesNotMatch(app.render().text, /自动检测已暂停/);
});

test("重启事件优先于仍未完成的旧探测，旧响应不能把账号重新锁为忙碌", async () => {
  let release!: (value: unknown) => void;
  let calls = 0;
  const app = mount(async () => {
    if (++calls === 2) return new Promise(resolve => { release = resolve; });
    return calls === 1 ? status("a", "old", "busy") : status("b", "new");
  });
  await flush();
  app.render();
  const old = app.tick();
  await app.restart();
  release(status("a", "old", "busy"));
  await old;
  assert.match(app.render().text, /model-b/);
  assert.equal(app.render().buttons.get("切换并重启").disabled, false);
});

test("启动前发现外部已打开 AGY，只更新状态；重新点击并确认后才按新进程标识重启", async () => {
  const expected: (string | null)[] = [];
  const app = mount(async (cmd, args) => {
    assert.equal(cmd, "agy_desktop");
    expected.push(args.expected);
    return expected.length === 1 ? "" : "host:2";
  }, true, true);
  await flush();
  const first = app.render().buttons.get("启动 AGY");
  first.onClick();
  first.onClick();
  await flush();
  assert.deepEqual(expected, [null, null]);
  assert.equal(app.prompts.length, 0);
  assert.match(app.notices[0], /桌面状态已更新/);
  assert.deepEqual(app.events, ["agy-desktop-changed"]);
  app.render().buttons.get("重启 AGY").onClick();
  await flush();
  assert.deepEqual(expected, [null, null, null, "host:2"]);
  assert.equal(app.prompts.length, 1);
});

test("首次检测失败可手动复核，启动竞态只读回状态，不会重放启动或重启", async () => {
  const expected: (string | null)[] = [];
  const app = mount(async (_cmd, args) => {
    expected.push(args.expected);
    if (expected.length === 1) throw Error("unavailable");
    if (args.expected !== null) throw Error("AGY 状态已改变，请刷新后重试");
    return expected.length >= 5 ? "host:3" : "";
  }, true, true);
  await flush();
  app.render().buttons.get("重新检测").onClick();
  await flush();
  assert.deepEqual(expected, [null, null]);
  app.render().buttons.get("启动 AGY").onClick();
  await flush();
  assert.deepEqual(expected, [null, null, null, "", null]);
  assert.ok(app.render().buttons.has("重启 AGY"));
  assert.equal(app.prompts.length, 0);
});

test("连续点重启与回焦只执行一次，等待新宿主期间显示进度，完成后可再次重启", async () => {
  let finish!: (value: string) => void;
  let host = "first";
  const mutations: string[] = [];
  const app = mount(async (_cmd, args) => {
    if (args.expected === null) return host;
    mutations.push(args.expected);
    return new Promise<string>(resolve => { finish = resolve; });
  }, true, true);
  await flush();
  for (const next of ["second", "third"]) {
    const button = app.render().buttons.get("重启 AGY");
    button.onClick();
    await flush();
    assert.ok(app.render().buttons.get("正在重启 AGY…").disabled);
    button.onClick();
    await app.focus();
    host = next;
    finish(next);
    await flush();
  }
  assert.deepEqual(mutations, ["first", "second"]);
  assert.equal(app.events.length, 2);
  assert.equal(app.render().buttons.get("重启 AGY").disabled, false);
  app.unmount();
});

test("已核实的运行任务阻止重启，空闲解除，不挡未启动桌面的首次启动", async () => {
  for (const id of ["host:2", ""]) {
    const calls: (string | null)[] = [];
    const app = mount(async (_cmd, args) => { calls.push(args.expected); return id; }, true, true);
    await flush();
    const busy = app.render(true);
    if (id) {
      assert.match(busy.text, /任务运行中/);
      const button = busy.buttons.get("重启 AGY");
      assert.equal(button.disabled, true);
      button.onClick();
      await flush();
      assert.deepEqual(calls, [null]);
      assert.equal(app.render(false).buttons.get("重启 AGY").disabled, false);
    } else assert.equal(busy.buttons.get("启动 AGY").disabled, false);
    app.unmount();
  }
});

test("窗口回焦时迟到的旧状态不覆盖新进程，取消重启不会写命令", async () => {
  let release!: (value: string) => void;
  const expected: (string | null)[] = [];
  const app = mount(async (_cmd, args) => {
    expected.push(args.expected);
    if (expected.length === 1) return new Promise<string>(resolve => { release = resolve; });
    return "host:2";
  }, false, true);
  await app.focus();
  release("");
  await flush();
  app.render().buttons.get("重启 AGY").onClick();
  await flush();
  assert.deepEqual(expected, [null, null, null]);
  assert.equal(app.prompts.length, 1);
  assert.deepEqual(app.events, []);
});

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

test("恢复官方后遇到旧中转和登录过渡状态，只读跟踪到新会话，不重放重启或切号", async () => {
  const states = ["ready", "unsupported", "identityConflict", "missingEmail", "invalidAuth", "ready"];
  let calls = 0;
  const ui = mount(async (cmd, args) => {
    assert.equal(cmd, "agy_native_accounts");
    assert.equal(args.target, null);
    assert.equal(args.session, null);
    const state = states[calls++];
    return state === "ready" ? status(calls === 1 ? "a" : "b", "s" + calls) : status("", "", state);
  });
  await flush();
  ui.render();
  await ui.restart();
  for (let i = 2; i < states.length; ++i) {
    assert.ok(ui.render().buttons.get("切换并重启").disabled);
    await ui.tick();
  }
  const current = ui.render();
  assert.match(current.text, /model-b/);
  assert.equal(current.buttons.get("切换并重启").disabled, false);
  await ui.tick();
  assert.equal(calls, states.length);
  ui.unmount();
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
