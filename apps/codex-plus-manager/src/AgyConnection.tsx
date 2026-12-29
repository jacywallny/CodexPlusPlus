import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Plus, Layers3, Loader2, Play, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { appConfirm } from "./app-dialog";
import { AgentDisconnectDialog } from "./AgentDisconnectDialog";
import { AppSelect } from "./AppSelect";
import { ConnectionModeSwitch, type CodexConnectionMode } from "./CodexConnectionMode";
import { CxBadge, CxBanner, CxCard, CxRow, CxSection } from "./cx-layout";
import { TopbarActions } from "./TopbarActions";
import { t, tf } from "./i18n";
import {
  providerInput,
  agentModels,
  bindingFromDraft,
  draftFromBinding,
  groupModeLabel,
  groupModelId,
  groupsForAgent,
  maskAccountName,
  payloadForAgent,
  providerEnabled,
  validateDraft,
  type GatewayPayload,
  type GatewayPoolEntry,
  type GroupMode,
} from "./gateway-model";
import { Avatar, Switch, type Notify, type Run } from "./gateway-ui";
import { AgentGlyph } from "./hub-shared";
import { Menu, MenuItem } from "./ManagementPages";
import { providerRowSubtitle } from "./ProviderRowReadings";
import { agyMixMembers, agyMixOptions } from "./agy-mix";
import { AgyNativeRows, agyAccountUnavailableText, agyCanSwitch, type AgyNativeAccount, type AgyNativeController } from "./AgyNative";

const DirectForm = lazy(() => import("./ProviderFormDialog").then((module) => ({ default: module.ProviderFormDialog })));
const AgentModelPicker = lazy(() => import("./GatewayAgents").then((module) => ({ default: module.AgentModelPicker })));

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

export function AgyLaunchButton({ busy, notify, taskRunning = false, onActing }: {
  busy: boolean; notify: Notify; taskRunning?: boolean; onActing?: (acting: boolean) => void;
}) {
  const [identity, setIdentity] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const [acting, setActing] = useState(false);
  const running = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    if (busy) return;
    const read = async () => {
      if (running.current) return;
      const seq = ++generation.current;
      try {
        const id = await invoke<string>("agy_desktop", { expected: null });
        if (seq === generation.current) { setIdentity(id); setError(""); }
      } catch (err) {
        if (seq === generation.current) { setIdentity(null); setError(String(err)); }
      }
    };
    void read();
    window.addEventListener("focus", read);
    return () => { generation.current++; window.removeEventListener("focus", read); };
  }, [busy]);

  const restartBlocked = !!identity && taskRunning;
  const launch = async () => {
    if (running.current || busy || restartBlocked) return;
    const seq = ++generation.current;
    running.current = true;
    setWorking(true);
    let changed = false;
    try {
      // null 只读，空串启动，非空为用户看到的进程标识。不能把“启动”悄悄升级成“重启”。
      const current = await invoke<string>("agy_desktop", { expected: null });
      if (seq !== generation.current) return;
      setIdentity(current);
      setError("");
      if (current !== identity) {
        changed = true;
        if (identity !== null) await notify(t("重新检测"), t("AGY 桌面状态已更新，请核对后再次点击。"), "info");
        return;
      }
      if (current && !await appConfirm(t("请先保存工作并等待任务结束。将正常关闭 AGY 桌面窗口，再用当前配置启动。CLI 不受影响。"),
        { title: t("重启 AGY"), confirmText: t("重启 AGY") })) return;
      if (seq !== generation.current) return;
      changed = true;
      setActing(true);
      onActing?.(true);
      try {
        const next = await invoke<string>("agy_desktop", { expected: current });
        if (seq === generation.current) setIdentity(next);
      } finally {
        onActing?.(false);
        setActing(false);
      }
    } catch (err) {
      if (seq !== generation.current) return;
      setIdentity(null);
      setError(String(err));
      // 最后一次核对后进程仍可能变化。只刷新结果，不重放启动或关闭。
      if (changed) {
        const latest = await invoke<string>("agy_desktop", { expected: null }).catch(() => null);
        if (seq !== generation.current) return;
        if (latest !== null) { setIdentity(latest); setError(""); }
      }
      await notify(t("启动或重启 AGY 失败"), String(err), "failed");
    } finally {
      running.current = false;
      setWorking(false);
      if (changed) window.dispatchEvent(new Event("agy-desktop-changed"));
    }
  };
  return (
    <span className="codex-launch topbar-codex-launch" title={restartBlocked
      ? t("AGY 仍有任务运行中，结束后会自动重新检测。") : error || t("应用当前配置，CLI 请新开进程")}>
      <Button type="button" size="sm" className="codex-launch-button"
        disabled={(identity === null && !error) || working || busy || restartBlocked} onClick={() => void launch()}>
        {working ? <Loader2 className="animate-spin" /> : identity !== "" ? <RotateCw /> : <Play />}
        {acting ? (identity ? t("正在重启 AGY…") : t("正在启动 AGY…"))
          : working ? t("处理中…") : identity === null ? (error ? t("重新检测") : t("检测中…"))
          : identity ? t("重启 AGY") : t("启动 AGY")}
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
  const options = (payload.agyDirectProviders ?? []).filter(entry => entry.enabled);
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
  onOpenProviderPool,
}: {
  payload: GatewayPayload;
  busy: string | null;
  run: Run;
  notify: Notify;
  native: AgyNativeController;
  onOpenProviderPool?: () => void;
}) {
  const client = payload.agents.find((agent) => agent.agent === "agy");
  const actualMode: CodexConnectionMode = client?.enabled ? "aggregate" : "direct";
  const [viewMode, setViewMode] = useState<CodexConnectionMode>(actualMode);
  const [disconnectOpen, setDisconnectOpen] = useState(false);

  useEffect(() => {
    setViewMode(actualMode);
  }, [actualMode]);

  const [directForm, setDirectForm] = useState<import("./ProviderFormDialog").ProviderFormState | null>(null);
  const directApiEntries = payload.agyDirectProviders ?? [];
  const nativeMode = !!client && !client.enabled && !client.requiresDisconnectPreview && client.agyDirectState === "native";
  const previousNativeMode = useRef(nativeMode);
  useEffect(() => {
    if (busy !== null || previousNativeMode.current === nativeMode) return;
    previousNativeMode.current = nativeMode;
    void native.run("refresh");
  }, [busy, nativeMode, native.run]);

  if (!client) return null;

  const mode = viewMode;
  const binding = payload.gateway.bindings.agy;
  const scopedPayload = payloadForAgent(payload, "agy");
  const groups = groupsForAgent(payload, "agy").filter((group) => group.members.length > 0);
  const blocked = client.enabled || client.requiresDisconnectPreview;
  const isOfficialActive = nativeMode;
  const isProviderDirect = !blocked && client.agyDirectState === "provider";
  const external = !client.enabled && client.agyDirectState !== "native" && client.agyDirectState !== "provider";

  // API 直连需要先单独还原配置。旧列表里的账号和进程身份不能用来发起切号。
  const nativeAccounts = isOfficialActive && native.pending !== "switch" ? (native.snapshot?.accounts ?? []) : [];
  const canSwitch = isOfficialActive && agyCanSwitch(native.snapshot);
  const officialRowCount = Math.max(nativeAccounts.length, 1);
  const unifiedCount = directApiEntries.length + officialRowCount;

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

  const renderDirectRow = (entry: GatewayPoolEntry) => {
    const enabled = providerEnabled(entry);
    const isDirectActive = isProviderDirect && client.directPoolProvider === entry.id;

    return (
      <CxRow
        badges={(
          <>
            {!enabled ? <CxBadge>{t("已停用")}</CxBadge> : null}
          </>
        )}
        detail={providerRowSubtitle(entry, payload)}
        icon={<Avatar baseUrl={entry.baseUrl} name={entry.name} size="sm" />}
        key={entry.id}
        muted={!enabled}
        onClick={() => setDirectForm({ mode: "edit", entry })}
        title={maskAccountName(entry.name)}
      >
        {isDirectActive ? (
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
          {isDirectActive ? (
            <MenuItem
              disabled={busy !== null}
              onClick={() => void selectAgyDirect(run, entry.id, maskAccountName(entry.name))}
            >
              {t("重新应用")}
            </MenuItem>
          ) : null}
            <MenuItem onClick={() => setDirectForm({ mode: "edit", entry })}>{t("编辑直连")}</MenuItem>
            <MenuItem disabled={busy !== null} onClick={() => void run(`copy:${entry.id}`, "copy_direct_provider_to_gateway", { profileId: entry.id, poolOwner: "agy" }, t("复制到网关池"))}>{t("复制到网关池")}</MenuItem>
            <MenuItem disabled={isDirectActive || busy !== null} onClick={() => void run(`toggle:${entry.id}`, "manage_agy_direct", { action: "toggle", id: entry.id }, t("切换直连状态"))}>{enabled ? t("停用") : t("启用")}</MenuItem>
            <MenuItem danger disabled={isDirectActive || busy !== null} onClick={async () => {
              if (await appConfirm(tf("删除直连供应商「{0}」？网关池保持不变。", [entry.name]), { danger: true }))
                await run(`remove:${entry.id}`, "manage_agy_direct", { action: "delete", id: entry.id }, t("删除直连"));
            }}>{t("删除直连")}</MenuItem>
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
      !isCurrentDirect && account.available && !canSwitch ? native.detail : "",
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
        ) : account.available ? (
          <button
            className="cx-secondary"
            disabled={native.disabled || !canSwitch}
            title={!canSwitch ? native.detail : undefined}
            onClick={() => void native.confirm("switch", account)}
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
                disabled={native.disabled || !canSwitch}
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
      {directForm && <Suspense fallback={null}><DirectForm form={directForm} busy={busy} poolOwner="agy"
        onCancel={() => setDirectForm(null)} onSubmit={async draft => {
          const id = directForm.mode === "edit" ? directForm.entry.id : "";
          if (await run("agy:direct", "manage_agy_direct", { id, action: id ? "edit" : "create", input: providerInput(draft) }, t("保存直连"))) setDirectForm(null);
        }} /></Suspense>}
      <TopbarActions>
        <button className="cx-primary" type="button" onClick={() => setDirectForm({ mode: "custom" })}>
          <Plus />{t("添加直连供应商")}
        </button>
      </TopbarActions>
      <CxSection
        aside={(
          <>
            {client.enabled && onOpenProviderPool ? (
              <button
                className="cx-secondary"
                onClick={onOpenProviderPool}
                title={t("在本地服务中管理聚合模式使用的供应商池")}
                type="button"
              >
                <Layers3 />
                {t("打开供应商池")}
              </button>
            ) : null}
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
              <MenuItem disabled={!isOfficialActive || native.disabled || !native.snapshot || native.isolated} onClick={() => void native.confirm("login")}>
                {t("添加 Google 账号")}
              </MenuItem>
            </Menu>
          </>
        )}
        count={unifiedCount || undefined}
        title={t("直连供应商")}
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
          <CxCard>
            {directApiEntries.map(renderDirectRow)}
            {nativeAccounts.length > 0 ? (
              nativeAccounts.map(renderOfficialAccountRow)
            ) : (
              <CxRow
                detail={isProviderDirect
                  ? t("当前使用 API 直连。请先恢复官方订阅，再启动或重启 AGY，重新检测后选择账号。")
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
                    {t("恢复官方订阅")}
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

      {!isProviderDirect && <CxCard>
        <AgyNativeRows
          controller={native}
          icon={<AgentGlyph agent="antigravity" className="h-4 w-4" />}
          showAccounts={mode === "aggregate"}
          title={t("Antigravity 官方订阅")}
        />
      </CxCard>}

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
