import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronRight, Layers3, Loader2, Play, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { appConfirm } from "./app-dialog";
import { confirmRemovePoolProviderMessage } from "./app-shared";
import { AgentDisconnectDialog } from "./AgentDisconnectDialog";
import { AppSelect } from "./AppSelect";
import { ConnectionModeSwitch, type CodexConnectionMode } from "./CodexConnectionMode";
import type { PoolProviderDialogState } from "./CodexPoolEditHost";
import { CxBadge, CxBanner, CxCard, CxEmpty, CxRow, CxSection } from "./cx-layout";
import { TopbarActions } from "./TopbarActions";
import { t, tf } from "./i18n";
import {
  agentModels,
  bindingFromDraft,
  draftFromBinding,
  groupModeLabel,
  groupModelId,
  groupsForAgent,
  maskAccountName,
  memberStatus,
  payloadForAgent,
  providerEnabled,
  providersForPoolOwner,
  validateDraft,
  type GatewayPayload,
  type GatewayPoolEntry,
  type GroupMode,
} from "./gateway-model";
import { Avatar, MemberStatusLabel, Switch, type Notify, type Run } from "./gateway-ui";
import { AgentGlyph } from "./hub-shared";
import { Menu, MenuItem, MenuSeparator } from "./ManagementPages";
import { ProviderBillingRefresh, ProviderRowReadings, providerRowSubtitle } from "./ProviderRowReadings";
import { SortableRows, type SortableRowProps } from "./SortableRows";
import { poolProviderOn } from "./codex-unified-providers";
import { reorderProviderSlots } from "./provider-pool-layout";
import { agyMixMembers, agyMixOptions } from "./agy-mix";
import { AgyNativeRows, agyAccountUnavailableText, type AgyNativeAccount, type AgyNativeController } from "./AgyNative";

const AgentModelPicker = lazy(() => import("./GatewayAgents").then((module) => ({ default: module.AgentModelPicker })));
const PoolProviderEditHost = lazy(() => import("./CodexPoolEditHost").then((module) => ({ default: module.PoolProviderEditHost })));

export function AgyMix({ payload, busy, run }: { payload: GatewayPayload; busy: boolean; run: Run }) {
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [relay, setRelay] = useState("");
  const [mode, setMode] = useState<GroupMode>("inOrder");
  const scoped = payloadForAgent(payload, "agy") ?? payload;
  const { accounts, relays } = agyMixOptions(scoped);
  const current = accounts.find((a) => a.value === first);
  const others = accounts.filter((a) => a.provider !== current?.provider);
  const members = agyMixMembers(scoped, first, second, relay);
  const agyGroups = groupsForAgent(payload, "agy");
  const duplicate = agyGroups.some((g) => members && g.members.length === 3
    && members.every((m, i) => g.members[i].model === m.model) && g.mode === mode);
  const save = async () => {
    if (!members || duplicate) return;
    const base = t("AGY 双账号与中转");
    let name = base;
    for (let i = 2; agyGroups.some((g) => g.name === name); i++) name = `${base} ${i}`;
    const group = { id: "", name, mode, sticky: "off", members, hideMembers: false, pick: "", imageInputModel: "" };
    if (await run("agy-mix", "save_gateway_group", { agent: "agy", group }, t("保存组"))) {
      setFirst("");
      setSecond("");
      setRelay("");
    }
  };
  const ready = new Set(accounts.map((a) => a.provider)).size >= 2 && relays.length > 0;
  return (
    <details className="gw-card">
      <summary className="cx-row" style={{ cursor: "pointer" }}>
        <div className="cx-row-body">
          <strong>{t("两个官方账号 + 一个中转")}</strong>
          <small>
            {ready
              ? t("一键创建 AGY 组合模型组，保存后可在上方设为默认模型。")
              : t("请先在上方启用两个不同的 AGY 订阅账号和一个 Gemini 中转。")}
          </small>
        </div>
      </summary>
      {ready ? (
        <>
          <CxRow title={t("官方账号一")}>
            <AppSelect
              ariaLabel={t("官方账号一")}
              disabled={busy}
              onChange={(id) => { setFirst(id); setSecond(""); }}
              options={accounts}
              placeholder={t("选择模型")}
              value={first}
            />
          </CxRow>
          <CxRow title={t("官方账号二")}>
            <AppSelect
              ariaLabel={t("官方账号二")}
              disabled={busy || !current}
              onChange={setSecond}
              options={others}
              placeholder={t("选择模型")}
              value={second}
            />
          </CxRow>
          <CxRow title={t("Gemini 中转")}>
            <AppSelect
              ariaLabel={t("Gemini 中转")}
              disabled={busy}
              onChange={setRelay}
              options={relays}
              placeholder={t("选择模型")}
              value={relay}
            />
          </CxRow>
          <CxRow title={t("调度方式")}>
            <AppSelect<GroupMode>
              ariaLabel={t("调度方式")}
              disabled={busy}
              onChange={setMode}
              options={[
                { value: "inOrder", label: t("依次") },
                { value: "rotate", label: t("轮换") },
                { value: "usage", label: t("额度优先") },
              ]}
              value={mode}
            />
          </CxRow>
          <CxRow title={t("保存为 AGY 模型组")}>
            <button className="cx-secondary" disabled={busy || !members || duplicate} onClick={() => void save()} type="button">
              {duplicate ? t("已有相同组") : t("新建模型组")}
            </button>
          </CxRow>
        </>
      ) : null}
    </details>
  );
}

export function AgyLaunchButton({ busy, notify }: { busy: boolean; notify: Notify }) {
  const [identity, setIdentity] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  useEffect(() => {
    if (working || busy) return;
    let current = true;
    const read = () => invoke<string>("agy_desktop", { expected: null }).then((id) => {
      if (current) { setIdentity(id); setError(""); }
    }).catch((err) => { if (current) { setIdentity(null); setError(String(err)); } });
    void read();
    window.addEventListener("focus", read);
    return () => { current = false; window.removeEventListener("focus", read); };
  }, [working, busy]);
  const launch = async () => {
    if (identity === null || working || busy) return;
    if (identity && !await appConfirm(t("请先保存工作并等待任务结束。将正常关闭 AGY 桌面窗口，再用当前配置启动。CLI 不受影响。"),
      { title: t("重启 AGY"), confirmText: t("重启 AGY") })) return;
    setWorking(true);
    try {
      setIdentity(await invoke<string>("agy_desktop", { expected: identity }));
    } catch (err) {
      await notify(t("启动或重启 AGY 失败"), String(err), "failed");
    } finally {
      setWorking(false);
      window.dispatchEvent(new Event("agy-desktop-changed"));
    }
  };
  return (
    <span className="codex-launch topbar-codex-launch" title={error || t("应用当前配置，CLI 请新开进程")}>
      <Button type="button" size="sm" className="codex-launch-button" disabled={identity === null || working || busy} onClick={() => void launch()}>
        {working ? <Loader2 className="animate-spin" /> : identity ? <RotateCw /> : <Play />}
        {working ? t("处理中…") : identity ? t("重启 AGY") : t("启动 AGY")}
      </Button>
    </span>
  );
}

export function AgyLaunch({ busy, notify }: { busy: boolean; notify: Notify }) {
  return (
    <TopbarActions>
      <AgyLaunchButton busy={busy} notify={notify} />
    </TopbarActions>
  );
}

export async function selectAgyDirect(run: Run, id: string | null, name = ""): Promise<boolean> {
  const title = id ? tf("直连 {0}", [name]) : t("恢复 AGY 官方订阅");
  const prompt = id ? t("将当前选定的一个 API Key、地址和模型写入 AGY 本机配置，桌面与 CLI 共用。不会经过 Codex++ 的聚合、轮换或本地标题处理。继续吗？")
    : t("还原直连前的连接和模型配置。官方订阅账号由 AGY 管理，重启后可能需要登录。");
  const wire = t("请确认中转支持 AGY 的 Bearer 认证和模型格式。需要转换时请选择网关。");
  if (await appConfirm(id ? prompt + "\n" + wire : prompt, { title, confirmText: t("确认切换") })) {
    return Boolean(await run("agy-direct", "select_agy_direct", { id }, title));
  }
  return false;
}

export function AgyDirectPanel({ payload, busy, run }: {
  payload: GatewayPayload; busy: boolean; run: Run;
}) {
  const client = payload.agents.find(agent => agent.agent === "agy");
  if (!client) return null;
  const options = payload.pool.filter(entry => entry.poolOwner === "agy" && entry.agyDirectSupported);
  const selected = options.find(entry => entry.id === client.directPoolProvider);
  const blocked = client.enabled || client.requiresDisconnectPreview;
  const native = client.agyDirectState === "native";
  const managed = client.agyDirectState === "provider";
  const detail = blocked ? t("请先切换到直连并断开 AGY 网关，再选择直连供应商。")
    : native ? t("正在使用 AGY 官方订阅。仅列出支持直连的 AGY 专属供应商。")
    : managed ? tf("直连 · {0}", [selected ? maskAccountName(selected.name) : t("已保存的供应商")])
    : t("检测到外部配置或配置已更改，请先核对。");
  return <CxCard>
    <CxRow title={t("Antigravity 官方订阅")} detail={detail}>
      {!blocked && managed ? (
        <button type="button" className="cx-secondary" disabled={busy}
          onClick={() => void selectAgyDirect(run, null)}>{t("恢复官方订阅")}</button>
      ) : !blocked && native ? (
        <CxBadge tone="ok">{t("使用中")}</CxBadge>
      ) : null}
    </CxRow>
    {!blocked && (native || managed) && options.map(entry => {
      const active = selected?.id === entry.id;
      return (
        <CxRow key={entry.id} title={maskAccountName(entry.name)} detail={t("切换后请重启 AGY，CLI 请新开进程。")}>
          {active ? <CxBadge tone="ok">{t("使用中")}</CxBadge> : null}
          <button type="button" className="cx-secondary" disabled={busy}
            onClick={() => void selectAgyDirect(run, entry.id, maskAccountName(entry.name))}>
            {t(active ? "重新应用" : "使用")}
          </button>
        </CxRow>
      );
    })}
  </CxCard>;
}

/**
 * Antigravity「连接与供应商」顶层工作台（布局逻辑对标 Codex）：
 * - 主区块「供应商 N」：右上角「聚合 | 直连」+（聚合态）默认模型 + 三点菜单；
 * - 同一张主列表融合 API 供应商与官方订阅账号（直连 = 单选使用，聚合 = 多选开关 + 拖拽排序）；
 * - 下方依次为：模型组（仅聚合态）、「Antigravity 官方订阅」身份卡、「更多设置」折叠区。
 */
export function AgyWorkbench({
  payload,
  busy,
  run,
  notify,
  native,
  onAdd,
}: {
  payload: GatewayPayload;
  busy: string | null;
  run: Run;
  notify: Notify;
  native: AgyNativeController;
  onAdd: () => void;
}) {
  const client = payload.agents.find((agent) => agent.agent === "agy");
  const actualMode: CodexConnectionMode = client?.enabled ? "aggregate" : "direct";
  const [viewMode, setViewMode] = useState<CodexConnectionMode>(actualMode);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [foldedOpen, setFoldedOpen] = useState(false);
  const [poolDialog, setPoolDialog] = useState<PoolProviderDialogState | null>(null);
  const [editHostUsed, setEditHostUsed] = useState(false);

  useEffect(() => {
    setViewMode(actualMode);
  }, [actualMode]);

  const agyPool = useMemo(() => providersForPoolOwner(payload.pool, "agy"), [payload.pool]);
  const directApiEntries = useMemo(() => agyPool.filter((entry) => entry.agyDirectSupported), [agyPool]);
  const foldedDirectEntries = useMemo(() => agyPool.filter((entry) => !entry.agyDirectSupported), [agyPool]);

  if (!client) return null;

  const mode = viewMode;
  const binding = payload.gateway.bindings.agy;
  const exclude = binding?.poolExclude ?? [];
  const scopedPayload = payloadForAgent(payload, "agy");
  const groups = groupsForAgent(payload, "agy").filter((group) => group.members.length > 0);
  const blocked = client.enabled || client.requiresDisconnectPreview;
  const isOfficialActive = !blocked && client.agyDirectState === "native";
  const isProviderDirect = !blocked && client.agyDirectState === "provider";
  const external = !client.enabled && client.agyDirectState !== "native" && client.agyDirectState !== "provider";

  const nativeAccounts = native.pending !== "switch" ? (native.snapshot?.accounts ?? []) : [];
  const officialRowCount = Math.max(nativeAccounts.length, 1);
  const unifiedCount = mode === "aggregate" ? agyPool.length : directApiEntries.length + officialRowCount;

  const openPoolDialog = (next: PoolProviderDialogState) => {
    setEditHostUsed(true);
    setPoolDialog(next);
  };

  const removePoolProvider = async (entry: GatewayPoolEntry) => {
    const ok = await appConfirm(confirmRemovePoolProviderMessage(payload, entry), {
      title: t("删除供应商"),
      confirmText: t("删除"),
      danger: true,
    });
    if (ok) await run(`remove:${entry.id}`, "delete_gateway_provider", { id: entry.id, poolOwner: entry.poolOwner ?? null }, t("删除供应商"));
  };

  const connectAggregate = async () => {
    let draft = draftFromBinding(binding);
    const invalid = !draft.model.trim() || Boolean(validateDraft(draft, scopedPayload, undefined, null));
    if (invalid) {
      const fallback = agentModels(scopedPayload, draft.poolExclude)[0] ?? "";
      if (fallback) draft = { ...draft, model: fallback };
    }
    const error = draft.model.trim() ? validateDraft(draft, scopedPayload, undefined, null) : null;
    if (!draft.model.trim() || error) {
      setViewMode("aggregate");
      void notify(t("还不能切到聚合"), error ? t(error) : t("请先点击右上角「添加供应商」，启用至少一家 AGY 供应商或订阅账号。"), "warning");
      return;
    }
    await run("agy:aggregate", "save_gateway_binding", { agent: "agy", binding: bindingFromDraft(draft, binding) }, t("接入 AGY 网关"));
  };

  const requestDirect = () => {
    if (client.enabled || client.requiresDisconnectPreview) {
      setDisconnectOpen(true);
      return;
    }
    setViewMode("direct");
  };

  const useGroup = async (groupId: string) => {
    const next = { ...draftFromBinding(binding), model: groupModelId(groupId) };
    const error = validateDraft(next, scopedPayload, client.enabled ? binding?.model : undefined, null);
    if (error) {
      void notify(t("还不能设为默认"), t(error), "warning");
      return;
    }
    await run(`group:agy:${groupId}`, "save_gateway_binding", { agent: "agy", binding: bindingFromDraft(next, binding) }, t("保存本地服务绑定"), client.enabled);
  };

  const usesGroup = (groupId: string) =>
    Boolean(client.enabled) && binding?.model.trim().toLowerCase() === groupModelId(groupId).toLowerCase();

  const reorderPool = (ids: string[]) => {
    const all = agyPool.map((entry) => entry.id);
    const next = reorderProviderSlots(all, ids);
    if (next.join("\n") === all.join("\n")) return;
    return run("reorder", "reorder_gateway_providers", { ids: next, poolOwner: "agy" }, t("调整顺序"), true);
  };

  const toggleAggregate = async (entry: GatewayPoolEntry) => {
    const enabled = providerEnabled(entry);
    const aggOn = poolProviderOn(entry, exclude);
    if (!enabled) {
      const ok = await run(`toggle:${entry.id}`, "set_gateway_provider_enabled", { id: entry.id, enabled: true }, t("启用供应商"), true);
      if (ok && exclude.includes(entry.id)) {
        await run(`exclude:${entry.id}`, "set_gateway_pool_member", { agents: ["agy"], id: entry.id, used: true }, t("保存供应商开关"), true);
      }
      return;
    }
    await run(`exclude:${entry.id}`, "set_gateway_pool_member", { agents: ["agy"], id: entry.id, used: !aggOn }, t("保存供应商开关"), true);
  };

  const renderPoolRow = (entry: GatewayPoolEntry, folded: boolean, sortProps?: SortableRowProps) => {
    const enabled = providerEnabled(entry);
    const aggOn = poolProviderOn(entry, exclude);
    const isDirectActive = isProviderDirect && client.directPoolProvider === entry.id;
    const poolEditKind = !entry.account ? "edit" : "models";
    const status = enabled ? memberStatus(payload, entry.id) : null;
    const hasHealthIssue = (payload.health.keys ?? []).some((key) => key.relayId === entry.id && key.state !== "ok")
      || (payload.health.providers ?? []).some((item) => item.relayId === entry.id && item.breakerOpen);
    const muted = folded || (mode === "aggregate" ? !aggOn : !enabled);

    return (
      <CxRow
        aside={<ProviderRowReadings entry={entry} profile={null} />}
        badges={(
          <>
            {!enabled ? <CxBadge>{t("已停用")}</CxBadge> : null}
            {folded ? <CxBadge>{t("仅聚合")}</CxBadge> : entry.agyDirectSupported && mode === "direct" ? <CxBadge>{t("来自直连")}</CxBadge> : null}
            {status && (status.state !== "idle" || hasHealthIssue) ? (
              <CxBadge tone={status.state === "busy" ? "ok" : status.state === "answered" ? "neutral" : "warn"}>
                <MemberStatusLabel status={status} />
              </CxBadge>
            ) : null}
          </>
        )}
        detail={providerRowSubtitle(entry, payload)}
        icon={<Avatar baseUrl={entry.baseUrl} name={entry.name} size="sm" />}
        key={entry.id}
        muted={muted}
        onClick={() => openPoolDialog({ kind: poolEditKind, id: entry.id, scope: "full" })}
        title={maskAccountName(entry.name)}
        {...sortProps}
      >
        {!entry.account && enabled ? <ProviderBillingRefresh entry={entry} profile={null} /> : null}
        {hasHealthIssue ? (
          <button
            className="cx-secondary"
            disabled={busy !== null}
            onClick={() => void run(`reset:${entry.id}`, "reset_gateway_key_health", { relayId: entry.id }, t("重置 Key 状态"), true)}
            title={t("重置 Key 状态")}
            type="button"
          >
            {t("重置")}
          </button>
        ) : null}
        {folded ? null : mode === "aggregate" ? (
          <Switch
            label={tf("给 Antigravity 用 {0}", [maskAccountName(entry.name)])}
            on={aggOn}
            onToggle={() => void toggleAggregate(entry)}
            pending={busy === `toggle:${entry.id}` || busy === `exclude:${entry.id}`}
          />
        ) : isDirectActive ? (
          <CxBadge tone="ok">{t("使用中")}</CxBadge>
        ) : (
          <button
            className="cx-secondary"
            disabled={busy !== null || blocked}
            onClick={() => void selectAgyDirect(run, entry.id, maskAccountName(entry.name))}
            type="button"
          >
            {t("使用")}
          </button>
        )}
        <Menu label={t("供应商操作")}>
          {!folded && mode === "direct" && isDirectActive ? (
            <MenuItem
              disabled={busy !== null}
              onClick={() => void selectAgyDirect(run, entry.id, maskAccountName(entry.name))}
            >
              {t("重新应用")}
            </MenuItem>
          ) : null}
          <MenuItem onClick={() => openPoolDialog({ kind: poolEditKind, id: entry.id, scope: "full" })}>
            {t("编辑")}
          </MenuItem>
          {hasHealthIssue ? (
            <MenuItem onClick={() => void run(`reset:${entry.id}`, "reset_gateway_key_health", { relayId: entry.id }, t("重置 Key 状态"), true)}>
              {t("重置 Key 状态")}
            </MenuItem>
          ) : null}
          <MenuItem
            disabled={!enabled}
            onClick={() => openPoolDialog({ kind: "test", id: entry.id })}
            title={!enabled ? t("请先启用供应商再测试") : undefined}
          >
            {t("测试")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            onClick={() => void run(`toggle:${entry.id}`, "set_gateway_provider_enabled", { id: entry.id, enabled: !enabled }, t("切换供应商"), true)}
          >
            {enabled ? t("停用") : t("启用")}
          </MenuItem>
          <MenuItem danger onClick={() => void removePoolProvider(entry)}>
            {t("删除供应商")}
          </MenuItem>
        </Menu>
      </CxRow>
    );
  };

  const renderOfficialAccountRow = (account: AgyNativeAccount) => {
    const isDesktopActive = account.id === native.snapshot?.active;
    const isCurrentDirect = isOfficialActive && isDesktopActive;
    const detailParts = [
      t("官方订阅"),
      account.slot || "",
      agyAccountUnavailableText(account),
    ].filter(Boolean);

    return (
      <CxRow
        detail={detailParts.join(" · ")}
        icon={<AgentGlyph agent="antigravity" className="h-4 w-4" />}
        key={`official:${account.id}`}
        selected={isCurrentDirect}
        title={tf("Antigravity 官方订阅 · {0}", [maskAccountName(account.label)])}
      >
        {isCurrentDirect ? (
          <CxBadge tone={account.saved && account.available ? "ok" : "warn"}>{t("使用中")}</CxBadge>
        ) : isProviderDirect && isDesktopActive ? (
          <button
            className="cx-secondary"
            disabled={busy !== null || native.disabled}
            onClick={() => void selectAgyDirect(run, null)}
            type="button"
          >
            {t("使用")}
          </button>
        ) : account.available ? (
          <button
            className="cx-secondary"
            disabled={
              busy !== null
              || native.disabled
              || !["ready", "unconfirmedTier", "identityConflict"].includes(native.snapshot?.state ?? "")
            }
            onClick={() => {
              if (isProviderDirect) {
                void selectAgyDirect(run, null).then((switched) => {
                  if (switched && !isDesktopActive) {
                    void native.confirm("switch", account);
                  }
                });
                return;
              }
              void native.confirm("switch", account);
            }}
            type="button"
          >
            {t("使用")}
          </button>
        ) : null}
        {(!account.saved || !account.available) ? (
          <button
            className="cx-secondary"
            disabled={native.disabled || native.isolated}
            onClick={() => void native.confirm("login", account)}
            type="button"
          >
            {account.saved ? t("重新授权") : t("授权账号")}
          </button>
        ) : null}
        {account.saved ? (
          <Menu label={t("官方订阅操作")}>
            {!isDesktopActive && account.available ? (
              <MenuItem
                disabled={native.disabled || !["ready", "unconfirmedTier", "identityConflict"].includes(native.snapshot?.state ?? "")}
                onClick={() => void native.confirm("switch", account)}
              >
                {t("切换并重启")}
              </MenuItem>
            ) : null}
            <MenuItem
              disabled={native.disabled || native.isolated}
              onClick={() => void native.confirm("login", account)}
            >
              {t("重新授权")}
            </MenuItem>
            <MenuItem
              danger
              disabled={native.disabled || native.isolated}
              onClick={() => void native.confirm("remove", account)}
            >
              {t("移除授权")}
            </MenuItem>
          </Menu>
        ) : null}
      </CxRow>
    );
  };

  const moreSettingsHint = payload.gateway.agyLocalTitle
    ? t("本地生成会话标题已开启")
    : t("本地生成会话标题已关闭");

  return (
    <>
      {editHostUsed ? (
        <Suspense fallback={null}>
          <PoolProviderEditHost
            busy={busy}
            dialog={poolDialog}
            onClose={() => setPoolDialog(null)}
            onOpen={setPoolDialog}
            payload={payload}
            run={run}
          />
        </Suspense>
      ) : null}

      <CxSection
        aside={(
          <>
            <ConnectionModeSwitch
              actualMode={actualMode}
              aggregateTitle={t("聚合：Antigravity 经 Codex++ 本地网关，支持多账号/中转轮换、故障转移和本地标题。切换后请重启 AGY。")}
              canAggregate={!external}
              connecting={busy === "agy:aggregate"}
              directTitle={t("直连：请求不经过 Codex++，直接使用官方订阅或单个 Gemini 直连中转。切换后请重启 AGY。")}
              label={t("Antigravity 的连接方式")}
              mode={mode}
              onAggregate={() => void connectAggregate()}
              onDirect={requestDirect}
            />
            {mode === "aggregate" ? (
              <Suspense fallback={null}>
                <AgentModelPicker agentId="agy" busy={busy} notify={notify} payload={scopedPayload} run={run} />
              </Suspense>
            ) : null}
            <Menu label={t("更多供应商操作")}>
              {client.enabled || client.requiresDisconnectPreview ? (
                <MenuItem disabled={busy !== null} onClick={() => setDisconnectOpen(true)}>
                  {t("预览断开并还原")}
                </MenuItem>
              ) : null}
              <MenuItem disabled={native.disabled} onClick={() => void native.run("refresh")}>
                {t("重新检测官方订阅")}
              </MenuItem>
              <MenuItem disabled={native.disabled || !native.snapshot || native.isolated} onClick={() => void native.confirm("login")}>
                {t("添加 Google 账号")}
              </MenuItem>
            </Menu>
          </>
        )}
        count={unifiedCount || undefined}
        title={t("供应商")}
      >
        {client.drift ? (
          <CxBanner
            detail={client.drift.endpoint ? tf("当前地址：{0}", [client.drift.endpoint]) : undefined}
            title={client.drift.by ? tf("配置被 {0} 改掉了，没有经过本地服务", [client.drift.by]) : t("配置被其他工具改掉了，没有经过本地服务")}
            tone="warn"
          />
        ) : external ? (
          <CxBanner
            detail={t("检测到外部修改了 AGY 配置，请先核对后再切换聚合或直连。")}
            title={t("请核对 AGY 连接配置")}
            tone="warn"
          />
        ) : null}

        <div className="gw-pool-lists">
          {mode === "aggregate" ? (
            <CxCard>
              {agyPool.length ? (
                <SortableRows
                  getId={(entry) => entry.id}
                  items={agyPool}
                  onReorder={reorderPool}
                  renderRow={(entry, props) => renderPoolRow(entry, false, props)}
                  title={t("拖动排序：同一个模型有多家时按这个顺序尝试")}
                />
              ) : (
                <CxEmpty
                  detail={t("添加 Gemini 中转站或登录 AGY 订阅账号后，即可在聚合模式中统一调度与轮换。")}
                  title={t("还没有 AGY 供应商")}
                >
                  <button className="cx-primary" onClick={onAdd} type="button">{t("添加供应商")}</button>
                </CxEmpty>
              )}
            </CxCard>
          ) : (
            <>
              <CxCard>
                {directApiEntries.map((entry) => renderPoolRow(entry, false))}
                {nativeAccounts.length > 0 ? (
                  nativeAccounts.map(renderOfficialAccountRow)
                ) : (
                  <CxRow
                    detail={isProviderDirect
                      ? t("切换回官方订阅登录，重启 AGY 后生效。")
                      : <span role="status">{native.detail}</span>}
                    icon={<AgentGlyph agent="antigravity" className="h-4 w-4" />}
                    selected={isOfficialActive}
                    title={t("Antigravity 官方订阅")}
                  >
                    {isOfficialActive ? (
                      <CxBadge tone="ok">{t("使用中")}</CxBadge>
                    ) : isProviderDirect ? (
                      <button
                        className="cx-secondary"
                        disabled={busy !== null}
                        onClick={() => void selectAgyDirect(run, null)}
                        type="button"
                      >
                        {t("使用")}
                      </button>
                    ) : null}
                    <button
                      className="cx-secondary"
                      disabled={native.disabled}
                      onClick={() => void native.run("refresh")}
                      type="button"
                    >
                      {t("重新检测")}
                    </button>
                  </CxRow>
                )}
              </CxCard>
              {foldedDirectEntries.length ? (
                <>
                  <button
                    aria-expanded={foldedOpen}
                    className="gw-pool-off-toggle"
                    onClick={() => setFoldedOpen(!foldedOpen)}
                    type="button"
                  >
                    <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
                    <span>{tf("{0} 家仅支持聚合模式", [foldedDirectEntries.length])}</span>
                  </button>
                  {foldedOpen ? (
                    <CxCard>
                      {foldedDirectEntries.map((entry) => renderPoolRow(entry, true))}
                    </CxCard>
                  ) : null}
                </>
              ) : null}
            </>
          )}
        </div>
      </CxSection>

      {mode === "aggregate" ? (
        <>
          {groups.length > 0 ? (
            <CxSection count={groups.length} title={t("模型组")}>
              <CxCard>
                {groups.map((group) => {
                  const active = usesGroup(group.id);
                  return (
                    <CxRow
                      badges={active ? <CxBadge tone="ok">{t("当前默认")}</CxBadge> : undefined}
                      detail={tf("{0} · {1} 个成员", [t(groupModeLabel(group.mode)), group.members.length])}
                      icon={<Layers3 className="h-4 w-4" />}
                      key={group.id}
                      title={group.name}
                    >
                      <button
                        className="cx-secondary"
                        disabled={busy !== null || active}
                        onClick={() => void useGroup(group.id)}
                        type="button"
                      >
                        {t(active ? "已是默认" : "设为默认")}
                      </button>
                    </CxRow>
                  );
                })}
              </CxCard>
            </CxSection>
          ) : null}
          <AgyMix busy={busy !== null} payload={payload} run={run} />
        </>
      ) : null}

      <CxCard>
        <AgyNativeRows
          controller={native}
          icon={<AgentGlyph agent="antigravity" className="h-4 w-4" />}
          showAccounts={mode === "aggregate"}
          title={t("Antigravity 官方订阅")}
        />
      </CxCard>

      <CxSection>
        <CxCard>
          <details className="cx-set-disclosure cx-set-disclosure-first">
            <summary>
              {t("更多设置")}
              <span className="cx-set-summary-hint">{moreSettingsHint}</span>
            </summary>
            <CxRow
              detail={t("聚合模式下开启后，由 Codex++ 在本地截取首条消息生成会话标题，减少额外上游请求。")}
              title={t("AGY 本地生成会话标题")}
            >
              <Switch
                disabled={busy !== null}
                label={t("AGY 本地生成会话标题")}
                on={Boolean(payload.gateway.agyLocalTitle)}
                onToggle={() => void run("agy-local-title", "save_gateway_agy_local_title", { enabled: !payload.gateway.agyLocalTitle }, t("保存本地服务选项"), true)}
              />
            </CxRow>
          </details>
        </CxCard>
      </CxSection>

      {disconnectOpen ? (
        <AgentDisconnectDialog
          agent={client}
          busy={busy !== null}
          onApply={async (previewToken) => {
            const ok = await run("agy:disconnect", "disable_gateway_binding", { agent: "agy", previewToken }, t("断开 AGY 网关"));
            if (ok) setViewMode("direct");
            return ok;
          }}
          onClose={() => setDisconnectOpen(false)}
        />
      ) : null}
    </>
  );
}
