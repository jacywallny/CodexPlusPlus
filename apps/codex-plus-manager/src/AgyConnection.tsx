import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Cable, Loader2, Play, RotateCw, Waypoints } from "lucide-react";
import { Button } from "@/components/ui/button";
import { appConfirm } from "./app-dialog";
import { CxRow, CxStatusIcon } from "./cx-layout";
import { TopbarActions } from "./TopbarActions";
import { t, tf } from "./i18n";
import { maskAccountName, type GatewayAgentView, type GatewayPayload } from "./gateway-model";
import type { Notify, Run } from "./gateway-ui";

export function AgyLaunch({ busy, notify }: { busy: boolean; notify: Notify }) {
  const [identity, setIdentity] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  useEffect(() => {
    if (working) return;
    let current = true;
    const read = () => invoke<string>("agy_desktop", { expected: null }).then((id) => {
      if (current) { setIdentity(id); setError(""); }
    }).catch((err) => { if (current) { setIdentity(null); setError(String(err)); } });
    void read();
    window.addEventListener("focus", read);
    return () => { current = false; window.removeEventListener("focus", read); };
  }, [working]);
  const launch = async () => {
    if (identity === null || working || busy) return;
    if (identity && !await appConfirm(t("请先保存工作并等待任务结束。将正常关闭 AGY 桌面窗口，再用当前配置启动。CLI 不受影响。"),
      { title: t("重启 AGY"), confirmText: t("重启 AGY") })) return;
    setWorking(true);
    try {
      setIdentity(await invoke<string>("agy_desktop", { expected: identity }));
    } catch (err) {
      await notify(t("启动或重启 AGY 失败"), String(err), "failed");
    } finally { setWorking(false); }
  };
  return <TopbarActions><span className="codex-launch topbar-codex-launch" title={error || t("应用当前配置，CLI 请新开进程")}>
    <Button type="button" size="sm" className="codex-launch-button" disabled={identity === null || working || busy} onClick={() => void launch()}>
      {working ? <Loader2 className="animate-spin" /> : identity ? <RotateCw /> : <Play />}
      {working ? t("处理中…") : identity ? t("重启 AGY") : t("启动 AGY")}
    </Button></span></TopbarActions>;
}

export function AgyConnection({ client, payload, busy, toggle }: {
  client: GatewayAgentView; payload: GatewayPayload | null; busy: boolean; toggle: () => void;
}) {
  const gateway = client.enabled;
  const provider = payload?.pool.find((p) => p.id === client.directPoolProvider);
  const external = !gateway && client.agyDirectState !== "native" && client.agyDirectState !== "provider";
  const problem = external || (gateway && (!payload?.helperRunning || !!client.drift));
  const title = gateway ? t("经 Codex++ 网关") : external ? t("请核对 AGY 连接配置")
    : client.directPoolProvider ? tf("直连 · {0}", [provider ? maskAccountName(provider.name) : t("已保存的供应商")]) : t("直连 · AGY 原生登录");
  const detail = gateway ? t("通过供应商池聚合、轮换和故障转移。切换后请重启 AGY。")
    : external ? t("配置由其他工具管理或已被修改。请先核对，避免覆盖。")
    : t("请求不经过 Codex++。切换后请重启 AGY，CLI 请新开进程。");
  return <CxRow title={title} detail={detail} icon={<CxStatusIcon tone={problem ? "warn" : "ok"}>{gateway ? <Waypoints /> : <Cable />}</CxStatusIcon>}>
    <div aria-label={t("Antigravity 的连接方式")} className="mg-segmented cx-connection-switch" role="radiogroup">
      <button type="button" role="radio" data-active={gateway} aria-checked={gateway} disabled={busy || gateway || external} onClick={toggle}>
        <Waypoints />{t("网关")}</button>
      <button type="button" role="radio" data-active={!gateway && !external} aria-checked={!gateway && !external} disabled={busy || !gateway} onClick={toggle}
        title={t("先预览，再确认还原接入前的配置")}><Cable />{t("直连")}</button>
    </div>
  </CxRow>;
}

export async function selectAgyDirect(run: Run, id: string | null, name = "") {
  const title = id ? tf("直连 {0}", [name]) : t("恢复 AGY 原生登录");
  const prompt = id ? t("将当前选定的一个 API Key、地址和模型写入 AGY 本机配置，桌面与 CLI 共用。不会经过 Codex++ 的聚合、轮换或本地标题处理。继续吗？")
    : t("还原直连前的连接和模型配置。原生账号由 AGY 管理，重启后可能需要登录。");
  if (await appConfirm(prompt, { title, confirmText: t("确认切换") })) {
    await run("agy-direct", "select_agy_direct", { id }, title);
  }
}
