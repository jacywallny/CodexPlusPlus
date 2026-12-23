const levels = ["low", "medium", "high", "xhigh", "tiered"];
export { REASONING_LEVELS as effortScale } from "./model-reasoning.ts";

type Member = { id: string; level: string };
export type ModelFamily = { name: string; members: Member[] };

/** A family is a display projection of one provider. Keep original ids for every action. */
export function modelFamilies(ids: readonly string[]): ModelFamily[] {
  const groups = new Map<string, ModelFamily>();
  for (const id of new Set(ids)) {
    const match = id.match(/^((?:Gemini|Claude) .+) \((Low|Medium|High|XHigh|Tiered)\)$/i)
      ?? id.match(/^((?:gemini|claude)-.+)-(low|medium|high|xhigh|tiered)$/i);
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

/** Lookup uses the whole upstream list, even if a filter only matched one suffix. */
export function familyIds(group: ModelFamily) {
  return group.members.map(m => m.id);
}

export function searchFamilies(ids: string[], query: string) {
  const needle = query.trim().toLowerCase();
  return modelFamilies(ids).filter(group => !needle ||
    group.members.some(m => m.id.toLowerCase().includes(needle)));
}

export function expandFamilies(requested: string[], upstream: string[]) {
  const families = modelFamilies(upstream);
  const index = new Map<string, string[]>();
  for (const group of families) {
    const ids = familyIds(group);
    index.set(group.name.toLowerCase(), ids);
    for (const id of ids) index.set(id.toLowerCase(), ids);
  }
  return [...new Set(requested.flatMap(id => index.get(id.toLowerCase()) ?? [id]))];
}

export function toggleFamily(selected: ReadonlySet<string>, ids: string[]) {
  const next = new Set(selected);
  const remove = ids.every(id => next.has(id));
  for (const id of ids) {
    if (remove) next.delete(id);
    else next.add(id);
  }
  return next;
}
