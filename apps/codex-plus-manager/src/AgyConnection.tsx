import { lazy, Suspense, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Layers3, Loader2, Play, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { appConfirm } from "./app-dialog";
import { AgentDisconnectDialog } from "./AgentDisconnectDialog";
import { AppSelect } from "./AppSelect";
import { ConnectionModeSwitch, type CodexConnectionMode } from "./CodexConnectionMode";
import { CxBadge, CxBanner, CxCard, CxRow, CxSection } from "./cx-layout";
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
  payloadForAgent,
  validateDraft,
  type GatewayPayload,
  type GroupMode,
} from "./gateway-model";
import { Switch, type Notify, type Run } from "./gateway-ui";
import { agyMixMembers, agyMixOptions } from "./agy-mix";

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
              ? t("一键创建 AGY 组合模型组，保存后可在下方设为默认模型。")
              : t("请先在下方启用两个不同的 AGY 订阅账号和一个 Gemini 中转。")}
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

export function AgyLaunch({ busy, notify }: { busy: boolean; notify: Notify }) {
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
  return <TopbarActions><span className="codex-launch topbar-codex-launch" title={error || t("应用当前配置，CLI 请新开进程")}>
    <Button type="button" size="sm" className="codex-launch-button" disabled={identity === null || working || busy} onClick={() => void launch()}>
      {working ? <Loader2 className="animate-spin" /> : identity ? <RotateCw /> : <Play />}
      {working ? t("处理中…") : identity ? t("重启 AGY") : t("启动 AGY")}
    </Button></span></TopbarActions>;
}

export async function selectAgyDirect(run: Run, id: string | null, name = "") {
  const title = id ? tf("直连 {0}", [name]) : t("恢复 AGY 原生登录");
  const prompt = id ? t("将当前选定的一个 API Key、地址和模型写入 AGY 本机配置，桌面与 CLI 共用。不会经过 Codex++ 的聚合、轮换或本地标题处理。继续吗？")
    : t("还原直连前的连接和模型配置。原生账号由 AGY 管理，重启后可能需要登录。");
  const wire = t("请确认中转支持 AGY 的 Bearer 认证和模型格式。需要转换时请选择网关。");
  if (await appConfirm(id ? prompt + "\n" + wire : prompt, { title, confirmText: t("确认切换") })) {
    await run("agy-direct", "select_agy_direct", { id }, title);
  }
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
    : native ? t("正在使用 AGY 原生登录。仅列出支持直连的 AGY 专属供应商。")
    : managed ? tf("直连 · {0}", [selected ? maskAccountName(selected.name) : t("已保存的供应商")])
    : t("检测到外部配置或配置已更改，请先核对。");
  return <CxCard>
    <CxRow title={t("Antigravity 官方登录")} detail={detail}>
      {!blocked && managed ? (
        <button type="button" className="cx-secondary" disabled={busy}
          onClick={() => void selectAgyDirect(run, null)}>{t("恢复原生登录")}</button>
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
 * Antigravity「连接与供应商」顶层工作台（与 Codex / Claude Code 对等）：
 * - 页内「聚合 / 直连」切换；
 * - 聚合态：默认模型下拉、AGY 本地生成会话标题、AGY 模型组一键设为默认、AgyMix；
 * - 直连态：官方原生登录 + AGY 直连供应商一键使用 / 重新应用。
 */
export function AgyWorkbench({
  payload,
  busy,
  run,
  notify,
}: {
  payload: GatewayPayload;
  busy: string | null;
  run: Run;
  notify: Notify;
}) {
  const client = payload.agents.find((agent) => agent.agent === "agy");
  const actualMode: CodexConnectionMode = client?.enabled ? "aggregate" : "direct";
  const [viewMode, setViewMode] = useState<CodexConnectionMode>(actualMode);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  useEffect(() => {
    setViewMode(actualMode);
  }, [actualMode]);

  if (!client) return null;

  const mode = viewMode;
  const binding = payload.gateway.bindings.agy;
  const scopedPayload = payloadForAgent(payload, "agy");
  const groups = groupsForAgent(payload, "agy").filter((group) => group.members.length > 0);
  const external = !client.enabled && client.agyDirectState !== "native" && client.agyDirectState !== "provider";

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
      void notify(t("还不能切到聚合"), error ? t(error) : t("请先在下方添加并启用至少一家 AGY 供应商或订阅账号。"), "warning");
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

  return (
    <>
      <CxSection
        aside={(
          <>
            <ConnectionModeSwitch
              actualMode={actualMode}
              aggregateTitle={t("聚合：Antigravity 经 Codex++ 本地网关，支持多账号/中转轮换、故障转移和本地标题。切换后请重启 AGY。")}
              canAggregate={!external}
              connecting={busy === "agy:aggregate"}
              directTitle={t("直连：请求不经过 Codex++，直接使用官方登录或单个 Gemini 直连中转。切换后请重启 AGY。")}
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
          </>
        )}
        title={t("连接方式")}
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

        {mode === "aggregate" ? (
          <>
            <CxCard>
              <CxRow
                detail={t("开启后由 Codex++ 在本地截取首条消息生成会话标题，减少额外上游请求。")}
                title={t("AGY 本地生成会话标题")}
              >
                <Switch
                  disabled={busy !== null}
                  label={t("AGY 本地生成会话标题")}
                  on={Boolean(payload.gateway.agyLocalTitle)}
                  onToggle={() => void run("agy-local-title", "save_gateway_agy_local_title", { enabled: !payload.gateway.agyLocalTitle }, t("保存本地服务选项"), true)}
                />
              </CxRow>
              {groups.map((group) => {
                const active = usesGroup(group.id);
                return (
                  <CxRow
                    badges={active ? <CxBadge tone="ok">{t("默认模型")}</CxBadge> : undefined}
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
            <AgyMix busy={busy !== null} payload={payload} run={run} />
          </>
        ) : (
          <AgyDirectPanel busy={busy !== null} payload={payload} run={run} />
        )}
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
