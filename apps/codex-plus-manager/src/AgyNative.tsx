import { modelFamilies } from "./model-efforts";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { t } from "./i18n";
import { CxRow } from "./cx-layout";
import { appConfirm } from "./app-dialog";
import { startVisiblePolling } from "./window-visibility";

export type AgyNativeAccount = {
  id: string;
  label: string;
  slot?: string;
  available: boolean;
  saved: boolean;
  reason?: string;
};

export function agyAccountUnavailableText(account: AgyNativeAccount) {
  if (!account.saved) return t("仅在 AGY 登录，尚未单独授权");
  if (!account.available) {
    return account.reason === "missingScope"
      ? t("旧授权缺少桌面权限（aicode），请重新授权")
      : t("请重新授权");
  }
  return "";
}

export type AgyNativeSnapshot = {
  session: string;
  state: "ready" | "busy" | "offline" | "unsupported" | "unknown" | "isolated"
    | "noWindow" | "multipleWindows" | "activityUnknown" | "activityUnavailable"
    | "invalidAuth" | "missingEmail" | "unconfirmedTier" | "identityConflict";
  active: string;
  login_slot?: "Unified" | "Classic";
  accounts: AgyNativeAccount[];
  models: string[];
};

export type AgyNativeAction = "refresh" | "recheck" | "login" | "remove" | "switch";

export type AgyNativeController = {
  snapshot: AgyNativeSnapshot | null;
  note: string;
  pending: string;
  disabled: boolean;
  isolated: boolean;
  detail: string;
  run: (action: AgyNativeAction, id?: string) => Promise<void>;
  confirm: (action: "login" | "remove" | "switch", account?: AgyNativeAccount) => Promise<void>;
  cancelLogin: () => void;
};

function statusText(state?: AgyNativeSnapshot["state"]) {
  switch (state) {
    case "busy": return t("AGY 仍有任务运行中，结束后会自动重新检测。");
    case "noWindow": return t("未检测到 AGY 主窗口，请从托盘打开窗口。");
    case "multipleWindows": return t("检测到多个 AGY 窗口，请只保留一个主窗口。");
    case "activityUnknown": return t("AGY 返回了无法识别的任务状态，暂时无法确认空闲。");
    case "activityUnavailable": return t("暂时读不到 AGY 任务状态，请检查本地服务是否已启动。");
    case "offline": return t("请先启动 AGY 并登录个人账号，然后重新检测。");
    case "invalidAuth": return t("AGY 未报告有效的登录状态。请核对登录并重新检测。");
    case "missingEmail": return t("AGY 未返回有效的账号邮箱，已暂停切换。");
    case "unconfirmedTier": return t("AGY 未返回登录方式，当前套餐信息不足以确认个人账号。");
    case "identityConflict": return t("检测到组织账号或身份信息冲突，已暂停切换。");
    case "unsupported": return t("未确认 AGY 个人登录。请核对账号和连接方式。");
    case "unknown": return t("无法确认 AGY 桌面状态，已暂停切换。");
    case "isolated": return t("隔离模式已禁用真实账号操作。");
    default: return t("仅切换已单独授权的 Google 官方订阅账号。供应商池中的网关订阅不参与切换。");
  }
}

const query = (session: string | null = null, target: string | null = null) =>
  invoke<AgyNativeSnapshot>("agy_native_accounts", { session, target });
const manage = (action: "login" | "remove" | "cancel", id: string | null = null) =>
  invoke<void>("agy_native_manage", { action, id });

export function useAgyNativeAccounts({
  busy,
  setBusy,
}: {
  busy: boolean;
  setBusy: (value: string | null) => void;
}): AgyNativeController {
  const [snapshot, setSnapshot] = useState<AgyNativeSnapshot | null>(null);
  const snapshotRef = useRef<AgyNativeSnapshot | null>(null);
  const updateSnapshot = (next: AgyNativeSnapshot | null) => {
    snapshotRef.current = next;
    setSnapshot(next);
  };
  const [note, setNote] = useState("");
  const [pending, setPending] = useState("");
  const generation = useRef(0);
  const working = useRef(false);
  const waiting = useRef(false);
  const confirming = useRef(false);

  async function run(action: AgyNativeAction, id?: string) {
    if (working.current || (busy && action !== "refresh")) return;
    const seq = ++generation.current;
    working.current = true;
    setPending(action);
    const readOnly = action === "refresh" || action === "recheck";
    if (!readOnly) setBusy("agy-native");
    if (action !== "recheck") setNote("");
    try {
      if (action === "login") {
        waiting.current = true;
        await manage("login", id ?? null);
        waiting.current = false;
        setNote(t("已保存授权。AGY 当前登录未改变。"));
      } else if (action === "remove" && id) {
        await manage("remove", id);
        setNote(t("已移除本机保存的授权。"));
      }
      if (seq !== generation.current) return;
      const currentSnapshot = snapshotRef.current;
      const next = action === "switch" && id && currentSnapshot ? await query(currentSnapshot.session, id) : await query();
      if (seq !== generation.current) return;
      if (action === "switch") {
        if (!id || next.active !== id || !next.session || next.session === snapshot?.session) {
          throw t("未核实目标账号，请在 AGY 检查登录状态。");
        }
        setNote(t("已核验 AGY 当前登录账号"));
      } else if (action === "recheck" && currentSnapshot?.session !== next.session) {
        setNote("");
      }
      updateSnapshot(next);
    } catch (error) {
      if (seq !== generation.current) return;
      if (action === "recheck") {
        // 读取失败后旧身份不再有效。保留已保存的账号供显示，但必须等下一次复核才能切换。
        updateSnapshot({ state: "unknown", active: "", session: "", models: [],
          accounts: snapshotRef.current?.accounts.filter(account => account.saved) ?? [] });
        setNote("");
        return;
      }
      const cancelled = action === "login" && !waiting.current;
      setNote(cancelled ? t("已取消登录") : String(error));
      if (action === "switch") {
        // 失败可能发生在关闭前或重启后。保留报错，只读回实际会话，避免复用旧的切换请求。
        const current = await query().catch(() => null);
        if (seq === generation.current) updateSnapshot(current);
      } else if (action === "refresh") {
        updateSnapshot(null);
      }
    } finally {
      if (seq === generation.current) {
        working.current = false;
        waiting.current = false;
        setPending("");
      }
      // 切换页面后仍需等这次操作真正结束，再解除外层互斥。
      if (!readOnly) setBusy(null);
    }
  }

  useEffect(() => {
    void run("refresh");
    return () => {
      generation.current++;
      if (waiting.current) void manage("cancel").catch(() => {});
      working.current = false;
      waiting.current = false;
    };
  }, []);

  // 普通重启和外部重开都会使旧会话失效。就绪时只监听事件，等待宿主时才轮询。
  useEffect(() => {
    if (busy) return;
    const recheck = () => {
      if (!working.current && !confirming.current) return run("recheck");
    };
    const waitingForHost = snapshot && ["busy", "offline", "noWindow", "multipleWindows",
      "activityUnknown", "activityUnavailable", "unknown", "invalidAuth", "missingEmail",
      "unconfirmedTier"].includes(snapshot.state);
    const stop = waitingForHost ? startVisiblePolling(recheck, 5000, false) : undefined;
    window.addEventListener("focus", recheck);
    window.addEventListener("agy-desktop-changed", recheck);
    return () => {
      stop?.();
      window.removeEventListener("focus", recheck);
      window.removeEventListener("agy-desktop-changed", recheck);
    };
  }, [snapshot?.state, snapshot?.session, busy]);

  async function confirm(action: "login" | "remove" | "switch", account?: AgyNativeAccount) {
    if (working.current || confirming.current || busy) return;
    const seq = generation.current;
    const text = action === "login"
      ? (snapshot?.login_slot ? `${snapshot.login_slot} · ` : "") + t("浏览器将打开 Google 授权页。Codex++ 是第三方客户端，授权存在账号风险。授权信息由当前 Windows 用户加密保存，仅用于官方订阅切换。")
      : action === "remove"
        ? t("仅移除 Codex++ 保存的官方订阅授权。不会退出 AGY，也不会撤销 Google 端授权。")
        : (account?.slot ? `${account.slot} · ` : "") + t("请先保存对话和规则草稿，并暂停 CLI 和 IDE 中的任务。AGY 将正常关闭后重新启动，共享登录也会改变。若保持当前窗口，请取消。");
    const button = action === "login" ? t("打开 Google 授权") : action === "remove"
      ? t("移除授权") : t("已保存草稿，切换并重启");
    confirming.current = true;
    try {
      if (!await appConfirm(text, { title: account ? account.label : t("添加 Google 账号"),
        confirmText: button, danger: action === "remove" })) return;
    } finally {
      confirming.current = false;
    }
    if (seq === generation.current) await run(action, account?.id);
  }

  const cancelLogin = () => {
    waiting.current = false;
    void manage("cancel").catch(() => { waiting.current = true; });
  };

  const disabled = busy || !!pending;
  const isolated = snapshot?.state === "isolated";
  const progress = pending === "login" ? t("等待浏览器授权…") : pending === "switch"
    ? t("正在核验账号并重启 AGY，请勿手动启动。") : pending === "refresh" || pending === "remove" ? t("读取中…") : "";
  const detail = progress || [note, !note || snapshot?.state !== "ready" ? statusText(snapshot?.state) : ""].filter(Boolean).join(" ");

  return { snapshot, note, pending, disabled, isolated, detail, run, confirm, cancelLogin };
}

export function AgyNativeRows({
  controller,
  icon,
  showAccounts = true,
  title = t("官方订阅"),
}: {
  controller: AgyNativeController;
  icon?: ReactNode;
  showAccounts?: boolean;
  title?: string;
}) {
  const { snapshot, pending, disabled, isolated, detail, run, confirm, cancelLogin } = controller;
  return <>
    <CxRow icon={icon} title={title} detail={<span role="status">{detail}</span>}>
      {pending === "login" ? <button type="button" className="cx-secondary" onClick={cancelLogin}>{t("取消登录")}</button> : <>
        <button type="button" className="cx-secondary" disabled={disabled} onClick={() => void run("refresh")}>{t("重新检测")}</button>
        <button type="button" className="cx-secondary" disabled={disabled || !snapshot || isolated} onClick={() => void confirm("login")}>
          {t("添加 Google 账号")}
        </button>
      </>}
    </CxRow>
    {showAccounts && pending !== "switch" && snapshot?.accounts.map((a) => <CxRow key={a.id} title={a.label} selected={a.id === snapshot.active}
      detail={agyAccountUnavailableText(a) || a.slot || undefined}>
      {a.id === snapshot.active ? <span>{t("使用中")}</span> : a.available ?
        <button type="button" className="cx-secondary" disabled={disabled || !["ready", "unconfirmedTier", "identityConflict"].includes(snapshot.state)}
          onClick={() => void confirm("switch", a)}>{t("切换并重启")}</button> : null}
      {(!a.saved || !a.available) && <button type="button" className="cx-secondary" disabled={disabled || isolated}
        onClick={() => void confirm("login", a)}>{a.saved ? t("重新授权") : t("授权账号")}</button>}
      {a.saved && <button type="button" className="cx-secondary" disabled={disabled || isolated}
        onClick={() => void confirm("remove", a)}>{t("移除授权")}</button>}
    </CxRow>)}
    {pending !== "switch" && snapshot?.active ? <div className="cx-row">
      <details className="effort-native">
        <summary className="effort-header"><strong>{t("官方订阅模型")}</strong>
          {snapshot.models.length > 0 && <small>{t("思考强度")}</small>}
        </summary>
        <div className="effort-catalog">{snapshot.models.length ? <>
          {modelFamilies(snapshot.models).map(({ name, members }) => (
            <div className="effort-row" key={name}>
              <code>{name}</code>
              {members.some(m => m.level) && <span className="effort-choices" role="group" aria-label={t("思考强度")}>
                {members.filter(m => m.level).map(variant => (
                  <span key={variant.id} title={variant.id} data-active={true}>{variant.level}</span>
                ))}
              </span>}
            </div>
          ))}
        </>
          : t("当前桌面未返回模型菜单")}</div>
      </details>
    </div> : null}
  </>;
}

export function AgyNative({ busy, setBusy }: { busy: boolean; setBusy: (value: string | null) => void }) {
  const controller = useAgyNativeAccounts({ busy, setBusy });
  return AgyNativeRows({ controller });
}

/** Standalone page for native AGY account management when the shared gateway is not in use. */
export function AgyNativePage() {
  const [busy, setBusy] = useState<string | null>(null);
  return <div className="cx-page gw-page" data-page="agy-native">
    <div className="gw-card">
      <AgyNative busy={busy !== null} setBusy={setBusy} />
    </div>
  </div>;
}
