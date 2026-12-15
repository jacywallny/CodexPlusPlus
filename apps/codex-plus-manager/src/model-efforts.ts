const levels = ["low", "medium", "high", "xhigh"];
const labels = ["低", "中", "高", "极高"];

export function effortLabel(level: string) {
  return labels[levels.indexOf(level)] ?? "默认";
}

type Member = { id: string; level: string };
export type ModelFamily = { name: string; members: Member[] };

/** A family is a display projection of one provider. Keep original ids for every action. */
export function modelFamilies(ids: readonly string[]): ModelFamily[] {
  const groups = new Map<string, ModelFamily>();
  for (const id of new Set(ids)) {
    const match = id.match(/^((?:Gemini|Claude) .+) \((Low|Medium|High|XHigh)\)$/i)
      ?? id.match(/^((?:gemini|claude)-.+)-(low|medium|high|xhigh)$/i);
    const name = match?.[1] ?? id;
    const family = groups.get(name) ?? { name, members: [] };
    family.members.push({ id, level: match?.[2].toLowerCase() ?? "" });
    groups.set(name, family);
  }
  for (const family of groups.values()) {
    family.members.sort((a, b) => levels.indexOf(a.level) - levels.indexOf(b.level));
  }
  return Array.from(groups.values());
}
