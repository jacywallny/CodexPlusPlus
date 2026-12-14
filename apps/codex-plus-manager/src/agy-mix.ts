import { agentPoolProviders, maskAccountName, type GatewayPayload, type GatewayPoolEntry, type GroupMember } from "./gateway-model.ts";

/** 绑定到具体供应商，不能把不同账号的同名模型合并成自动组。 */
export function agyMixOptions(payload: GatewayPayload) {
  const eligible = agentPoolProviders(payload, payload.gateway.bindings.agy?.poolExclude)
    .filter((entry) => !entry.subscriptionBlockReason);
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
