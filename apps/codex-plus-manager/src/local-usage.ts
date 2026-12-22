export type LocalUsagePeriod = "today" | "week" | "month" | "all";
export type LocalUsageDay = {
  date: string;
  recordCount?: number;
  usage?: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; totalTokens?: number };
};
export type LocalUsageResult = {
  status: string;
  complete?: boolean;
  enabled?: boolean;
  message?: string;
  days?: LocalUsageDay[];
};

// 缓存输入包含在输入中，记录条数不等同于请求数。
export function localUsageTotals(days: LocalUsageDay[]) {
  return days.reduce((sum, day) => ({
    records: sum.records + (day.recordCount ?? 0),
    input: sum.input + (day.usage?.inputTokens ?? 0),
    cached: sum.cached + (day.usage?.cachedInputTokens ?? 0),
    output: sum.output + (day.usage?.outputTokens ?? 0),
    tokens: sum.tokens + (day.usage?.totalTokens ?? (day.usage?.inputTokens ?? 0) + (day.usage?.outputTokens ?? 0)),
  }), { records: 0, input: 0, cached: 0, output: 0, tokens: 0 });
}

export function showLocalUsage(agents?: ReadonlyArray<{ agent: string; enabled: boolean }>) {
  return !!agents && !agents.some(item => item.agent === "codex" && item.enabled);
}
