import { AgyLaunch, AgyWorkbench } from "./AgyConnection";
import { useMemo, useState } from "react";
import { CxCard, CxLoading } from "./cx-layout";
import { ProvidersView } from "./GatewayProviders";
import { makeRun, type Notify } from "./gateway-ui";
import { publishGatewayPayload, useGatewayState } from "./gateway-store";
import { t } from "./i18n";

/** Antigravity「连接与供应商」页：与 Codex 对等的聚合/直连切换、模型组快捷默认与 AGY 专属供应商池。 */
export function AgyProvidersPage({ notify }: { notify: Notify }) {
  const { payload, error } = useGatewayState(2500);
  const [busy, setBusy] = useState<string | null>(null);
  const run = useMemo(() => makeRun(setBusy, publishGatewayPayload, notify), [notify]);

  return (
    <div className="cx-page gw-page" data-page="agy-providers">
      {typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent)
        ? <AgyLaunch busy={busy !== null} notify={notify} />
        : null}
      {payload ? (
        <>
          <AgyWorkbench busy={busy} notify={notify} payload={payload} run={run} />
          <ProvidersView busy={busy} notify={notify} payload={payload} poolOwner="agy" run={run} />
        </>
      ) : (
        <CxCard>
          {error ? <p role="alert">{t("读取 AGY 供应商池失败")}{t("：")}{error}</p> : <CxLoading label={t("正在读取 AGY 供应商池…")} />}
        </CxCard>
      )}
    </div>
  );
}
