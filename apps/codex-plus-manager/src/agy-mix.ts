import { agentPoolProviders, maskAccountName, pickerSections, type GatewayPayload, type GatewayPoolEntry, type GroupMember } from "./gateway-model.ts";

/** 选择器返回所有分区，始终按账号 ID 查找，不依赖供应商排序。 */
export function agyAccountChoice(payload: GatewayPayload | null, entry: GatewayPoolEntry) {
  if (!payload || entry.account !== "sub:antigravity" || entry.subscriptionBlockReason) return undefined;
  const binding = payload.gateway.bindings.agy;
  const items = pickerSections(payload, "", () => "", binding?.poolExclude)
    .find((section) => section.key === "provider:" + entry.id)?.items
    .filter((item) => item.defaultModelSelection?.providerId === entry.id);
  const preferred = binding?.defaultModelSelection?.upstreamModel ?? binding?.model?.split("/").pop();
  return items?.find((item) => item.defaultModelSelection?.upstreamModel === preferred) ?? items?.[0];
}

/** 绑定到具体供应商，不能把不同账号的同名模型合并成自动组。 */
export function agyMixOptions(payload: GatewayPayload) {
  const eligible = agentPoolProviders(payload, payload.gateway.bindings.agy?.poolExclude)
    .filter((entry) => entry.poolOwner === "agy" && !entry.subscriptionBlockReason);
  const options = (pool: GatewayPoolEntry[]) => pool.flatMap((entry) => entry.models.map((model) => ({
    provider: entry.id, value: entry.id + "/" + model, label: maskAccountName(entry.name) + " · " + model,
  })));
  return {
    accounts: options(eligible.filter((entry) => entry.account === "sub:antigravity")),
    relays: options(eligible.filter((entry) => !entry.account && !entry.official && entry.protocol === "geminiNative")),
  };
}

export function agyMixMembers(payload: GatewayPayload, first: string, second: string, relay: string): GroupMember[] | null {
  const options = agyMixOptions(payload);
  const a = options.accounts.find((o) => o.value === first);
  const b = options.accounts.find((o) => o.value === second);
  if (!a || !b || a.provider === b.provider || !options.relays.some((o) => o.value === relay)) return null;
  return [first, second, relay].map((model) => ({ model, weight: 1 }));
}
