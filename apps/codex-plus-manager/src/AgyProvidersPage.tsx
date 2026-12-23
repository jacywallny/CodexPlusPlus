import { AgyDirectPanel, AgyLaunch } from "./AgyConnection";
import { useMemo, useState } from "react";
import { CxCard, CxLoading } from "./cx-layout";
import { ProvidersView } from "./GatewayProviders";
import { makeRun, type Notify } from "./gateway-ui";
import { publishGatewayPayload, useGatewayState } from "./gateway-store";
import { t } from "./i18n";

/** AGY 专属的供应商池视图，复用现有供应商编辑、账号登录和凭据管理流程。 */
export function AgyProvidersPage({ notify }: { notify: Notify }) {
  const { payload, error } = useGatewayState(2500);
  const [busy, setBusy] = useState<string | null>(null);
  const run = useMemo(() => makeRun(setBusy, publishGatewayPayload, notify), [notify]);

  return (
    <div className="cx-page gw-page" data-page="agy-providers">
      {typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent) &&
        <AgyLaunch busy={busy !== null} notify={notify} />}
      {payload && <AgyDirectPanel payload={payload} busy={busy !== null} run={run} />}
      {payload ? (
        <ProvidersView busy={busy} notify={notify} payload={payload} poolOwner="agy" run={run} />
      ) : (
        <CxCard>
          {error ? <p role="alert">{t("读取 AGY 供应商池失败")}{t("：")}{error}</p> : <CxLoading label={t("正在读取 AGY 供应商池…")} />}
        </CxCard>
      )}
    </div>
  );
}
