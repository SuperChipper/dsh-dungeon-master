/** 建卡使用的 SRD 查询与已有角色重名处理。 */
import type { Campaign, CharacterInput } from '../../../dnd/campaign.ts';
import { DEFAULT_RULESET, type DndRuleset } from '../../../dnd/rules.ts';
import { type SrdLookupOptions, candidatesText, lookupSrdForRuleset, srdMonsterInput, srdMonsterInputFromResult } from '../../../dnd/srd-lookup.ts';

export { srdMonsterInput };

/** 建卡需要唯一匹配，5R 团查不到新版数据时标记回退。 */
export async function requireSrdMonsterInput(
  query: string, ruleset: DndRuleset = DEFAULT_RULESET, options?: SrdLookupOptions,
): Promise<{ input: Omit<CharacterInput, 'name'>; fallbackFrom5r: boolean }> {
  const result = await lookupSrdForRuleset('monsters', query, ruleset, options);
  if ('candidates' in result) throw new Error(candidatesText(query, result.candidates));
  const input = ruleset === '5r' ? srdMonsterInputFromResult(result) : srdMonsterInput(result.data);
  return { input, fallbackFrom5r: result.fallbackFrom5r };
}

/** 「地精」×3 → 接着现有编号往后排：地精1…，已有地精2 就从 地精3 开始 */
export function numberedNames(c: Campaign, base: string, count: number): string[] {
  let n = 0;
  for (const ch of c.characters) {
    const m = ch.name.startsWith(base) ? /^(\d+)$/.exec(ch.name.slice(base.length)) : null;
    if (m !== null) n = Math.max(n, Number(m[1]));
  }
  return Array.from({ length: count }, (_, i) => `${base}${n + i + 1}`);
}
