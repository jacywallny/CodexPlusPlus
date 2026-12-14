import { gatewayPresets, presetAdded, providerDraftFromPreset, type GatewayPayload, type GatewayPreset, type ProviderDraft } from "./gateway-model.ts";

/** 共用模板目录。协议只决定如何调用上游，AGY 网关可以转换其他协议。 */
export type ProviderCatalogPool = "codex" | "agy" | undefined;
export function catalogPresets(pool: ProviderCatalogPool, now = new Date()) {
  return gatewayPresets(now).filter((preset) => pool !== "codex" || preset.protocol !== "geminiNative");
}

export function catalogSource(pool: ProviderCatalogPool, preset: GatewayPreset | null) {
  const source = preset ? `preset:${preset.key}` : "custom";
  // 保留 NaNLab 原有来源，旧数据升级和档位推断仍使用此值。
  return pool === "agy" && preset?.key !== "nanlab-agy" ? `agy:${source}` : source;
}

export function catalogDraft(pool: ProviderCatalogPool, preset: GatewayPreset | null): ProviderDraft {
  const draft = providerDraftFromPreset(preset);
  if (pool === "agy" && !preset) draft.protocol = "geminiNative";
  return draft;
}

export function catalogAdded(payload: GatewayPayload | null, preset: GatewayPreset) {
  return presetAdded(payload, preset) || Boolean(payload?.pool.some((p) => p.source === "agy:preset:" + preset.key));
}
