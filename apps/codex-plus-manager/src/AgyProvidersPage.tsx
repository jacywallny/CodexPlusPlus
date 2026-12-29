import { useMemo, useState } from "react";
import { AgyLaunchButton, AgyWorkbench } from "./AgyConnection";
import { useAgyNativeAccounts } from "./AgyNative";
import { CxCard, CxLoading } from "./cx-layout";
import { makeRun, type Notify } from "./gateway-ui";
import { publishGatewayPayload, useGatewayState } from "./gateway-store";
import { TopbarActions } from "./TopbarActions";
import { t } from "./i18n";


/** Antigravity「连接与供应商」页：对标 Codex 布局，统一融合官方订阅账号与 API 供应商。 */
export function AgyProvidersPage({
  notify,
  onOpenProviderPool,
}: {
  notify: Notify;
  onOpenProviderPool?: () => void;
}) {
  const { payload, error } = useGatewayState(2500);
  const [busy, setBusy] = useState<string | null>(null);
  // 启动过程中锁住配置编辑，仍接收桌面就绪后的首次账号刷新。
  const [launching, setLaunching] = useState(false);
  const run = useMemo(() => makeRun(setBusy, publishGatewayPayload, notify), [notify]);
  const native = useAgyNativeAccounts({ busy: busy !== null, setBusy });
  const showLaunch = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

  return (
    <div className="cx-page gw-page cx-codex-connection-page" data-page="agy-providers">
      <TopbarActions>
        {showLaunch ? <AgyLaunchButton busy={busy !== null} notify={notify}
          onActing={setLaunching} taskRunning={native.snapshot?.state === "busy"} /> : null}
      </TopbarActions>
      {payload ? (
        <AgyWorkbench
          busy={launching ? "agy-desktop" : busy}
          native={launching ? { ...native, disabled: true } : native}
          notify={notify}
          onOpenProviderPool={onOpenProviderPool}
          payload={payload}
          run={run}
        />
      ) : (
        <CxCard>
          {error ? <p role="alert">{t("读取 AGY 供应商池失败")}{t("：")}{error}</p> : <CxLoading label={t("正在读取 AGY 供应商池…")} />}
        </CxCard>
      )}
    </div>
  );
}
