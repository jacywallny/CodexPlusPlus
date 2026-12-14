import { useEffect, useMemo, useState } from "react";
import { AgentDisconnectDialog } from "./AgentDisconnectDialog";
import { AgentRow } from "./GatewayAgents";
import { AgyLaunch, AgyMix, selectAgyDirect } from "./AgyConnection";
import { AgyNative } from "./AgyNative";
import { agentPayload } from "./gateway-scope";
import { maskAccountName, type GatewayPoolEntry } from "./gateway-model";
import { agyAccountChoice } from "./agy-mix";
import { ProvidersView } from "./GatewayProviders";
import { publishGatewayPayload, useGatewayPayload } from "./gateway-store";
import { makeRun, Switch, type Notify } from "./gateway-ui";
import { CxRow } from "./cx-layout";
import type { GatewayAgentId } from "./gateway-model";
import { bindingFromDraft, draftFromBinding, groupModelId, validateDraft } from "./gateway-model";
import { t } from "./i18n";

/** Read the same pool as the local service. Each Agent controls only its own binding. */
export function AgentProviders({ agent, notify, listedIds, onOpenPool, showConnection = true }: {
  agent: GatewayAgentId;
  notify: Notify;
  listedIds?: ReadonlySet<string>;
  onOpenPool?: () => void;
  showConnection?: boolean;
}) {
  const shared = useGatewayPayload(10000);
  const payload = useMemo(() => agentPayload(shared, agent), [shared, agent]);
  const [busy, setBusy] = useState<string | null>(null);
  const [tab, setTab] = useState<"providers" | "groups">("providers");
  const [expanded, setExpanded] = useState(false);
  const run = makeRun(setBusy, publishGatewayPayload, notify);
  const client = payload?.agents.find((item) => item.agent === agent);
  const code = agent === "claude";
  const connected = client?.enabled === true;
  const agy = agent === "agy";
  const agyDirect = agy && !connected;
  const previousAgy = payload?.gateway.bindings.agy;
  const agyAccounts = payload?.pool.filter((p) => p.account === "sub:antigravity" && !previousAgy?.poolExclude?.includes(p.id)) ?? [];
  const useAgyAccount = async (entry: GatewayPoolEntry) => {
    const item = agyAccountChoice(payload, entry);
    if (!item?.providerModel || !connected) return;
    const draft = { ...draftFromBinding(previousAgy), model: item.providerModel };
    await run("agy-account", "save_gateway_binding", { agent, binding: bindingFromDraft(draft, previousAgy, item) }, t("设置 AGY 网关默认账号"));
  };
  const [direct, setDirect] = useState(false);
  useEffect(() => { setDirect(code && client !== undefined && !connected); }, [code, client?.agent, connected]);
  const [pendingProvider, setPendingProvider] = useState<string | null>(null);
  const useDirect = (id: string, previewToken?: string) =>
    run("direct:" + id, "use_claude_code_pool_provider", { id, previewToken }, t("Claude Code 直连"));
  const pickDirect = (id: string) => {
    if (connected || client?.requiresDisconnectPreview) setPendingProvider(id);
    else void useDirect(id);
  };
  const selectGroup = async (id: string) => {
    const previous = payload?.gateway.bindings[agent];
    const next = { ...draftFromBinding(previous), model: groupModelId(id) };
    const issue = validateDraft(next, payload, connected ? previous?.model : undefined, null);
    if (issue) { await notify(t("还不能接入"), t(issue), "warning"); return; }
    await run("group:" + id, "save_gateway_binding", { agent, binding: bindingFromDraft(next, previous) }, t("保存本地服务绑定"), connected);
  };
  return (
    <div className="cx-page gw-page" data-provider-agent={agent}>
      {showConnection && client ? (
        <div className={agy ? "gw-card cx-codex-connection" : "gw-card"}>
          <AgentRow agent={client} connectionPage={agy} onOpenPool={onOpenPool} busy={busy} expanded={expanded} notify={notify}
            onManage={() => setExpanded(false)} onToggleExpand={() => setExpanded(!expanded)} payload={payload} run={run} />
          {agy && connected && payload && typeof payload.gateway.agyLocalTitle === "boolean" ? (
            <CxRow title={t("本地生成会话标题")} detail={t("仅在接入网关时生效。按首条消息提取标题，最多 24 字。无法识别的请求照常转发。")}>
              <Switch
                label={t("本地生成会话标题")}
                on={payload.gateway.agyLocalTitle}
                pending={busy !== null}
                onToggle={() => void run("agy-local-title", "save_gateway_agy_local_title", { enabled: !payload.gateway.agyLocalTitle }, t("保存网关选项"), true)}
              />
            </CxRow>
          ) : null}
        </div>
      ) : null}
      {agy && client && payload && (agyDirect || agyAccounts.length > 0) ? <>
        <div className="gw-card">
          {agyDirect ? <CxRow title={t("Antigravity 官方登录")} detail={t("原生登录无需网关。恢复后重启 AGY，即可管理 Google 账号。")}>
            {client.agyDirectState === "provider" ? <button type="button" className="cx-secondary" disabled={busy !== null}
              onClick={() => void selectAgyDirect(run, null)}>{t("恢复原生登录")}</button>
              : client.agyDirectState === "native" ? <span>{t("原生模式")}</span> : null}
          </CxRow> : <>
            <CxRow title={t("Antigravity 订阅账号")} detail={t("选择新会话的默认账号和模型。不会切换 AGY 自身的 Google 登录。")} />
            {agyAccounts.map((entry) => {
              const choice = agyAccountChoice(payload, entry);
              const current = !!choice && previousAgy?.defaultModelSelection?.providerId === entry.id && !previousAgy.defaultModelSelection.providerRemoved;
              return <CxRow key={entry.id} title={maskAccountName(entry.name)} detail={choice?.label ?? t("请先启用账号并将其加入 AGY 供应商池")}>
                <button type="button" className="cx-secondary" disabled={busy !== null || current || !choice || !!entry.subscriptionBlockReason}
                  title={entry.subscriptionBlockReason ?? undefined} onClick={() => void useAgyAccount(entry)}>{current ? t("默认账号") : t("设为默认")}</button>
              </CxRow>;
            })}
          </>}
          {agyDirect && client.agyDirectState === "native" ? <AgyNative busy={busy !== null} setBusy={setBusy} /> : null}
        </div>
      </> : null}
      {code && client ? (
        <div className="mg-segmented cx-connection-switch" role="radiogroup" aria-label={t("连接方式")}>
          <button type="button" role="radio" aria-checked={!direct} data-active={!direct} onClick={() => setDirect(false)}>{t("聚合")}</button>
          <button type="button" role="radio" aria-checked={direct} data-active={direct} onClick={() => setDirect(true)}>{t("直连")}</button>
        </div>
      ) : null}
      {pendingProvider && client ? <AgentDisconnectDialog agent={client} busy={busy !== null}
        onApply={(token) => useDirect(pendingProvider, token)} onClose={() => setPendingProvider(null)} /> : null}
      {payload && agy && connected ? (
        <div><button type="button" className="cx-secondary" aria-expanded={tab === "groups"}
          onClick={() => setTab(tab === "groups" ? "providers" : "groups")}>
          {tab === "groups" ? t("收起模型组") : t("模型组")}
        </button></div>
      ) : null}
      {payload && !direct && !agy ? <nav role="tablist" aria-label={t("供应商")} className="tp-tabs cx-pills">
        {(["providers", "groups"] as const).map((id) => <button key={id} role="tab" type="button" aria-selected={tab === id}
          className={tab === id ? "active" : ""} onClick={() => setTab(id)}>{id === "providers" ? t("供应商") : t("模型组")}</button>)}
      </nav> : null}
      {payload && agy && connected && tab === "groups" ? <AgyMix payload={payload} busy={busy !== null} run={run} /> : null}
      {payload && agyDirect ? (
        <ProvidersView agentScope="agy" busy={busy} listedIds={listedIds} notify={notify} payload={payload} run={run} connectionAction={(entry) => {
          const current = client?.directPoolProvider === entry.id;
          return <button type="button" className="cx-secondary"
            disabled={busy !== null || !client || client.agyDirectState === "external" || !entry.agyDirectSupported}
            title={!entry.agyDirectSupported ? t("请在供应商池检查配置") : current ? t("重新写入最新的地址、Key 和模型") : undefined}
            onClick={() => void selectAgyDirect(run, entry.id, maskAccountName(entry.name))}>
            {current ? t("重新应用") : t("使用")}
          </button>;
        }} />
      ) : payload && !direct && tab === "groups" ? (
        <div className="gw-card">{payload.groups.length ? payload.groups.map((group) => {
          const selected = connected && payload.gateway.bindings[agent]?.model === groupModelId(group.id);
          return <div className="cx-row" key={group.id}><strong>{group.name}</strong>
            <button type="button" disabled={busy !== null || !group.members.length || group.disabled || selected} className="cx-secondary" onClick={() => void selectGroup(group.id)}>
              {selected ? t("使用中") : connected ? t("设为默认模型") : t("接入并设为默认模型")}
            </button></div>;
        }) : <p>{t("还没有模型组")}</p>}</div>
      ) : payload && agy ? null : payload && direct ? (
        <ProvidersView agentScope={agent} busy={busy} listedIds={listedIds} notify={notify} payload={payload} run={run} connectionAction={(entry) => {
          const supported = entry.protocol === "anthropicMessages" && !entry.account && entry.enabled !== false && Boolean(entry.baseUrl.trim()) && !entry.baseUrl.trim().endsWith("#");
          const current = client?.directPoolProvider === entry.id;
          return supported ? <button type="button" className="cx-secondary" disabled={busy !== null || current} onClick={() => pickDirect(entry.id)}>
              {current ? t("使用中") : t("使用")}
            </button> : <span>{t("需 Codex++ 本地服务")}</span>;
        }} />
      ) : payload ? (
        <ProvidersView agentScope={agent} listedIds={listedIds} busy={busy} notify={notify} payload={payload} run={run} />
      ) : <p role="status">{t("正在读取供应商")}</p>}
      {agy && client && payload ? <AgyLaunch busy={busy !== null} notify={notify} /> : null}
    </div>
  );
}
