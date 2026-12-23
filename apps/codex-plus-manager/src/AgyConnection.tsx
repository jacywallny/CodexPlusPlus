import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Loader2, Play, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { appConfirm } from "./app-dialog";
import { CxCard, CxRow } from "./cx-layout";
import { TopbarActions } from "./TopbarActions";
import { t, tf } from "./i18n";
import { maskAccountName, type GatewayPayload } from "./gateway-model";
import type { Notify, Run } from "./gateway-ui";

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
  const detail = blocked ? t("请先在网关页预览并断开 AGY，再选择直连。")
    : native ? t("正在使用 AGY 原生登录。仅列出支持直连的 AGY 专属供应商。")
    : managed ? tf("直连 · {0}", [selected ? maskAccountName(selected.name) : t("已保存的供应商")])
    : t("检测到外部配置或配置已更改，请先核对。");
  return <CxCard>
    <CxRow title={t("AGY 直连")} detail={detail}>
      {!blocked && managed && <button type="button" className="cx-secondary" disabled={busy}
        onClick={() => void selectAgyDirect(run, null)}>{t("恢复原生登录")}</button>}
    </CxRow>
    {!blocked && (native || managed) && options.map(entry => (
      <CxRow key={entry.id} title={maskAccountName(entry.name)} detail={t("切换后请重启 AGY，CLI 请新开进程。")}>
        <button type="button" className="cx-secondary" disabled={busy || selected?.id === entry.id}
          onClick={() => void selectAgyDirect(run, entry.id, maskAccountName(entry.name))}>
          {t(selected?.id === entry.id ? "当前直连" : "切换直连")}
        </button>
      </CxRow>
    ))}
  </CxCard>;
}
