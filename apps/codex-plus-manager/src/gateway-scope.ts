import { globMatches, isPattern, type GatewayGroupEntry, type GatewayPayload, type GatewayPoolEntry, type GroupMember } from "./gateway-model.ts";

export function providerForAgent(entry: GatewayPoolEntry, agent: string): boolean {
  return entry.poolOwner ? entry.poolOwner === agent : agent !== "agy";
}

/** 网关总览保留完整数据，连接页、模型选择器、托盘取独立视图。 */
export function agentPayload(payload: GatewayPayload | null, agent: string): GatewayPayload | null {
  if (!payload) return null;
  const routes = payload.routeViews?.[agent];
  const groups = routes?.groups ?? payload.groups;
  const autoGroups = routes?.autoGroups ?? payload.autoGroups;
  const pool = payload.pool.filter((p) => providerForAgent(p, agent));
  const ids = new Set(pool.map((p) => p.id.toLowerCase()));
  const known = new Set(pool.flatMap((p) => p.models.map((model) => model.toLowerCase())));
  const groupIds = new Set<string>();
  const visible = (member: GroupMember) => {
    const key = member.model.toLowerCase();
    if (key.startsWith("group/")) return groupIds.has(key.slice(6));
    return known.has(key) || (key.includes("/") && ids.has(key.split("/")[0]))
      || (isPattern(key) && pool.some((p) => p.models.some((m) => globMatches(key, m) || globMatches(key, p.id + "/" + m))));
  };
  // 多层模型组只从可用的叶子成员开始展开，纯循环自然排除。
  for (let prev = -1; prev !== groupIds.size;) {
    prev = groupIds.size;
    for (const group of groups) {
      if (group.members.some(visible)) groupIds.add(group.id.toLowerCase());
    }
  }
  const scoped = <G extends GatewayGroupEntry>(group: G) => ({ ...group, members: group.members.filter(visible) });
  return {
    ...payload, pool, fullPoolOrder: payload.fullPoolOrder ?? payload.pool.map((entry) => entry.id),
    gateway: routes ? { ...payload.gateway, autoModels: routes.autoModels } : payload.gateway,
    groups: groups.map(scoped).filter((g) => g.members.length > 0),
    autoGroups: autoGroups?.map(scoped).filter((g) => g.members.length > 1 || g.customized && g.members.length > 0),
    imageOptions: payload.imageOptions?.filter((option) => ids.has(option.providerId.toLowerCase())),
    codexProviders: agent === "agy" ? [] : payload.codexProviders,
    codexAggregates: agent === "agy" ? [] : payload.codexAggregates,
  };
}

/** 仅路由编辑器排除未加入这个 Agent 的供应商，供应商设置页仍须能把它们加回来。 */
export function routingPayload(payload: GatewayPayload | null, agent: string): GatewayPayload | null {
  if (!payload) return null;
  const excluded = new Set(payload.gateway.bindings[agent]?.poolExclude ?? []);
  return agentPayload({ ...payload, pool: payload.pool.filter((p) => !excluded.has(p.id)) }, agent);
}

export function connectedGatewayAgents(payload: GatewayPayload | null) {
  return (payload?.agents ?? []).filter((item) => item.enabled);
}

export const trayAgents = connectedGatewayAgents;
