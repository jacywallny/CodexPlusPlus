import { appConfirm } from "./app-dialog";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { Folder } from "lucide-react";
import { CxBanner, CxCard, CxSection } from "./cx-layout";
import { t } from "./i18n";

type Origin = { source: string; sourcePath?: string };
type EffectiveEntry = Origin & {
  id: string;
  enabled: boolean;
  config: Record<string, unknown>;
  sources: Origin[];
  fieldSources: (Origin & { field: string })[];
};
export type ProjectMcpDeclaration = {
  id: string;
  sourcePath: string;
  active: boolean;
  enabled: boolean;
  config: Record<string, unknown>;
};
export type McpScope = "global" | "project";
export type McpScopeChange = {
  id: string; cwd: string | null; from: McpScope; to: McpScope; enabled: boolean;
  destination?: { cwd: string; root: string };
};

type Report = {
  cwd?: string;
  projectRoot?: string;
  trust: string;
  layers: (Origin & { active: boolean })[];
  entries: EffectiveEntry[];
  projectEntries: ProjectMcpDeclaration[];
  providerCandidates: string[];
  pluginDeclarations: { id: string; pluginId: string; sourcePath: string; enabled: boolean }[];
};

const savedProjectKey = "codex-plus:mcp-inspection-directory";
export async function inspectMcpProject(cwd: string | null) {
  return invoke<{ status: string; message: string; report?: Report }>("inspect_effective_mcp", { cwd });
}
const sourceLabels: Record<string, string> = {
  global: "全局", project: "项目", provider: "供应商模板", plugin: "插件", system: "系统", runtime: "运行时",
};
const trustLabels: Record<string, string> = {
  trusted: "已信任", untrusted: "未信任", mixed: "部分配置层未启用", unknown: "信任状态未确认", none: "无项目配置层",
};

function sourceLabel(origin: Origin) {
  return t(sourceLabels[origin.source] ?? origin.source);
}

export function useCodexMcpInspection(revision: string, providerId: string, enabled: boolean) {
  const [cwd, setCwd] = useState(() => localStorage.getItem(savedProjectKey));
  const [result, setResult] = useState<{ cwd: string | null; revision: string; providerId: string; report?: Report; error?: string }>();
  const [pickerError, setPickerError] = useState("");
  const current = result?.cwd === cwd && result.revision === revision && result.providerId === providerId ? result : undefined;

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    inspectMcpProject(cwd)
      .then((reply) => { if (active) setResult({ cwd, revision, providerId, report: reply.report, error: reply.status === "ok" ? undefined : reply.message }); })
      .catch(() => { if (active) setResult({ cwd, revision, providerId, error: t("无法读取 Codex 生效 MCP") }); });
    return () => { active = false; };
  }, [cwd, revision, providerId, enabled]);

  const select = (path: string | null) => {
    setPickerError("");
    setCwd(path);
    if (path === null) localStorage.removeItem(savedProjectKey);
    else localStorage.setItem(savedProjectKey, path);
  };
  const pick = async () => {
    try {
      const path = await open({ directory: true, multiple: false, title: t("选择要检查的 Codex 工作目录") });
      if (typeof path === "string") select(path);
    } catch {
      setPickerError(t("无法打开目录选择器"));
    }
  };
  return { cwd, current, select, pick, pickerError, report: current?.report };
}

export function McpProjectContext({ inspection }: { inspection: ReturnType<typeof useCodexMcpInspection> }) {
  const { cwd, current, select, pick, pickerError, report } = inspection;
  const project = report?.projectRoot || report?.cwd || cwd;
  const trust = report && t(trustLabels[report.trust] ?? "信任状态未确认");
  const detail = !current ? t("正在读取生效配置…") : project && trust
    ? (cwd === null ? `${t("跟随当前项目")} · ${trust}` : trust)
    : report && t("当前仅显示全局 MCP。请手动选目录，或在 Codex 中选定项目后刷新。");
  return <div className="cx-mcp-context">
    <CxBanner icon={<Folder size={16} />} title={project || t(current ? "未识别到当前项目" : "跟随当前项目")} detail={detail}>
      <button type="button" className="cx-secondary" onClick={() => void pick()}>{t(project ? "切换项目" : "选择项目")}</button>
      {cwd !== null && <button type="button" className="cx-secondary" onClick={() => select(null)}>{t("跟随当前项目")}</button>}
    </CxBanner>
    {pickerError && <p role="alert" className="mg-error">{pickerError}</p>}
    {current?.error && <p role="alert" className="mg-error">{current.error}</p>}
  </div>;
}

type ScopeChange = (change: McpScopeChange) => Promise<boolean>;

export function CodexMcpScopePanel({ providerId, revision, query, refresh, onScopeChange }: {
  providerId: string; revision: string; query: string; refresh: number; onScopeChange: ScopeChange;
}) {
  const [opened, setOpened] = useState(false);
  const [changes, setChanges] = useState(0);
  const [busy, setBusy] = useState(false);
  const inspection = useCodexMcpInspection(JSON.stringify([revision, refresh, changes]), providerId, opened);
  const change: ScopeChange = async (request) => {
    if (busy) return false;
    setBusy(true);
    try {
      return await onScopeChange(request);
    } finally {
      setChanges((n) => n + 1);
      setBusy(false);
    }
  };
  return <details onToggle={event => {
    setOpened(event.currentTarget.open);
    if (event.currentTarget.open) setChanges((n) => n + 1);
  }}>
    <summary>{t("Codex 项目与全局 MCP")}</summary>
    {opened && <>
      <McpProjectContext inspection={inspection} />
      <CodexEffectiveMcp inspection={inspection} query={query} change={change} busy={busy} />
    </>}
  </details>;
}

function CodexEffectiveMcp({ inspection, query, change, busy }: {
  inspection: ReturnType<typeof useCodexMcpInspection>; query: string; change: ScopeChange; busy: boolean;
}) {
  const { report } = inspection;
  const filter = query.trim().toLocaleLowerCase();
  if (!report) return null;
  const entries = report.entries.filter((entry) => entry.id.toLocaleLowerCase().includes(filter));

  return <CxSection className="cx-mcp-diagnostics">
    <CxCard><details open>
      <summary>{t("配置来源与生效详情")}</summary>
      <details>
        <summary>{t("配置来源")}</summary>
        <ul>{report.layers.map((layer, index) => <li key={index}>
          {sourceLabel(layer)} · {layer.sourcePath ?? "—"}{layer.active ? "" : ` · ${t("未启用")}`}
        </li>)}</ul>
      </details>
      {entries.map((entry) => <details key={entry.id}>
        <summary><strong>{entry.id}</strong> · {sourceLabel(entry)} · {t(entry.enabled ? "启用" : "未启用")}
          {entry.sources.length > 1 && ` · ${t("同名配置")}`}</summary>
        {entry.sourcePath && <p className="mg-muted">{entry.sourcePath}</p>}
        {entry.sources.length > 1 && <ul>{entry.sources.map((origin, index) => <li key={index}>
          {sourceLabel(origin)}{origin.sourcePath && ` · ${origin.sourcePath}`}
        </li>)}</ul>}
        {entry.sources.length > 1 && entry.fieldSources.length > 0 && <ul>
          {Array.from(new Set(entry.fieldSources.map((origin) =>
            `${origin.field} · ${sourceLabel(origin)}${origin.sourcePath ? ` · ${origin.sourcePath}` : ""}`
          ))).map((label) => <li key={label}>{label}</li>)}
        </ul>}
        <pre className="mg-code">{JSON.stringify(entry.config, null, 2)}</pre>
        {(entry.source === "project" || entry.source === "global") && (() => {
          const from = entry.source as McpScope;
          const to = from === "global" ? "project" : "global";
          const trusted = report.trust === "trusted" && Boolean(report.cwd && report.projectRoot);
          const request = { id: entry.id, from, cwd: report.cwd ?? null };
          const conflict = entry.sources.some(s => s.source !== from && s.source !== "provider");
          if (conflict) return <p>{t("同名配置存在冲突，请先核对来源")}</p>;
          return <>
            <button type="button" className="cx-secondary" disabled={busy || (from === "project" && !trusted)}
              onClick={() => void change({ ...request, to: from, enabled: !entry.enabled })}>
              {t(entry.enabled ? "停用" : "启用")}
            </button>
            <button type="button" className="cx-secondary" disabled={busy || !trusted}
              onClick={async () => {
                if (await appConfirm([entry.id, report.projectRoot, t(to === "global"
                  ? "移至全局并启用，所有项目都可以使用。确认继续？"
                  : "移至当前项目并启用，其他项目将无法再通过全局配置使用。确认继续？")].join("\n"))) {
                  void change({ ...request, to, enabled: true });
                }
              }}>
              {t(to === "global" ? "移至全局并启用" : "移至当前项目并启用")}
            </button>
            {!trusted && <p>{t("切换范围前，请先在 Codex 中信任项目")}</p>}
          </>;
        })()}
      </details>)}
      {report.providerCandidates.length > 0 && <details>
        <summary>{t("供应商模板声明")}</summary>
        <p className="mg-muted">{report.providerCandidates.join(", ")}</p>
      </details>}
      {report.pluginDeclarations.length > 0 && <details>
        <summary>{t("插件缓存声明")}</summary>
        <ul>{report.pluginDeclarations.map((plugin) => <li key={`${plugin.pluginId}/${plugin.id}`}>
          {plugin.id} · {plugin.pluginId} · {plugin.sourcePath}{plugin.enabled ? "" : ` · ${t("未启用")}`}
        </li>)}</ul>
      </details>}
    </details></CxCard>
  </CxSection>;
}
