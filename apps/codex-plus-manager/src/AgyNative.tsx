import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { t } from "./i18n";
import { CxRow } from "./cx-layout";

type Snapshot = {
  session: string;
  state: "ready" | "busy" | "cancelled" | "pending" | "failed" | "stale" | "unavailable";
  active: string;
  accounts: { id: string; label: string; available: boolean }[];
  models: string[];
};

const query = (session: string | null = null, target: string | null = null) =>
  invoke<Snapshot>("agy_native_accounts", { session, target });

export function AgyNative({ busy, setBusy }: { busy: boolean; setBusy: (value: string | null) => void }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [note, setNote] = useState("");
  const [reading, setReading] = useState(false);
  const generation = useRef(0);
  const load = async () => {
    const seq = ++generation.current;
    setReading(true);
    try {
      const info = await query();
      if (seq !== generation.current) return;
      setSnapshot(info);
      setNote(info.state === "ready" ? "" : info.state === "busy" || info.state === "pending"
        ? t("AGY 正在处理任务或核验账号，请稍后刷新。") : t("请在 AGY 中完成原生登录并刷新。"));
    } catch {
      if (seq === generation.current) {
        setSnapshot(null);
        setNote(t("未连接原生账号组件。请启动装有配套组件的 AGY，或直接在 AGY 中登录。"));
      }
    } finally {
      if (seq === generation.current) setReading(false);
    }
  };
  useEffect(() => {
    void load();
    return () => { generation.current++; };
  }, []);
  const switchTo = async (target: string) => {
    if (busy || reading || snapshot?.state !== "ready" || snapshot.active === target) return;
    const seq = ++generation.current;
    setBusy("agy-native");
    setNote(t("请在 AGY 确认切换并重启。"));
    try {
      const result = await query(snapshot.session, target);
      if (seq !== generation.current) return;
      if (result.state !== "pending") {
        setNote(result.state === "busy" ? t("请先结束生成、保存草稿并关闭多余窗口。")
          : result.state === "cancelled" ? t("已取消切换") : t("账号状态已变化或切换失败，请刷新核对。"));
        if (result.state !== "cancelled") setSnapshot(null);
        return;
      }
      setNote(t("正在等待 AGY 重启并核验登录账号…"));
      setSnapshot(null);
      const deadline = Date.now() + 125000;
      while (Date.now() < deadline && seq === generation.current) {
        await new Promise((resolve) => setTimeout(resolve, 1600));
        if (seq !== generation.current) return;
        const next = await query().catch(() => null);
        if (seq !== generation.current) return;
        if (!next || next.session === snapshot.session || next.state === "pending" || next.state === "unavailable") continue;
        if (next.state === "ready" && next.active === target) {
          setSnapshot(next);
          setNote(t("已核验 AGY 当前登录账号"));
          return;
        }
        if (next.state === "failed") break;
      }
      setNote(t("未核实目标账号，请在 AGY 检查登录状态。"));
    } catch {
      setSnapshot(null);
      setNote(t("未核实目标账号，请在 AGY 检查登录状态。"));
    } finally {
      setBusy(null);
    }
  };
  return <>
    <CxRow title={t("原生账号")} detail={<span role="status">{reading ? t("读取中…") : note || t("账号由 Prism 管理。切换后将重启 AGY，不经过网关。")}</span>}>
      <button type="button" className="cx-secondary" disabled={busy || reading} onClick={() => void load()}>{t("重新检测")}</button>
    </CxRow>
    {snapshot?.accounts.map((a) => <CxRow key={a.id} title={a.label} selected={a.id === snapshot.active}>
      {a.id === snapshot.active ? <span>{t("使用中")}</span> :
        <button type="button" className="cx-secondary" disabled={busy || reading || !a.available || snapshot.state !== "ready"}
          onClick={() => void switchTo(a.id)}>{a.available ? t("切换并重启") : t("请在 Prism 重新授权")}</button>}
    </CxRow>)}
    {snapshot?.active && snapshot.state === "ready" ? <div className="cx-row">
      <div><strong>{t("AGY 原生模型")}</strong>
        <div className="gw-detail-value gw-chip-row">{snapshot.models.length ? snapshot.models.map((m) => <code className="gw-chip" key={m}>{m}</code>)
          : t("当前桌面未返回模型菜单")}</div>
      </div>
    </div> : null}
  </>;
}
