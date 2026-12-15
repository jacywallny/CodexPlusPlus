/** 接入页的本机显示顺序。按 Agent ID 记忆，和网关绑定、供应商路由无关。 */
const orderKey = "codex-plus-plus.gateway-agent-order";

export function loadAgentOrder(): string[] {
  try {
    const ids: unknown = JSON.parse(window.localStorage.getItem(orderKey) ?? "[]");
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function saveAgentOrder(ids: string[]) {
  try {
    window.localStorage.setItem(orderKey, JSON.stringify(ids));
  } catch {
    // 存储被禁用时仍保留当前页面的顺序。
  }
}

export function orderedAgents<T extends { agent: string }>(agents: T[], order: string[]): T[] {
  if (!order.length) return agents;
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...agents].sort((a, b) => (rank.get(a.agent) ?? order.length) - (rank.get(b.agent) ?? order.length));
}

/** 只重排同一组占用的位置，另一组保持原位。切换接入状态后仍按同一份顺序显示。 */
export function moveAgent(agents: { agent: string; enabled: boolean }[], active: string, over: string): string[] | null {
  if (active === over) return null;
  const enabled = agents.find((item) => item.agent === active)?.enabled;
  const group = agents.filter((item) => item.enabled === enabled).map((item) => item.agent);
  const from = group.indexOf(active);
  const to = group.indexOf(over);
  if (from < 0 || to < 0) return null;
  group.splice(from, 1);
  group.splice(to, 0, active);
  let index = 0;
  return agents.map((item) => item.enabled === enabled ? group[index++] : item.agent);
}
