/** 「会话」页顶部的 Agent 页签：全部 / Codex / Claude Code / Grok。
 *  Codex 页签显示完整的会话管理（删除、归档、修复），其余显示多 Agent 会话列表（在终端继续）。 */
import { t } from "./i18n";
import type { SessionAgent } from "./gateway-model";
import { AgentGlyph } from "./HubOverview";

export type SessionTab = SessionAgent | "all";
export const SESSION_AGENTS = ["codex", "claude", "grok"] as const;

export function SessionAgentTabs({ value, onChange, agents }: {
  value: SessionTab;
  onChange: (next: SessionTab) => void;
  agents: readonly SessionAgent[];
}) {
  const tabs = ([
    { id: "all", label: t("全部") },
    { id: "codex", label: "Codex" },
    { id: "claude", label: "Claude Code" },
    { id: "grok", label: "Grok" },
  ] as Array<{ id: SessionTab; label: string }>).filter((tab) => tab.id === "all" ? agents.length > 1 : agents.includes(tab.id));
  return (
    <nav aria-label={t("按 Agent 查看会话")} className="tp-tabs" role="tablist">
      {tabs.map((tab) => (
        <button aria-selected={value === tab.id} data-active={value === tab.id} key={tab.id} onClick={() => onChange(tab.id)} role="tab" type="button">
          {tab.id !== "all" ? <AgentGlyph agent={tab.id} /> : null}
          {tab.label}
        </button>
      ))}
    </nav>
  );
}
