/** 旧版 SRD 接口保留原返回格式，索引缓存、拼写匹配与网络请求复用规则查询层。 */
import type { Campaign, CharacterInput } from '../campaign.ts';
import { DEFAULT_RULESET, type DndRuleset } from '../rules.ts';
import {
  type SrdEntry, type SrdKind, type SrdLookupOptions, SRD_ABILITY_KEYS, candidatesText, fetchDnd5eApiDetail,
  fetchDnd5eApiList, lookupSrdForRuleset, srdMonsterInput, srdMonsterInputFromResult,
} from '../srd-lookup.ts';

export { srdMonsterInput };

export function srdList(kind: SrdKind): Promise<SrdEntry[]> {
  return fetchDnd5eApiList('2014', kind, {});
}

export function fetchSrd(kind: SrdKind, index: string): Promise<Record<string, unknown>> {
  return fetchDnd5eApiDetail('2014', kind, index, {});
}

export type SrdLookup = { data: Record<string, unknown>; note?: string } | { candidates: SrdEntry[] };

export async function lookupSrd(kind: SrdKind, query: string, list?: SrdEntry[]): Promise<SrdLookup> {
  const found = await lookupSrdForRuleset(kind, query, '5e', { list });
  if ('candidates' in found) return { candidates: found.candidates };
  return found.note ? { data: found.data, note: found.note } : { data: found.data };
}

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

/** 把 SRD JSON 压成几行，避免整份 JSON 进上下文 */
export function formatSrd(kind: 'monsters' | 'spells', data: Record<string, unknown>): string {
  const text = (v: unknown): string => (Array.isArray(v) ? v.join(' ') : String(v ?? ''));
  if (kind === 'spells') {
    return [
      `${text(data.name)}｜${text(data.level)} 环 ${text((data.school as { name?: string } | undefined)?.name)}`,
      `施法时间 ${text(data.casting_time)}，距离 ${text(data.range)}，持续 ${text(data.duration)}${data.concentration === true ? '（专注）' : ''}`,
      text(data.desc).slice(0, 900),
      data.higher_level ? `升环：${text(data.higher_level).slice(0, 300)}` : '',
    ].filter(Boolean).join('\n');
  }
  const ac = Array.isArray(data.armor_class) ? (data.armor_class[0] as { value?: number } | undefined)?.value : data.armor_class;
  const abilities = Object.values(SRD_ABILITY_KEYS)
    .map((k) => `${k.slice(0, 3).toUpperCase()} ${String(data[k] ?? '?')}`).join(' ');
  const named = (v: unknown, max: number): string => (Array.isArray(v)
    ? v.map((a) => `${String((a as { name?: string }).name)}: ${String((a as { desc?: string }).desc ?? '')}`).join('\n').slice(0, max)
    : '');
  return [
    `${text(data.name)}｜${text(data.size)} ${text(data.type)}，CR ${text(data.challenge_rating)}`,
    `AC ${String(ac)}，HP ${text(data.hit_points)}（${text(data.hit_points_dice)}）`,
    abilities,
    named(data.special_abilities, 600),
    named(data.actions, 900),
  ].filter(Boolean).join('\n');
}
