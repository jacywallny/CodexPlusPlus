import { lazy, Suspense, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { AgyLaunchButton, AgyWorkbench } from "./AgyConnection";
import { useAgyNativeAccounts } from "./AgyNative";
import { CxCard, CxLoading } from "./cx-layout";
import { providersForPoolOwner } from "./gateway-model";
import { makeRun, type Notify } from "./gateway-ui";
import { publishGatewayPayload, useGatewayState } from "./gateway-store";
import { TopbarActions } from "./TopbarActions";
import { t } from "./i18n";

const ProviderAdder = lazy(() => import("./GatewayProviders").then((module) => ({ default: module.ProviderAdder })));

/** Antigravity「连接与供应商」页：对标 Codex 布局，统一融合官方订阅账号与 API 供应商。 */
export function AgyProvidersPage({ notify }: { notify: Notify }) {
  const { payload, error } = useGatewayState(2500);
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const run = useMemo(() => makeRun(setBusy, publishGatewayPayload, notify), [notify]);
  const native = useAgyNativeAccounts({ busy: busy !== null, setBusy });
  const viewPayload = useMemo(
    () => (payload ? { ...payload, pool: providersForPoolOwner(payload.pool, "agy") } : null),
    [payload],
  );
  const showLaunch = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

  return (
    <div className="cx-page gw-page cx-codex-connection-page" data-page="agy-providers">
      <TopbarActions>
        {showLaunch ? <AgyLaunchButton busy={busy !== null} notify={notify} /> : null}
        <button className="cx-primary" onClick={() => setAdding(true)} type="button">
          <Plus />
          {t("添加供应商")}
        </button>
      </TopbarActions>
      {adding ? (
        <Suspense fallback={null}>
          <ProviderAdder
            busy={busy}
            notify={notify}
            onClose={() => setAdding(false)}
            payload={viewPayload}
            poolOwner="agy"
            run={run}
            startWith="catalog"
          />
        </Suspense>
      ) : null}
      {payload ? (
        <AgyWorkbench
          busy={busy}
          native={native}
          notify={notify}
          onAdd={() => setAdding(true)}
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
