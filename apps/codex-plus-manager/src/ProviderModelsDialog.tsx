/** 供应商的模型列表：手动增删、设默认模型，或用存下的凭据从上游刷新（订阅账号也能刷）。
 * 刷新只列出新增 / 已下架的模型，由用户决定加不加、删不删，保存后才写回。 */
import { AppSelect } from "./AppSelect";
import { modelFamilies, effortScale, expandFamilies } from "./model-efforts";
import { useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { Plus, RefreshCw, Star, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { t, tf } from "./i18n";
import { agyLevels, collapseAgyModels, providerDraftFromEntry, maskAccountName, splitModels, type GatewayPoolEntry } from "./gateway-model";
import { Avatar } from "./gateway-ui";
import { useEscapeLayer } from "./use-escape-layer";
import "./ProviderFormDialog.css";

/** 后端 `ModelDiff`，随状态一起摊平在结果里。 */
type CheckResult = { status: string; message: string; upstream?: string[]; added?: string[]; removed?: string[] };

const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

export function ProviderModelsDialog({
  entry,
  busy,
  onSave,
  onCancel,
}: {
  entry: GatewayPoolEntry;
  busy: boolean;
  onSave: (models: string[], defaultModel: string) => void;
  onCancel: () => void;
}) {
  const agy = providerDraftFromEntry(entry).agyEfforts;
  const normalize = (ids: string[]) => agy ? collapseAgyModels(ids) : ids;
  const [models, setModels] = useState<string[]>(() => normalize(entry.models));
  const [defaultModel, setDefaultModel] = useState(models[0] ?? "");
  // 后台检查已经发现的差异直接带进来，不用再点刷新。
  const [added, setAdded] = useState<string[]>(entry.upstreamNew ?? []);
  const [gone, setGone] = useState<string[]>(entry.upstreamGone ?? []);
  const [input, setInput] = useState("");
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const discovered = normalize(added);
  const byId = new Map(models.map(id => [id.toLowerCase(), id]));
  const pending = discovered.filter(model => !byId.has(model.toLowerCase()));
  // Keep a single stable card while individual tiers move between new and selected.
  const known = [...discovered, ...normalize(entry.models).filter(m => !gone.some(id => same(id, m)))];
  const families = modelFamilies([...known, ...models].map(id => byId.get(id.toLowerCase()) ?? id));
  const selected = modelFamilies(models);
  const selectedIds = new Set(models);
  const isTiered = (group: typeof families[number]) =>
    group.members.some(m => m.level) || !!(agy && agyLevels(group.name).length);
  const cards = families.filter(isTiered);
  const tierNames = new Set(cards.map(card => card.name));
  const plainNew = modelFamilies(pending).filter(group => !tierNames.has(group.name));
  const plainSelected = selected.filter(group => !tierNames.has(group.name));
  const available = modelFamilies(pending);
  const goneHere = normalize(gone).filter((model) => !discovered.some(item => same(item, model)) && models.some((item) => same(item, model)));

  useEscapeLayer(true, onCancel);

  const add = (list: string[]) => setModels((previous) => [...previous, ...normalize(list).filter((model) => !previous.some((item) => same(item, model)))]);
  const remove = (model: string) => setModels((previous) => previous.filter((item) => item !== model));
  const activeDefault = selectedIds.has(defaultModel) ? defaultModel : models[0];
  const tierCard = ({ name, members }: typeof families[number]) => {
    const managed = agy ? agyLevels(name) : [];
    const selectedHere = members.filter(m => selectedIds.has(m.id));
    const missing = members.filter(m => !selectedIds.has(m.id));
    const chosen = selectedHere.find(m => m.id === activeDefault);
    const defaultId = chosen?.id ?? selectedHere.find(m => m.level === "medium")?.id ?? selectedHere[0]?.id;
    const allGone = members.every(m => goneHere.some(item => same(item, m.id)));
    const addFamily = () => add(missing.map(m => m.id));
    const toggleVariant = (id: string) => {
      if (!selectedHere.length) {
        addFamily();
        if (!models.length) setDefaultModel(id);
      } else if (selectedIds.has(id)) remove(id);
      else add([id]);
    };
    const choices = members.some(m => !m.level) && !managed.length ? ["", ...effortScale] : effortScale;
    return (
      <div key={name} className="effort-row" data-gone={allGone}>
        <div className="effort-header">
          {selectedHere.length ? <code title={name}>{name}</code> : (
            <button type="button" className="effort-name" title={t("加入全部档位")} onClick={addFamily}><code>{name}</code></button>
          )}
          {allGone && <small>{t("上游已没有这个模型")}</small>}
          {selectedHere.length > 0 && (
            <button className="pf-star" type="button" aria-pressed={!!chosen}
              aria-label={tf("设 {0} 为默认模型", [name])} title={chosen ? t("默认模型") : t("设为默认模型")}
              onClick={() => setDefaultModel(defaultId ?? name)}><Star /></button>
          )}
          {managed.length ? <small>{tf("默认：{0}", [agy?.[name] ?? "medium"])}</small>
            : chosen && selectedHere.length > 1 ? (
              <AppSelect size="sm" label={t("默认等级")} value={chosen.id} menuWidth={150}
                onChange={setDefaultModel} options={selectedHere.map(m => ({
                  value: m.id, label: tf("默认：{0}", [m.level || t("自动")]),
                }))} />
            ) : null}
          {missing.length > 0 ? (
            <button type="button" className="effort-action" onClick={addFamily}>
              <Plus />{t("加入全部档位")}
            </button>
          ) : (
            <button type="button" className="effort-action" aria-label={tf("移除 {0}", [name])}
              onClick={() => setModels(previous => previous.filter(id => !members.some(m => m.id === id)))}>
              <X />{t("移除")}
            </button>
          )}
        </div>
        <div className="effort-choices" role="group" aria-label={tf("{0} 思考档位", [name])}>
          {choices.map(level => {
            const member = members.find(m => m.level === level);
            const supported = managed.length ? managed.includes(level) : !!member;
            const gone = member && goneHere.some(item => same(item, member.id));
            if (!member || managed.length) {
              return <span key={level} data-active={supported} aria-hidden={!supported}>{level}</span>;
            }
            const id = member.id;
            const picked = selectedIds.has(id);
            return <button key={level} type="button" aria-pressed={picked} data-active={picked} data-gone={gone}
              title={gone ? t("上游已没有这个模型") : id} aria-label={picked ? tf("移除 {0}", [id]) : id}
              onClick={() => toggleVariant(id)}>{level || t("自动")}</button>;
          })}
        </div>
      </div>
    );
  };
  const commitInput = () => {
    if (input.trim()) add(expandFamilies(splitModels(input), known));
    setInput("");
  };

  const refresh = async () => {
    setChecking(true);
    setNote(null);
    try {
      const result = await invoke<CheckResult>("check_gateway_provider_models", { id: entry.id });
      if (result.status === "ok" && result.upstream) {
        const upstream = normalize(result.upstream);
        // 和对话框里当前的列表比（可能已经手动改过）。
        setAdded(upstream);
        setGone(models.filter((model) => !upstream.some((item) => same(item, model))));
        setNote({ tone: "ok", text: tf("上游有 {0} 个模型", [modelFamilies(upstream).length]) });
      } else {
        setNote({ tone: "error", text: result.message });
      }
    } catch (error) {
      setNote({ tone: "error", text: String(error) });
    } finally {
      setChecking(false);
    }
  };

  return createPortal(
    <div className="gw-modal-backdrop gw-portal" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <form
        className={cards.length ? "pf-modal pf-reasoning-modal" : "pf-modal"}
        onSubmit={(event) => {
          event.preventDefault();
          onSave(models, models.some((model) => model === defaultModel) ? defaultModel : models[0] ?? "");
        }}
      >
        <header className="pf-head">
          <Avatar baseUrl={entry.baseUrl} name={entry.name} />
          <div>
            <strong>{tf("{0} 的模型", [maskAccountName(entry.name)])}</strong>
            <small>{t("Agent 请求这些模型名时会路由到这个供应商")}</small>
          </div>
          <button aria-label={t("关闭")} className="pf-icon" onClick={onCancel} type="button"><X /></button>
        </header>

        <div className="pf-body">
          <section className="pf-section">
            <h4>
              {t("模型")}<em>{selected.length}</em>
              <button className="pf-action" disabled={checking} onClick={() => void refresh()} title={t("用已保存的 Key 或登录重新获取")} type="button">
                <RefreshCw className={checking ? "animate-spin" : ""} />{checking ? t("获取中…") : t("从上游刷新")}
              </button>
            </h4>
            {note ? <p className="pf-note" data-tone={note.tone}>{note.text}</p> : null}

            {pending.length ? (
              <div className="pf-model-diff" data-kind="added">
                <span>{tf("上游新增 {0}", [available.length])}</span>
                {plainNew.map(({ name }) => (
                  <button className="pf-chip pf-chip-new" key={name} onClick={() => add([name])} title={t("加入列表")} type="button">
                    <Plus />{name}
                  </button>
                ))}
                <button className="pf-text-action" onClick={() => add(pending)} type="button">{t("全部加入")}</button>
              </div>
            ) : null}
            {goneHere.length ? (
              <div className="pf-model-diff" data-kind="gone">
                <span>{tf("上游已没有 {0}", [goneHere.length])}</span>
                <button className="pf-text-action" onClick={() => setModels((previous) => previous.filter((model) => !goneHere.some((item) => same(item, model))))} type="button">
                  {t("全部移除")}
                </button>
              </div>
            ) : null}

            {cards.length > 0 && <>
              <p className="pf-hint">{t("思考强度")}{cards.some(c => c.members.some(m => m.level)) && t(" · 首次加入会选中全部可用档位，之后可按档取消。")}</p>
              <div className="effort-catalog">{cards.map(tierCard)}</div>
            </>}
            <div className="pf-chips">
              {plainSelected.map(({ name: model }) => (
                <span className="pf-chip" data-default={model === activeDefault} data-gone={goneHere.some(item => same(item, model))} key={model}>
                  <button aria-label={tf("设 {0} 为默认模型", [model])} className="pf-star" onClick={() => setDefaultModel(model)} title={model === activeDefault ? t("默认模型") : t("设为默认模型")} type="button">
                    <Star />
                  </button>
                  <span title={goneHere.some(item => same(item, model)) ? t("上游已没有这个模型") : model}>{model}</span>
                  <button aria-label={tf("移除 {0}", [model])} className="pf-chip-remove" onClick={() => remove(model)} type="button"><X /></button>
                </span>
              ))}
              <input
                aria-label={t("添加模型")}
                className="pf-chip-input"
                onBlur={commitInput}
                onChange={(event) => setInput(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === ",") {
                    event.preventDefault();
                    commitInput();
                  }
                }}
                placeholder={models.length ? t("添加模型…") : t("输入模型名回车添加，或从上游刷新")}
                value={input}
              />
            </div>
            <p className="pf-hint">{t("星标是默认模型。新加的模型保存后会按公开价格表自动填价格。")}</p>
          </section>
        </div>

        <footer className="pf-foot">
          <span className="pf-error">{models.length ? "" : t("至少保留一个模型")}</span>
          <Button onClick={onCancel} size="sm" type="button" variant="ghost">{t("取消")}</Button>
          <Button disabled={busy || !models.length} size="sm" type="submit">{busy ? t("保存中") : t("保存")}</Button>
        </footer>
      </form>
    </div>,
    document.body,
  );
}
