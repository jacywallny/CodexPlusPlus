import { catalogDraft } from "./provider-catalog";
/** 网关「添加 / 编辑供应商」弹窗：连接（名称、协议、地址、多个 Key）、模型（从上游获取后勾选）、价格（按公开价格表自动填）；
 * 编辑时还能从这里打开上下文窗口弹窗。 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { Pencil, Plus, RefreshCw, Search, Star, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AppSelect } from "./AppSelect";
import { t, tf } from "./i18n";
import {
  agyLevels,
  agyName,
  collapseAgyModels,
  maskAccountName,
  presetHost,
  providerDraftFromEntry,
  proxyAddressError,
  validateProviderDraft,
  type GatewayPoolEntry,
  type GatewayPreset,
  type GatewayProtocol,
  type ProviderDraft,
} from "./gateway-model";
import { Avatar } from "./gateway-ui";
import { useEscapeLayer } from "./use-escape-layer";
import { lookupPublicPrices } from "./ProviderExtrasDialog";
import {
  addModel,
  defaultModel,
  draftKeys,
  draftModels,
  hasPrice,
  priceFromMatch,
  removeModel,
  withKeys,
  withModels,
} from "./provider-form-model";
import { windowSummary } from "./ProviderWindowsDialog";
import { expandFamilies, familyIds, searchFamilies, toggleFamily, modelFamilies } from "./model-efforts";
import { pendingPickerModels, pickerOutcome, pickerRows, type PickerRow } from "./provider-sync-model";
import "./ProviderFormDialog.css";
import { SubscriptionPolicyFields } from "./SubscriptionPolicyFields";
import { RelayHeaderRows } from "./RelayHeaderRows";
import { providerHeaderInputs } from "./relay-headers";

export type ProviderFormState = { mode: "preset"; preset: GatewayPreset } | { mode: "custom" } | { mode: "edit"; entry: GatewayPoolEntry };

type Result = { status: string; message: string };
const PROTOCOLS: Array<{ id: GatewayProtocol; label: string }> = [
  { id: "chatCompletions", label: "Chat" },
  { id: "responses", label: "Responses" },
  { id: "anthropicMessages", label: "Anthropic" },
  { id: "geminiNative", label: "Gemini" },
];

export function ProviderFormDialog({
  pool,
  form,
  busy,
  onSubmit,
  onCancel,
  agentPicks,
  windowsEntry,
  onEditWindows,
  credentialSettings,
}: {
  form: ProviderFormState;
  pool?: "codex" | "agy";
  busy: string | null;
  onSubmit: (draft: ProviderDraft) => void;
  onCancel: () => void;
  /** 新添加时显示「给哪些 Agent 用」，编辑时传「给这些 Agent 用」的开关行。 */
  agentPicks?: ReactNode;
  /** 编辑时：这个供应商的最新数据（显示已填的上下文窗口）。新添加时不传，模型还没保存，不显示窗口入口。 */
  windowsEntry?: GatewayPoolEntry;
  /** 编辑时打开上下文窗口弹窗，按弹窗里正在编辑的模型列表列出。 */
  onEditWindows?: (models: string[]) => void;
  credentialSettings?: ReactNode;
}) {
  const editing = form.mode === "edit";
  const subscriptionEditing = form.mode === "edit" && form.entry.account === "chatgpt";
  const preset = form.mode === "preset" ? form.preset : null;
  const [draft, setDraft] = useState<ProviderDraft>(() => {
    if (form.mode === "edit") return providerDraftFromEntry(form.entry);
    return catalogDraft(pool, preset);
  });
  // 价格在供应商池的详情里按模型编辑；新添加时按公开价格表给每个模型悄悄填上（查不到的不填）。
  const autoPrice = useRef(!editing && !hasPrice(draft));
  const [fetching, setFetching] = useState(false);
  const [fetchNote, setFetchNote] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [picker, setPicker] = useState<PickerState | null>(null);
  const [modelInput, setModelInput] = useState("");
  const update = (patch: Partial<ProviderDraft>) => setDraft((previous) => ({ ...previous, ...patch }));
  const fetchedIds = useRef<{ url: string; protocol: string; ids: string[] } | null>(null);
  const pendingModels = pendingPickerModels(picker);
  const submitDraft = pendingModels ? withModels(draft, pendingModels) : draft;
  const validation = subscriptionEditing
    ? (!submitDraft.name.trim() ? "名称不能为空" : proxyAddressError(submitDraft.proxy))
    : validateProviderDraft(submitDraft, editing);
  const keys = draftKeys(draft);
  const models = draftModels(draft);
  const agy = draft.protocol === "geminiNative" ? draft.agyEfforts : undefined;
  const chosenModel = defaultModel(draft);
  const typedModel = (previous: ProviderDraft) => {
    const last = fetchedIds.current;
    const upstream = last && last.url === previous.baseUrl.trim() && last.protocol === previous.protocol ? last.ids : [];
    const ids = expandFamilies(draftModels({ ...previous, modelList: modelInput }), upstream);
    return addModel(previous, ids.join("\n"));
  };
  const firstKey = keys.map((key) => key.trim()).find(Boolean) ?? "";
  const headerCount = (draft.customHeaders ?? []).filter((row) => row.key.trim()).length;
  const canFetch = (subscriptionEditing || (Boolean(draft.baseUrl.trim()) && (Boolean(firstKey) || editing))) && !fetching;

  // Esc 栈：「从上游获取」的勾选列表开着时 Esc 先收起列表。
  useEscapeLayer(true, onCancel);

  const lookupPrices = async (list: string[], baseUrl: string) => {
    const found = await lookupPublicPrices(baseUrl, list);
    if (!autoPrice.current) return;
    const modelPrices = Object.fromEntries(Object.entries(found).map(([model, match]) => [model, priceFromMatch(match)]));
    setDraft((previous) => ({ ...previous, modelPrices }));
  };

  // 地址或模型列表变了就重新查价（停顿半秒再查，打字时不反复请求）。
  const modelKey = models.join("\n");
  useEffect(() => {
    if (!autoPrice.current || !models.length || !draft.baseUrl.trim()) return;
    const timer = window.setTimeout(() => void lookupPrices(models, draft.baseUrl.trim()), 500);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.baseUrl, modelKey]);

  const fetchModels = async () => {
    setFetching(true);
    setFetchNote(null);
    try {
      const result = await invoke<Result & { models?: string[] }>("fetch_provider_models", {
        baseUrl: draft.baseUrl.trim(),
        protocol: draft.protocol,
        apiKey: firstKey,
        providerId: form.mode === "edit" ? form.entry.id : null,
        // 弹窗里正在编辑的请求头（#3075）：有的中转不带指定头连模型列表都不给。
        customHeaders: subscriptionEditing ? null : providerHeaderInputs(draft.customHeaders ?? []),
      });
      const fetched = agy ? collapseAgyModels(result.models ?? []) : result.models ?? [];
      if (result.status !== "ok" || !fetched.length) {
        setFetchNote({ tone: "error", text: result.message });
      } else {
        // 不论多少都让用户挑（#2785）：已在列表里的默认勾上（取消勾选表示移除），上游新增的默认不勾。
        fetchedIds.current = { url: draft.baseUrl.trim(), protocol: draft.protocol, ids: fetched };
        setPicker({ rows: pickerRows(models, fetched), selected: new Set(models), query: "", fetched: fetched.length });
      }
    } catch (error) {
      setFetchNote({ tone: "error", text: String(error) });
    } finally {
      setFetching(false);
    }
  };

  const title = form.mode === "edit" ? tf("编辑 {0}", [maskAccountName(form.entry.name)]) : preset ? tf("添加 {0}", [preset.name]) : t("添加自定义供应商");
  const subtitle = subscriptionEditing ? t("ChatGPT 订阅账号") : preset?.apiKeyUrl ? tf("在 {0} 获取 Key", [presetHost(preset.apiKeyUrl)]) : editing ? tf("现有 {0} 个 Key", [form.entry.keyCount]) : t("OpenAI / Anthropic / Gemini 原生接口");
  // 编辑时已保存的 Key 只列打码后的样子，增删、替换在供应商池详情的「Key」一行里单独做（#2782）；
  // 旧版后端没给 Key 列表时仍是「留空表示不改」的输入框。
  const savedKeys = form.mode === "edit" ? form.entry.keys ?? [] : [];
  const keyHint = editing ? (savedKeys.length ? t("在供应商详情的「Key」一行里单独替换、删除或添加") : t("留空表示不改")) : preset?.defaultKey ? t("本机服务不校验 Key，保留默认值即可") : t("多个自动轮换");

  return createPortal(
    <div className="gw-modal-backdrop gw-portal" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <form
        className="pf-modal"
        onSubmit={(event) => {
          event.preventDefault();
          if (validation) return;
          if (pendingModels) {
            setDraft(submitDraft);
            setPicker(null);
          }
          onSubmit({ ...submitDraft, model: defaultModel(submitDraft) });
        }}
      >
        <header className="pf-head">
          {preset || editing ? <Avatar baseUrl={draft.baseUrl} name={preset?.name ?? draft.name} /> : <span className="gw-avatar gw-avatar-plus"><Plus className="h-4 w-4" /></span>}
          <div>
            <strong>{title}</strong>
            <small>{subtitle}</small>
          </div>
          <button aria-label={t("关闭")} className="pf-icon" onClick={onCancel} type="button"><X /></button>
        </header>

        <div className="pf-body">
          <section className="pf-section">
            <h4>{t("连接")}</h4>
            {pool === "agy" && !subscriptionEditing && <small className="pf-hint">
              {draft.protocol === "geminiNative" && !draft.proxy?.trim() && !headerCount
                ? t("Gemini 原生协议可使用直连。") : t("此配置需要 AGY 网关，保存后不会自动切换连接方式。")}
            </small>}
            <div className="pf-grid">
              <label className="pf-field">
                <span>{t("名称")}</span>
                <Input onChange={(event) => update({ name: event.currentTarget.value })} value={draft.name} />
              </label>
              {!subscriptionEditing ? <div className="pf-field">
                <span>{t("协议")}</span>
                <div className="pf-seg" role="radiogroup" aria-label={t("协议")}>
                  {PROTOCOLS.filter((item) => pool !== "codex" || item.id !== "geminiNative").map((item) => (
                    <button aria-checked={draft.protocol === item.id} data-active={draft.protocol === item.id} key={item.id} onClick={() => update({ protocol: item.id })} role="radio" type="button">
                      {item.label}
                    </button>
                  ))}
                </div>
              </div> : null}
            </div>
            {!subscriptionEditing ? <>
            <label className="pf-field">
              <span>{t("地址")}</span>
              <Input className="pf-mono" onChange={(event) => update({ baseUrl: event.currentTarget.value })} placeholder={draft.protocol === "geminiNative" ? "https://generativelanguage.googleapis.com" : "https://api.example.com/v1"} value={draft.baseUrl} />
              {draft.protocol === "geminiNative" ? <small className="pf-hint">{agy
                ? t("请使用 Antigravity 分组密钥。发送请求时自动匹配完整模型 ID。")
                : t("Gemini 原生协议。填根地址或 /v1beta 地址，网关会自动拼接模型和请求方法。")}</small> : null}
            </label>
            <div className="pf-field">
              <span>{t("API Key")} <small>{keyHint}</small></span>
              {savedKeys.length ? (
                <div className="pf-chips">
                  {savedKeys.map((key) => <span className="pf-chip" key={key.id}><span className="pf-mono">{key.masked}</span></span>)}
                </div>
              ) : null}
              {savedKeys.length ? null : keys.map((key, index) => (
                <div className="pf-key" key={index}>
                  <Input
                    autoComplete="off"
                    autoFocus={index === 0 && Boolean(preset && !preset.defaultKey)}
                    className="pf-mono"
                    onChange={(event) => {
                      // 先取值再进 updater：updater 延迟执行时 currentTarget 已为 null，会抛错白屏
                      const value = event.currentTarget.value;
                      setDraft((previous) => withKeys(previous, draftKeys(previous).map((item, position) => (position === index ? value : item))));
                    }}
                    placeholder={editing ? t("不改就留空") : "sk-..."}
                    spellCheck={false}
                    type="password"
                    value={key}
                  />
                  {keys.length > 1 ? (
                    <button aria-label={t("删除这个 Key")} className="pf-icon" onClick={() => setDraft((previous) => withKeys(previous, draftKeys(previous).filter((_, position) => position !== index)))} type="button"><X /></button>
                  ) : null}
                </div>
              ))}
              {savedKeys.length ? null : (
                <button className="pf-link" onClick={() => setDraft((previous) => withKeys(previous, [...draftKeys(previous), ""]))} type="button">
                  <Plus />{t("再加一个 Key")}
                </button>
              )}
            </div>
            </> : (
              <label className="pf-field">
                <span>{t("HTTP 代理")}</span>
                <Input onChange={(event) => update({ proxy: event.currentTarget.value })} placeholder="http://127.0.0.1:7890" value={draft.proxy} />
              </label>
            )}
          </section>

          <section className="pf-section">
            <h4>
              {t("模型")}<em>{modelFamilies(models).length}</em>
              <button className="pf-action" disabled={!canFetch} onClick={() => void fetchModels()} title={canFetch ? t("请求供应商的 /v1/models") : t("先填地址和 API Key")} type="button">
                <RefreshCw className={fetching ? "animate-spin" : ""} />{fetching ? t("获取中…") : t("从上游获取")}
              </button>
            </h4>
            {fetchNote ? <p className="pf-note" data-tone={fetchNote.tone}>{fetchNote.text}</p> : null}
            {picker ? (
              <ModelPicker
                onApply={(chosen, added, removed) => {
                  setDraft((previous) => withModels(previous, chosen));
                  setPicker(null);
                  setFetchNote({ tone: "ok", text: tf("已选 {0} 个模型（新增 {1}，移除 {2}）", [chosen.length, added, removed]) });
                }}
                picker={picker}
                setPicker={setPicker}
              />
            ) : null}
            <div className="pf-chips" data-agy={Boolean(agy)}>
              {modelFamilies(models).map(({ name, members }) => {
                if (members.some(m => m.level)) {
                  const current = members.find(m => m.id === chosenModel);
                  return <span className="pf-chip effort-selected" key={name} data-default={!!current}>
                    <button type="button" className="pf-star" title={t("设为默认模型")} aria-label={tf("设 {0} 为默认模型", [name])}
                      onClick={() => update({ model: members.find(m => m.level === "medium")?.id ?? members[0].id })}><Star /></button>
                    <span>{name}</span>
                    {members.map(m => <button className="effort-option" key={m.id} title={m.id} type="button"
                      aria-pressed={chosenModel === m.id} onClick={() => update({ model: m.id })}>{m.level || t("自动")}</button>)}
                    <button aria-label={tf("移除 {0}", [name])} className="pf-chip-remove" type="button"
                      onClick={() => setDraft(previous => withModels(previous, draftModels(previous).filter(id => !members.some(m => m.id === id))))}><X /></button>
                  </span>;
                }
                const model = members[0].id;
                return (
                <span className="pf-chip" data-family={agy && agyLevels(model).length ? model : undefined} data-default={model === chosenModel} key={model}>
                  <button aria-label={tf("设 {0} 为默认模型", [model])} className="pf-star" onClick={() => update({ model })} title={model === chosenModel ? t("默认模型") : t("设为默认模型")} type="button">
                    <Star />
                  </button>
                  <span title={model}>{agy ? agyName(model) : model}</span>
                  {agy && agyLevels(model).length > 0 ? (
                    <span className="pf-seg" role="radiogroup" aria-label={tf("{0} 思考档位", [agyName(model)])}>
                      {agyLevels(model).map((level) => {
                        const active = (agy[model] ?? "medium") === level;
                        return <button key={level} type="button" role="radio" aria-checked={active} data-active={active}
                          onClick={() => update({ agyEfforts: { ...agy, [model]: level } })}>
                          {level === "xhigh" ? "XHigh" : level[0].toUpperCase() + level.slice(1)}
                        </button>;
                      })}
                    </span>
                  ) : null}
                  <button aria-label={tf("移除 {0}", [model])} className="pf-chip-remove" onClick={() => setDraft((previous) => removeModel(previous, model))} type="button"><X /></button>
                </span>
                );
              })}
              <input
                aria-label={t("添加模型")}
                className="pf-chip-input"
                onBlur={() => { if (modelInput.trim()) { setDraft(typedModel); setModelInput(""); } }}
                onChange={(event) => setModelInput(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === ",") {
                    event.preventDefault();
                    if (modelInput.trim()) setDraft(typedModel);
                    setModelInput("");
                  }
                }}
                placeholder={models.length ? t("添加模型…") : t("输入模型名回车添加，或从上游获取")}
                value={modelInput}
              />
            </div>
            <p className="pf-hint">{agy ? t("星标选择默认模型。右侧设置默认思考档位，单次对话的选择优先。") : t("星标是默认模型；Agent 请求这些模型名时会路由到这个供应商。")}</p>
            {/* 编辑时：加完模型顺手设上下文窗口（#2785），复用详情里的窗口弹窗，按这里正在编辑的模型列表列出。 */}
            {windowsEntry && onEditWindows ? (
              <div className="pf-windows-entry">
                <span>{t("上下文窗口")}</span>
                <span className="pf-windows-summary">{windowSummary({ ...windowsEntry, models }) || t("未填写，用模型自带资料")}</span>
                <button className="pf-link" disabled={!models.length || busy !== null} onClick={() => onEditWindows(models)} type="button">
                  <Pencil />{t("编辑上下文窗口")}
                </button>
              </div>
            ) : null}
          </section>

          {!subscriptionEditing || draft.protocol === "responses" ? (
            <section className="pf-section">
              <h4>{t("兼容")}</h4>
              {draft.protocol === "responses" ? (
                <label className="pf-switch">
                  <input type="checkbox" checked={draft.historyImageCompress === true}
                    onChange={(event) => update({ historyImageCompress: event.currentTarget.checked, imageCompress: false })} />
                  <span><strong>{t("仅压缩历史工具截图")}</strong>
                    <small>{t("HTTP Responses 工具内嵌图片合计达到 4 MiB 后，只压缩较早的截图，最长边 960 像素。保留用户图片和最近两批截图。与大图压缩互斥，可能损失细节。")}</small>
                  </span>
                </label>
              ) : null}
              <label className="pf-switch">
                  <input
                    checked={draft.zstdRequestCompression === true}
                    onChange={(event) => update({ zstdRequestCompression: event.currentTarget.checked })}
                    type="checkbox"
                  />
                  <span>
                    <strong>{t("上游 Zstd 请求体压缩")}</strong>
                    <small>{t("仅在上游支持 Zstd 时开启。无损压缩 HTTP JSON 请求，若上游返回 415，将用未压缩的请求重试一次。")}</small>
                  </span>
              </label>
              <div className="pf-field">
                <span>{t("专属压缩模型")}</span>
                <AppSelect
                  ariaLabel={t("专属压缩模型")}
                  onChange={(value) => update({ compactionModel: value })}
                  options={[
                    { value: "", label: t("沿用全局压缩模型（默认）") },
                    { value: "self", label: t("跟随当前主模型（不切换）") },
                    ...models.filter((model) => model !== "self" && model !== "off").map((model) => ({ value: model, label: model })),
                  ]}
                  placeholder={t("自定义模型")}
                  size="sm"
                  value={draft.compactionModel ?? ""}
                />
                <Input
                  aria-label={t("自定义模型 ID")}
                  value={draft.compactionModel ?? ""}
                  onChange={(event) => update({ compactionModel: event.currentTarget.value })}
                  placeholder={t("可填写模型名或供应商 ID/模型名")}
                />
                <small>{t("上下文压缩优先使用此模型。留空沿用全局设置，填 self 跟随当前主模型。")}</small>
              </div>
              {!subscriptionEditing ? (
                <label className="pf-switch">
                  <input
                    checked={draft.imageCompress === true}
                    onChange={(event) => update({ imageCompress: event.currentTarget.checked, historyImageCompress: false })}
                    type="checkbox"
                  />
                  <span>
                    <strong>{t("压缩随请求发送的大图")}</strong>
                    <small>{t("通过本地代理压缩原样发送的大型内联图片，支持 JPEG、PNG 和静态 WebP。压缩可以减小截图和历史图片占用的请求体，也可能降低图片清晰度。默认关闭。")}</small>
                  </span>
                </label>
              ) : null}
              {draft.protocol === "responses" ? <>
              <label className="pf-switch">
                <input
                  checked={draft.stripImageGenerationTool === true}
                  onChange={(event) => update({ stripImageGenerationTool: event.currentTarget.checked })}
                  type="checkbox"
                />
                <span>
                  <strong>{t("移除请求里的托管生图工具（image_generation）")}</strong>
                  <small>{t("Codex 每次请求都会带上托管生图工具，不支持生图的中转会整条请求返回 403 或报错。开启后转发给这个供应商前从 tools 里去掉它（及指向它的 tool_choice）。默认关闭。")}</small>
                </span>
              </label>
              <label className="pf-switch">
                <input
                  checked={draft.stripResponsesImageDetail === true}
                  onChange={(event) => update({ stripResponsesImageDetail: event.currentTarget.checked })}
                  type="checkbox"
                />
                <span>
                  <strong>{t("移除 Responses 图片 detail 字段")}</strong>
                  <small>{t("部分 Responses 上游不认 OpenAI 的 input_image.detail，只会返回泛化的参数错误。开启后转发前从普通消息和工具输出里的图片块删除 detail。默认关闭。")}</small>
                </span>
              </label>
              <label className="pf-switch">
                <input
                  checked={draft.disableToolSearch === true}
                  onChange={(event) => update({ disableToolSearch: event.currentTarget.checked })}
                  type="checkbox"
                />
                <span>
                  <strong>{t("不发送 tool_search")}</strong>
                  <small>{t("上游不认 Codex 的 tool_search 工具（实际聊天会返回 400）时开启：模型目录关闭 supports_search_tool，Codex 改为直接列出 MCP 工具。默认关闭。")}</small>
                </span>
              </label>
              </> : null}
            </section>
          ) : null}
          {/* 自定义请求头（#3075）：和直连模式「高级兼容选项」里的同一套编辑行与规则；订阅账号的请求头由 Codex++ 自己定，不开放。 */}
          {!subscriptionEditing ? (
            <section className="pf-section">
              <div className="pf-field">
                <span>{t("Multi Agent 协议")}</span>
                <AppSelect
                  onChange={(value) => update({ multiAgent: value === "auto" ? "" : value })}
                  options={[
                    { value: "auto", label: t("自动（推荐）") },
                    { value: "v1", label: t("v1（经典，转 Chat 中转适用）") },
                    { value: "v2", label: t("v2（新版，需上游支持加密载荷）") },
                  ]}
                  size="sm"
                  value={draft.multiAgent || "auto"}
                />
              </div>
              <h4>{t("自定义请求头")}{headerCount ? <em>{headerCount}</em> : null}</h4>
              <div className="relay-custom-headers">
                <RelayHeaderRows onChange={(customHeaders) => update({ customHeaders })} rows={draft.customHeaders ?? []} />
              </div>
              <p className="pf-hint">{t("测试连接、获取模型和实际请求都会带上。Host、Content-Length 等传输头不能覆盖；配置 Authorization 时以它为准，不再注入 API Key。")}</p>
            </section>
          ) : null}
          {subscriptionEditing ? (
            <SubscriptionPolicyFields disabled={busy !== null} onChange={(subscriptionPolicy) => update({ subscriptionPolicy })} quota={form.mode === "edit" ? form.entry.quota : null} value={draft.subscriptionPolicy} />
          ) : null}
          {credentialSettings}
        </div>

        {agentPicks ? <div className="pf-agents">{agentPicks}</div> : null}
        <footer className="pf-foot">
          <span className="pf-error">{validation ? t(validation) : ""}</span>
          <Button onClick={onCancel} size="sm" type="button" variant="ghost">{t("取消")}</Button>
          <Button disabled={busy !== null || Boolean(validation)} size="sm" type="submit">{busy ? t("保存中") : editing ? t("保存") : t("添加到供应商池")}</Button>
        </footer>
      </form>
    </div>,
    document.body,
  );
}

export type PickerState = { rows: PickerRow[]; selected: Set<string>; query: string; fetched: number };

/** 「从上游获取」的勾选列表：先列已在列表里的（默认勾上，取消勾选表示移除；上游没有的标出来），
 * 再列上游新增的（默认不勾）。可搜索，「全选 / 全不选」只作用于搜索结果里的新增模型。 */
export function ModelPicker({
  picker,
  setPicker,
  onApply,
}: {
  picker: PickerState;
  setPicker: (next: PickerState | null) => void;
  onApply: (models: string[], added: number, removed: number) => void;
}) {
  const visible = useMemo(() => searchFamilies(picker.rows.map(row => row.model), picker.query), [picker.rows, picker.query]);
  const indexed = new Map(picker.rows.map(row => [row.model, row]));
  const visibleNew = visible.flatMap(familyIds).filter(id => !indexed.get(id)?.inList);
  const outcome = pickerOutcome(picker.rows, picker.selected);
  // 勾选列表也是一层：Esc 只收起它，不关掉整个表单。
  useEscapeLayer(true, () => setPicker(null));
  const tag = (row: PickerRow) => {
    if (row.inList && !picker.selected.has(row.model)) return { text: t("将移除"), tone: "remove" };
    if (row.inList && !row.upstream) return { text: t("上游没有"), tone: "gone" };
    if (row.inList) return { text: t("已在列表"), tone: undefined };
    return picker.selected.has(row.model) ? { text: t("将加入"), tone: "add" } : null;
  };
  return (
    <div className="pf-picker">
      <div className="pf-picker-head">
        <Search />
        <input
          autoFocus
          onChange={(event) => setPicker({ ...picker, query: event.currentTarget.value })}
          onKeyDown={(event) => {
            // 这个搜索框在表单里：回车只是搜索，不能提交整个表单。
            if (event.key === "Enter") event.preventDefault();
          }}
          placeholder={tf("上游有 {0} 个模型，搜索后勾选", [picker.fetched])}
          value={picker.query}
        />
        <button className="pf-link" disabled={!visibleNew.length} onClick={() => setPicker({ ...picker, selected: new Set([...picker.selected, ...visibleNew]) })} title={t("勾选搜索结果里所有新增的模型")} type="button">{t("全选新增")}</button>
        <button className="pf-link" disabled={!visibleNew.some((model) => picker.selected.has(model))} onClick={() => setPicker({ ...picker, selected: new Set([...picker.selected].filter((model) => !visibleNew.includes(model))) })} title={t("取消勾选搜索结果里新增的模型，已在列表里的不动")} type="button">{t("全不选新增")}</button>
      </div>
      <div className="pf-picker-list">
        {visible.slice(0, 500).map(group => {
          const ids = familyIds(group);
          const row = indexed.get(ids[0]);
          const label = ids.length === 1 && row ? tag(row) : null;
          const checked = ids.every(id => picker.selected.has(id));
          const picked = ids.some(id => picker.selected.has(id));
          return (
            <label data-in-list={ids.some(id => indexed.get(id)?.inList)} key={group.name}>
              <input checked={checked} ref={el => { if (el) el.indeterminate = picked && !checked; }}
                onChange={() => setPicker({ ...picker, selected: toggleFamily(picker.selected, ids) })} type="checkbox" />
              <span title={ids.join(", ")}>{group.name}</span>
              {group.members.some(m => m.level) && <small className="effort-summary">{group.members.map(m => m.level || t("自动")).join(" · ")}</small>}
              {label ? <span className="pf-picker-tag" data-tone={label.tone}>{label.text}</span> : null}
            </label>
          );
        })}
        {!visible.length ? <span className="pf-picker-empty">{t("没有匹配的模型")}</span> : null}
      </div>
      <div className="pf-picker-foot">
        <span className="pf-sync-summary">{tf("新增 {0} · 移除 {1}", [outcome.added, outcome.removed])}</span>
        <button className="pf-link" onClick={() => setPicker(null)} type="button">{t("取消")}</button>
        <Button disabled={!outcome.models.length} onClick={() => onApply(outcome.models, outcome.added, outcome.removed)} size="sm" type="button">
          {tf("使用选中的 {0} 个", [outcome.models.length])}
        </Button>
      </div>
    </div>
  );
}
