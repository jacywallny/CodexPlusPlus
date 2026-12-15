import * as modelEfforts from "./model-efforts.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { PRESETS } from "./presets.ts";
import * as catalogModel from "./provider-catalog.ts";
import * as model from "./gateway-model.ts";
import { providerForAgent } from "./gateway-scope.ts";

test("AGY 沿用 Codex 每一个模板的协议、地址和模型，独立保存", () => {
  const codex = catalogModel.catalogPresets("codex");
  const agy = catalogModel.catalogPresets("agy");
  for (const preset of codex) {
    const match = agy.find((item) => item.key === preset.key);
    assert.ok(match);
    const input = model.providerInput(catalogModel.catalogDraft("agy", match));
    assert.equal(input.protocol, preset.protocol);
    assert.equal(input.baseUrl, preset.baseUrl);
    assert.equal(input.model, preset.model);
    assert.equal(catalogModel.catalogSource("agy", match), "agy:preset:" + preset.key);
    assert.equal(catalogModel.catalogSource("codex", preset), "preset:" + preset.key);
  }
  const nanlab = agy.find((p) => p.key === "nanlab-agy");
  assert.ok(nanlab);
  assert.equal(catalogModel.catalogSource("agy", nanlab), "preset:nanlab-agy");
  assert.ok(model.providerInput(catalogModel.catalogDraft("agy", nanlab)).agyEfforts);
  assert.equal(catalogModel.catalogSource("agy", null), "agy:custom");
  assert.equal(catalogModel.catalogDraft("agy", null).protocol, "geminiNative");
  assert.equal(catalogModel.catalogDraft("codex", null).protocol, "chatCompletions");
});

// 渲染实际目录，防止仅共用了模型数据，界面仍过滤了非 Gemini 或订阅。
const source = ts.transpileModule(readFileSync(new URL("./GatewayProviders.tsx", import.meta.url), "utf8")
  + "\nexport { ProviderCatalog };", {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
type Node = { type: string; props: Record<string, any>; key?: string };
function catalog(pool: string, query = "") {
  const jsx = (type: string, props: Node["props"], key?: string) => ({ type, props, key });
  const passthrough = (x: unknown) => x;
  const modules: Record<string, unknown> = {
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-dom": { createPortal: passthrough },
    react: { useMemo: (f: () => unknown) => f(), useState: (v: unknown) => [v === "" ? query : v, () => {}] },
    "./model-efforts": modelEfforts,
    "./i18n": { t: passthrough },
    "./gateway-model": model,
    "./provider-catalog": catalogModel,
    "./gateway-scope": { providerForAgent },
    "./use-escape-layer": { useEscapeLayer: () => {} },
  };
  const exports: Record<string, any> = {};
  vm.runInNewContext(source, { exports, require: (key: string) => modules[key] ?? {}, document: { body: {} } });
  const root = exports.ProviderCatalog({
    pool, busy: null, onPreset: (p: model.GatewayPreset) => p.protocol, onLogin: passthrough,
    payload: {
      pool: [{ source: "preset:openai", poolOwner: "codex", baseUrl: "" }],
      subscriptions: [{ id: "antigravity", name: "Antigravity" }, { id: "other", name: "Other" }],
    },
  });
  const buttons = new Map<string, Node>();
  function visit(node: Node | Node[] | undefined): void {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node?.props) return;
    if (node.key && node.props.className === "gw-catalog-item") buttons.set(node.key, node);
    visit(node.props.children);
  }
  visit(root);
  return buttons;
}

test("AGY 目录包含 Codex 可见的全部按钮，标记不跨池，搜索可区分直连和网关", () => {
  const codex = catalog("codex");
  const agy = catalog("agy");
  for (const key of codex.keys()) assert.ok(agy.has(key), key);
  for (const key of ["openai", "anthropic", "ollama", "lm-studio", "custom", "login:copilot", "login:sub:other"]) {
    assert.ok(codex.has(key), key);
  }
  assert.ok(codex.get("openai")!.props.children[2]);
  assert.ok(!agy.get("openai")!.props.children[2]);
  assert.equal(agy.get("login:sub:antigravity")!.props.onClick(), "sub:antigravity");
  assert.equal(agy.get("anthropic")!.props.onClick(), "anthropicMessages");
  assert.equal(agy.get("openai")!.props.onClick(), "responses");
  assert.deepEqual([...catalog("agy", "可直连").keys()], ["nanlab-agy"]);
  const gateway = catalog("agy", "需网关");
  assert.ok(!gateway.has("nanlab-agy") && gateway.has("ollama") && gateway.has("login:chatgpt"));
});

test("AGY 的实际按钮覆盖 Codex 直连页模板，不受赞助到期时间影响", () => {
  const buttons = catalog("agy");
  for (const now of [new Date(2026, 11, 14), new Date(2031, 0, 1)]) {
    const agy = catalogModel.catalogPresets("agy", now);
    assert.equal(new Set(agy.map((p) => p.key)).size, agy.length);
    for (const p of PRESETS) {
      assert.ok(buttons.has(p.id), p.id);
      const item = agy.find((v) => v.key === p.id)!;
      assert.notEqual(item.section, "sponsor");
      assert.equal(item.protocol, p.protocol);
      assert.equal(item.model, p.model);
      assert.equal(item.baseUrl, p.baseUrl);
      assert.equal(buttons.get(p.id)!.props.onClick(), p.protocol);
    }
    for (const id of ["jojocode-max", "runapi", "apikeyfun", "cccccc-api", "tokenmy"]) {
      assert.equal(agy.find((v) => v.key === id)?.section, "relay");
      assert.equal(agy.find((v) => v.key === id)?.apiKeyUrl, undefined);
    }
  }
});
