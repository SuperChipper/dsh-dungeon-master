/**
 * dnd_srd 的模糊查找：把模型写的名字（拼错、大小写、空格/连字符不一致、中文名）解析成 dnd5eapi 的 index。
 *
 * 以前 slug 差一个字母就 404，模型只能换着拼法重试好几轮。这里先查本地中文名表，再和 SRD 全量索引
 * （/api/2014/monsters 一次取回、进程内缓存）比编辑距离；唯一明显最优就直接用，几个差不多的就列候选让模型挑。
 */
import type { CharacterInput } from './campaign.ts';
import { ABILITIES, type Ability } from './rules.ts';
import { parseCreatureSize } from './size.ts';

export type SrdKind = 'monsters' | 'spells';
export type SrdRuleset = '5e' | '5r';
export type SrdSource = '2024-open5e' | '2024-dnd5eapi' | '2014';

export interface SrdFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type SrdFetcher = (url: string, init?: RequestInit) => Promise<SrdFetchResponse>;

export interface SrdLookupOptions {
  list?: SrdEntry[];
  fetcher?: SrdFetcher;
  timeoutMs?: number;
}

export type SrdLookupForRulesetResult =
  | {
    kind: SrdKind;
    ruleset: SrdRuleset;
    source: SrdSource;
    fallbackFrom5r: boolean;
    data: Record<string, unknown>;
    note?: string;
  }
  | {
    kind: SrdKind;
    ruleset: SrdRuleset;
    source: SrdSource;
    fallbackFrom5r: boolean;
    query: string;
    candidates: SrdEntry[];
  };

export interface SrdEntry {
  index: string;
  name: string;
}

export type SrdResolution =
  | { kind: 'exact'; index: string }
  | { kind: 'fuzzy'; index: string; matched: string }
  | { kind: 'ambiguous'; candidates: SrdEntry[] }
  | { kind: 'none' };

/** 常用怪物中文名（玩家/模组常见译名）→ SRD index；只收 SRD 5.1 里确实有的 */
export const SRD_MONSTER_ZH: Record<string, string> = {
  地精: 'goblin', 大地精: 'hobgoblin', 熊地精: 'bugbear', 狗头人: 'kobold', 兽人: 'orc', 食人魔: 'ogre', 巨魔: 'troll',
  枭熊: 'owlbear', 狼: 'wolf', 恐狼: 'dire-wolf', 座狼: 'worg', 巨鼠: 'giant-rat', 老鼠: 'rat', 鼠群: 'swarm-of-rats',
  蝙蝠: 'bat', 巨型蝙蝠: 'giant-bat', 蝙蝠群: 'swarm-of-bats', 巨型蜘蛛: 'giant-spider', 骷髅: 'skeleton', 僵尸: 'zombie',
  食尸鬼: 'ghoul', 妖鬼: 'ghast', 尸妖: 'wight', 怨灵: 'wraith', 幽灵: 'specter', 鬼魂: 'ghost', 阴影: 'shadow',
  女妖: 'banshee', 吸血鬼: 'vampire', 巫妖: 'lich', 木乃伊: 'mummy', 豺狼人: 'gnoll', 蜥蜴人: 'lizardfolk',
  鹰身女妖: 'harpy', 石像鬼: 'gargoyle', 拟形怪: 'mimic', 凝胶怪: 'gelatinous-cube', 石化蜥蜴: 'basilisk', 鸡蛇: 'cockatrice',
  牛头人: 'minotaur', 九头蛇: 'hydra', 蝎狮: 'manticore', 奇美拉: 'chimera', 狮鹫: 'griffon', 鹰头马: 'hippogriff',
  双足飞龙: 'wyvern', 红龙幼龙: 'red-dragon-wyrmling', 青年红龙: 'young-red-dragon', 成年红龙: 'adult-red-dragon',
  远古红龙: 'ancient-red-dragon', 狼人: 'werewolf', 鼠人: 'wererat', 巨型蜈蚣: 'giant-centipede', 强盗: 'bandit',
  强盗头子: 'bandit-captain', 暴徒: 'thug', 守卫: 'guard', 邪教徒: 'cultist', 邪教狂信徒: 'cult-fanatic', 侍僧: 'acolyte',
  祭司: 'priest', 法师: 'mage', 老兵: 'veteran', 骑士: 'knight', 平民: 'commoner', 贵族: 'noble', 斥候: 'scout',
  间谍: 'spy', 刺客: 'assassin', 狂战士: 'berserker', 角斗士: 'gladiator', 棕熊: 'brown-bear', 黑熊: 'black-bear',
  北极熊: 'polar-bear', 野猪: 'boar', 巨型野猪: 'giant-boar', 小鬼: 'imp', 夸塞魔: 'quasit', 地狱犬: 'hell-hound',
  锈怪: 'rust-monster', 赭色软泥怪: 'ochre-jelly', 黑布丁: 'black-pudding', 灰泥怪: 'gray-ooze', 吸血蝠: 'stirge',
  山丘巨人: 'hill-giant', 石巨人: 'stone-giant', 霜巨人: 'frost-giant', 火巨人: 'fire-giant', 变形怪: 'doppelganger',
  美杜莎: 'medusa', 鱼人: 'merfolk', 沙华鬼: 'sahuagin', 鬼火: 'will-o-wisp', 树精: 'dryad', 树人: 'treant',
  独角兽: 'unicorn', 掘地虫: 'ankheg', 地鲨: 'bulette', 腐肉爬虫: 'carrion-crawler', 暗幔怪: 'darkmantle',
  怯魔: 'dretch', 劣魔: 'lemure', 活化盔甲: 'animated-armor', 飞剑: 'flying-sword', 窒息毯: 'rug-of-smothering',
  鳄鱼: 'crocodile', 巨型青蛙: 'giant-frog', 巨蟾蜍: 'giant-toad', 毒蛇: 'poisonous-snake', 巨型毒蛇: 'giant-poisonous-snake',
  巨蟒: 'constrictor-snake', 獒犬: 'mastiff', 巨鹰: 'giant-eagle', 战马: 'warhorse', 骑乘马: 'riding-horse',
  灰矮人: 'duergar', 卓尔: 'drow', 食人魔僵尸: 'ogre-zombie', 牛头人骷髅: 'minotaur-skeleton',
};

/** 常用法术中文名 → SRD index */
export const SRD_SPELL_ZH: Record<string, string> = {
  火焰箭: 'fire-bolt', 圣火术: 'sacred-flame', 魔能爆: 'eldritch-blast', 魔法飞弹: 'magic-missile', 疗伤术: 'cure-wounds',
  治愈真言: 'healing-word', 光导箭: 'guiding-bolt', 祝福术: 'bless', 护盾术: 'shield', 法师护甲: 'mage-armor',
  睡眠术: 'sleep', 雷鸣波: 'thunderwave', 燃烧之手: 'burning-hands', 魅惑人类: 'charm-person', 侦测魔法: 'detect-magic',
  妖火: 'faerie-fire', 猎人印记: 'hunters-mark', 命令术: 'command', 庇护术: 'sanctuary', 信仰护盾: 'shield-of-faith',
  致伤术: 'inflict-wounds', 颤栗之触: 'chill-touch', 冷冻射线: 'ray-of-frost', 电爪: 'shocking-grasp', 光亮术: 'light',
  法师之手: 'mage-hand', 魔法伎俩: 'prestidigitation', 次级幻象: 'minor-illusion', 恶言相加: 'vicious-mockery',
  神导术: 'guidance', 抗性术: 'resistance', 奇术: 'thaumaturgy', 维生术: 'spare-the-dying', 毒气喷溅: 'poison-spray',
  酸液飞溅: 'acid-splash', 燃火术: 'produce-flame', 橡棍术: 'shillelagh', 德鲁伊伎俩: 'druidcraft', 纠缠术: 'entangle',
  云雾术: 'fog-cloud', 神莓术: 'goodberry', 七彩喷射: 'color-spray', 易容术: 'disguise-self', 羽落术: 'feather-fall',
  鉴定术: 'identify', 大步奔行: 'longstrider', 通晓语言: 'comprehend-languages', 塔莎狂笑术: 'hideous-laughter',
  英雄气概: 'heroism', 神恩: 'divine-favor', 防护善恶: 'protection-from-evil-and-good', 灼热射线: 'scorching-ray',
  人类定身术: 'hold-person', 迷踪步: 'misty-step', 隐形术: 'invisibility', 灵体武器: 'spiritual-weapon',
  治疗祷言: 'prayer-of-healing', 次级复原术: 'lesser-restoration', 援助术: 'aid', 黑暗术: 'darkness', 蛛网术: 'web',
  粉碎音波: 'shatter', 沉默术: 'silence', 暗示术: 'suggestion', 月华之光: 'moonbeam', 炽焰法球: 'flaming-sphere',
  朦胧术: 'blur', 镜影术: 'mirror-image', 敲击术: 'knock', 强化属性: 'enhance-ability', 识破隐形: 'see-invisibility',
  行动无踪: 'pass-without-trace', 尖刺丛生: 'spike-growth', 树肤术: 'barkskin', 火球术: 'fireball', 闪电束: 'lightning-bolt',
  法术反制: 'counterspell', 解除魔法: 'dispel-magic', 飞行术: 'fly', 加速术: 'haste', 回生术: 'revivify',
  灵体卫士: 'spirit-guardians', 群体治愈真言: 'mass-healing-word', 催眠图纹: 'hypnotic-pattern', 恐惧术: 'fear',
  召雷术: 'call-lightning', 缓慢术: 'slow', 臭云术: 'stinking-cloud', 雨夹雪: 'sleet-storm', 操纵死尸: 'animate-dead',
  降咒: 'bestow-curse', 移除诅咒: 'remove-curse', 昼明术: 'daylight', 巧言术: 'tongues', 水下呼吸: 'water-breathing',
  放逐术: 'banishment', 变形术: 'polymorph', 高等隐形术: 'greater-invisibility', 火墙术: 'wall-of-fire', 冰风暴: 'ice-storm',
  任意门: 'dimension-door', 枯萎术: 'blight', 防死结界: 'death-ward', 行动自如: 'freedom-of-movement', 石肤术: 'stoneskin',
  寒冰锥: 'cone-of-cold', 死者复活: 'raise-dead', 群体疗伤术: 'mass-cure-wounds', 焰击术: 'flame-strike',
  怪物定身术: 'hold-monster', 力场墙: 'wall-of-force', 死云术: 'cloudkill',
  // 同义常见译名（仅限 SRD 5.1 已有词条）
  虔诚护盾: 'shield-of-faith', 护盾信仰: 'shield-of-faith',
  荆棘丛生: 'spike-growth', 荆棘生长: 'spike-growth',
  迟缓术: 'slow',
  雪雨暴: 'sleet-storm', 雨雪暴: 'sleet-storm',
  支援术: 'aid', 碎音波: 'shatter',
  无痕步: 'pass-without-trace', 踪迹全无: 'pass-without-trace',
  恶毒嘲笑: 'vicious-mockery', 恶毒揶揄: 'vicious-mockery',
  反制法术: 'counterspell', 导引箭: 'guiding-bolt', 引导箭: 'guiding-bolt',
  灵体守卫: 'spirit-guardians', 魂灵环绕: 'spirit-guardians', 圣灵守护: 'spirit-guardians',
  高等隐形: 'greater-invisibility', 大隐形术: 'greater-invisibility', 隐身术: 'invisibility',
  防护毒素: 'protection-from-poison',
  变巨术: 'enlarge-reduce', 缩小术: 'enlarge-reduce', 变巨缩小术: 'enlarge-reduce',
  灾祸术: 'bane', 诚实之域: 'zone-of-truth', 真实之域: 'zone-of-truth', 魔法武器: 'magic-weapon',
  炼狱叱喝: 'hellish-rebuke', 动物交谈: 'speak-with-animals', 死者交谈: 'speak-with-dead',
  守护之链: 'warding-bond', 守护联结: 'warding-bond', 闪现术: 'blink',
  李欧姆小茅屋: 'tiny-hut', 李欧姆小屋: 'tiny-hut',
  谭森浮碟术: 'floating-disk', 浮碟术: 'floating-disk',
  狂笑术: 'hideous-laughter', 秘法锁: 'arcane-lock', 奥术锁: 'arcane-lock',
  希望信标: 'beacon-of-hope', 造风术: 'gust-of-wind',
  造水术: 'create-or-destroy-water', 枯水术: 'create-or-destroy-water', '造水/枯水术': 'create-or-destroy-water',
  解离术: 'disintegrate', 连锁闪电: 'chain-lightning', 反向重力: 'reverse-gravity',
  支配怪物: 'dominate-monster', 流星爆: 'meteor-swarm', 祈愿术: 'wish', 许愿术: 'wish', 时间停止: 'time-stop',
};

/** 比较用的键：小写，去掉空格、连字符、撇号等一切非字母数字（中文保留） */
export function srdKey(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/** 带相邻交换的编辑距离（OSA）：fierball → fireball 算 1 */
export function editDistance(a: string, b: string): number {
  const A = [...a];
  const B = [...b];
  const d: number[][] = Array.from({ length: A.length + 1 }, (_, i) => [i, ...Array<number>(B.length).fill(0)]);
  for (let j = 1; j <= B.length; j++) d[0]![j] = j;
  for (let i = 1; i <= A.length; i++) {
    for (let j = 1; j <= B.length; j++) {
      const cost = A[i - 1] === B[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && A[i - 1] === B[j - 2] && A[i - 2] === B[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
    }
  }
  return d[A.length]![B.length]!;
}

const CJK = /\p{Script=Han}/u;

/** 能容忍的编辑距离：中文字少、一个字差别就大，放得更紧 */
function tolerance(key: string): number {
  const n = [...key].length;
  if (CJK.test(key)) return n <= 2 ? 0 : (n <= 4 ? 1 : 2);
  return n <= 4 ? 1 : (n <= 8 ? 2 : 3);
}

/** 分数越小越像；undefined = 不算候选 */
function score(query: string, candidate: string): number | undefined {
  if (query === candidate) return 0;
  const d = editDistance(query, candidate);
  // 包含关系（「火球」⊂「火球术」、red dragon ⊂ adult red dragon）：按多出来的长度轻微加罚，排在同距离的拼写错误之后
  const contains = [...query].length >= (CJK.test(query) ? 2 : 3) && candidate.includes(query)
    ? 1 + Math.min(0.9, ([...candidate].length - [...query].length) / 10)
    : undefined;
  const typo = d <= tolerance(query) ? d : undefined;
  if (typo === undefined) return contains;
  return contains === undefined ? typo : Math.min(typo, contains);
}

const MAX_CANDIDATES = 8;

/**
 * 纯函数：query → index。list 是 SRD 全量索引（可能拿不到，传空），zh 是中文名表。
 * 最优候选比第二名好出 0.5 以上才直接用，否则列候选。
 */
export function resolveSrdQuery(query: string, list: readonly SrdEntry[], zh: Readonly<Record<string, string>>): SrdResolution {
  const key = srdKey(query);
  if (key === '') return { kind: 'none' };
  const pool: SrdEntry[] = [...list, ...Object.entries(zh).map(([name, index]) => ({ index, name }))];
  for (const e of pool) {
    if (srdKey(e.index) === key || srdKey(e.name) === key) return { kind: 'exact', index: e.index };
  }
  const best = new Map<string, { entry: SrdEntry; score: number }>();
  for (const e of pool) {
    const s = Math.min(score(key, srdKey(e.index)) ?? Infinity, score(key, srdKey(e.name)) ?? Infinity);
    if (s === Infinity) continue;
    const prev = best.get(e.index);
    // 同一个 index 有中英两个名字时保留分数更低的，展示时英文名优先（模型拿去查的是 index）
    if (prev === undefined || s < prev.score) best.set(e.index, { entry: prev?.entry ?? e, score: s });
  }
  const ranked = [...best.values()].sort((a, b) => a.score - b.score || a.entry.index.localeCompare(b.entry.index));
  if (ranked.length === 0) return { kind: 'none' };
  const [first, second] = ranked;
  if (second === undefined || second.score - first!.score >= 0.5) {
    return { kind: 'fuzzy', index: first!.entry.index, matched: first!.entry.name };
  }
  return { kind: 'ambiguous', candidates: ranked.slice(0, MAX_CANDIDATES).map((r) => r.entry) };
}

export function zhTable(kind: SrdKind): Readonly<Record<string, string>> {
  return kind === 'spells' ? SRD_SPELL_ZH : SRD_MONSTER_ZH;
}

export function candidatesText(query: string, candidates: readonly SrdEntry[]): string {
  return `「${query}」有几个可能：${candidates.map((c) => (c.name === c.index ? c.index : `${c.index}（${c.name}）`)).join('、')}。用其中一个 index 再查。`;
}

const DEFAULT_SRD_TIMEOUT_MS = 10_000;
const DND5EAPI_BASE = 'https://www.dnd5eapi.co/api';
const OPEN5E_V2_BASE = 'https://api.open5e.com/v2';

const rulesetListsCache = new Map<string, SrdEntry[]>();

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

function joinText(v: unknown): string {
  if (Array.isArray(v)) return v.map((item) => String(item ?? '')).filter(Boolean).join(' ');
  return v === undefined || v === null ? '' : String(v);
}

function defaultFetcher(url: string, init?: RequestInit): Promise<SrdFetchResponse> {
  return fetch(url, init);
}

function timeoutSignal(timeoutMs: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
}

function slugFromEntry(item: Record<string, unknown>): string {
  const raw = asString(item.index) ?? asString(item.slug) ?? asString(item.key) ?? asString(item.name) ?? '';
  const stripped = raw.replace(/^(?:srd[-_]2024[-_]|srd[-_])/i, '');
  return stripped.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
}

export async function fetchDnd5eApiList(
  apiVersion: '2014' | '2024',
  kind: SrdKind,
  options: SrdLookupOptions,
): Promise<SrdEntry[]> {
  if (options.list !== undefined) return options.list;
  const cacheKey = `${apiVersion}:${kind}`;
  const useCache = options.fetcher === undefined;
  if (useCache) {
    const cached = rulesetListsCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const fetcher = options.fetcher ?? defaultFetcher;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SRD_TIMEOUT_MS;
  try {
    const res = await fetcher(`${DND5EAPI_BASE}/${apiVersion}/${kind}`, { signal: timeoutSignal(timeoutMs) });
    if (!res.ok) return [];
    const body = await res.json();
    if (!isRecord(body) || !Array.isArray(body.results)) return [];
    const list: SrdEntry[] = [];
    for (const row of body.results) {
      if (!isRecord(row) || typeof row.index !== 'string') continue;
      list.push({ index: row.index, name: typeof row.name === 'string' ? row.name : row.index });
    }
    if (useCache && list.length > 0) rulesetListsCache.set(cacheKey, list);
    return list;
  } catch {
    return [];
  }
}

export async function fetchDnd5eApiDetail(
  apiVersion: '2014' | '2024',
  kind: SrdKind,
  rawIndex: string,
  options: SrdLookupOptions,
): Promise<Record<string, unknown>> {
  const index = rawIndex.trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[a-z0-9-]+$/.test(index)) {
    throw new Error('SRD index 只能是小写字母、数字和短横线，如 goblin、zombie');
  }
  const fetcher = options.fetcher ?? defaultFetcher;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SRD_TIMEOUT_MS;
  const res = await fetcher(`${DND5EAPI_BASE}/${apiVersion}/${kind}/${index}`, { signal: timeoutSignal(timeoutMs) });
  if (res.status === 404) throw new Error(`SRD 里没有 ${index}`);
  if (!res.ok) throw new Error(`SRD 请求失败 HTTP ${res.status}`);
  const body = await res.json();
  if (!isRecord(body)) throw new Error(`SRD 返回格式异常：${index}`);
  return body;
}

async function lookupDnd5eApi(
  apiVersion: '2014' | '2024',
  kind: SrdKind,
  query: string,
  ruleset: SrdRuleset,
  fallbackFrom5r: boolean,
  options: SrdLookupOptions,
): Promise<SrdLookupForRulesetResult> {
  const source: SrdSource = apiVersion === '2024' ? '2024-dnd5eapi' : '2014';
  const available = await fetchDnd5eApiList(apiVersion, kind, options);
  const zh = zhTable(kind);
  let resolved = resolveSrdQuery(query, available, zh);
  if (apiVersion === '2024' && available.length > 0 && (resolved.kind === 'exact' || resolved.kind === 'fuzzy')) {
    const targetIndex = resolved.index;
    const hasDirect = available.some((e) => e.index === targetIndex);
    if (!hasDirect) {
      resolved = resolveSrdQuery(targetIndex, available, {});
    }
  }
  if (resolved.kind === 'ambiguous') {
    return { kind, ruleset, source, fallbackFrom5r, query, candidates: resolved.candidates };
  }
  if (resolved.kind === 'none') {
    if (/\p{Script=Han}/u.test(query)) {
      throw new Error(`SRD 里找不到「${query}」：中文名表没收录，换英文名或 index 再查`);
    }
    if (available.length === 0) {
      const data = await fetchDnd5eApiDetail(apiVersion, kind, query, options);
      return { kind, ruleset, source, fallbackFrom5r, data };
    }
    throw new Error(`SRD 里找不到「${query}」，也没有相近的名字。换个英文名再查`);
  }
  const data = await fetchDnd5eApiDetail(apiVersion, kind, resolved.index, options);
  return resolved.kind === 'fuzzy'
    ? { kind, ruleset, source, fallbackFrom5r, data, note: `（「${query}」按 ${resolved.index} 查到）` }
    : { kind, ruleset, source, fallbackFrom5r, data };
}

async function lookupOpen5e2024(
  kind: SrdKind,
  query: string,
  options: SrdLookupOptions,
): Promise<SrdLookupForRulesetResult | undefined> {
  const zh = zhTable(kind);
  const preResolved = resolveSrdQuery(query, [], zh);
  if (preResolved.kind === 'ambiguous') {
    return { kind, ruleset: '5r', source: '2024-open5e', fallbackFrom5r: false, query, candidates: preResolved.candidates };
  }
  const searchSlug = preResolved.kind === 'exact' || preResolved.kind === 'fuzzy' ? preResolved.index : query.trim();
  const searchTerm = searchSlug.replace(/-/g, ' ');
  const resource = kind === 'spells' ? 'spells' : 'creatures';
  const url = `${OPEN5E_V2_BASE}/${resource}/?document__key__in=srd-2024&search=${encodeURIComponent(searchTerm)}`;
  const fetcher = options.fetcher ?? defaultFetcher;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SRD_TIMEOUT_MS;
  try {
    const res = await fetcher(url, { signal: timeoutSignal(timeoutMs) });
    if (!res.ok) return undefined;
    const body = await res.json();
    if (!isRecord(body) || !Array.isArray(body.results)) return undefined;
    const rows = body.results.filter(isRecord);
    if (rows.length === 0) return undefined;

    const entries: SrdEntry[] = [];
    const byIndex = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      const slug = slugFromEntry(row);
      const name = asString(row.name) ?? slug;
      if (!slug) continue;
      entries.push({ index: slug, name });
      if (!byIndex.has(slug)) byIndex.set(slug, row);
    }
    if (entries.length === 0) return undefined;

    const matchTarget = preResolved.kind === 'exact' || preResolved.kind === 'fuzzy' ? preResolved.index : query;
    const resolved = resolveSrdQuery(matchTarget, entries, {});
    if (resolved.kind === 'ambiguous') {
      return { kind, ruleset: '5r', source: '2024-open5e', fallbackFrom5r: false, query, candidates: resolved.candidates };
    }
    if (resolved.kind === 'none') return undefined;
    const matched = byIndex.get(resolved.index);
    if (matched === undefined) return undefined;
    const note = preResolved.kind === 'fuzzy' || resolved.kind === 'fuzzy'
      ? `（「${query}」按 ${resolved.index} 查到）`
      : undefined;
    return {
      kind,
      ruleset: '5r',
      source: '2024-open5e',
      fallbackFrom5r: false,
      data: matched,
      ...(note !== undefined ? { note } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * 按规则版本查询 SRD：
 * - `5e`：直连 2014 SRD 5.1 (`dnd5eapi.co/api/2014`)
 * - `5r`：优先请求 Open5e SRD 5.2 (`api.open5e.com/v2/{spells,creatures}/?document__key__in=srd-2024`)，
 *         失败或查无再尝试 `dnd5eapi.co/api/2024`，仍失败/404/超时则自动回退 `dnd5eapi.co/api/2014` 并标注 `fallbackFrom5r: true`。
 */
export async function lookupSrdForRuleset(
  kind: SrdKind,
  query: string,
  ruleset: SrdRuleset,
  options: SrdLookupOptions = {},
): Promise<SrdLookupForRulesetResult> {
  if (ruleset === '5e') {
    return lookupDnd5eApi('2014', kind, query, '5e', false, options);
  }

  const open5eHit = await lookupOpen5e2024(kind, query, options);
  if (open5eHit !== undefined) return open5eHit;

  try {
    return await lookupDnd5eApi('2024', kind, query, '5r', false, options);
  } catch {
    return lookupDnd5eApi('2014', kind, query, '5r', true, options);
  }
}

function namedFieldText(v: unknown): string {
  if (isRecord(v)) return asString(v.name) ?? asString(v.key) ?? '';
  return joinText(v);
}

function formatNamedList(v: unknown, max: number): string {
  if (!Array.isArray(v)) return '';
  return v
    .filter(isRecord)
    .map((entry) => `${String(entry.name ?? '')}: ${String(entry.desc ?? '')}`)
    .join('\n')
    .slice(0, max);
}

/** 把 5e / 5R（Open5e v2 或 dnd5eapi）SRD 查询结果格式化为精简可读文本 */
export function formatSrdForRuleset(kind: SrdKind, result: SrdLookupForRulesetResult): string {
  const header = result.fallbackFrom5r
    ? '[回退 2014 SRD 5.1]'
    : (result.ruleset === '5r' ? '[5R SRD 5.2]' : '');

  if ('candidates' in result) {
    const body = candidatesText(result.query, result.candidates);
    return header ? `${header}\n${body}` : body;
  }

  const data = result.data;
  const bodyLines: string[] = [];
  if (kind === 'spells') {
    const school = namedFieldText(data.school);
    const range = asString(data.range_text) ?? joinText(data.range);
    const desc = joinText(data.desc).slice(0, 900);
    const higher = joinText(data.higher_level).slice(0, 300);
    bodyLines.push(
      `${joinText(data.name)}｜${joinText(data.level)} 环 ${school}`.trim(),
      `施法时间 ${joinText(data.casting_time)}，距离 ${range}，持续 ${joinText(data.duration)}${data.concentration === true ? '（专注）' : ''}`,
      desc,
    );
    if (higher) bodyLines.push(`升环：${higher}`);
  } else {
    const ac = armorValue(data.armor_class);
    const abilityScores = isRecord(data.ability_scores) ? data.ability_scores : undefined;
    const abilitiesLine = ABILITIES
      .map((key) => `${key.toUpperCase()} ${String(data[SRD_ABILITY_KEYS[key]] ?? abilityScores?.[key] ?? '?')}`)
      .join(' ');
    const hitDice = asString(data.hit_points_dice) ?? asString(data.hit_dice) ?? '';
    const traits = formatNamedList(data.special_abilities ?? data.traits, 600);
    const actions = formatNamedList(data.actions, 900);
    bodyLines.push(
      `${joinText(data.name)}｜${namedFieldText(data.size)} ${namedFieldText(data.type)}，CR ${joinText(data.challenge_rating)}`,
      `AC ${String(ac ?? '?')}，HP ${joinText(data.hit_points)}${hitDice ? `（${hitDice}）` : ''}`,
      abilitiesLine,
    );
    if (traits) bodyLines.push(traits);
    if (actions) bodyLines.push(actions);
  }

  const parts = [header, result.note ?? '', bodyLines.filter(Boolean).join('\n')].filter(Boolean);
  return parts.join('\n');
}

export const SRD_ABILITY_KEYS = {
  str: 'strength', dex: 'dexterity', con: 'constitution', int: 'intelligence', wis: 'wisdom', cha: 'charisma',
} as const satisfies Record<Ability, string>;

function armorValue(raw: unknown): unknown {
  const first = Array.isArray(raw) ? raw[0] : raw;
  return isRecord(first) ? first.value : first;
}

function firstDamage(damage: Record<string, unknown>): string | undefined {
  const from = damage.from as { options?: { damage_dice?: unknown }[] } | undefined;
  const dice = damage.damage_dice ?? from?.options?.[0]?.damage_dice;
  return typeof dice === 'string' ? dice.replace(/\s+/g, '') : undefined;
}

const SRD_TRAIT_MAP: Record<string, string> = {
  'Undead Fortitude': '不死坚韧',
  'Pack Tactics': '集群战术',
  'Blood Frenzy': '血腥狂乱',
};

function firstAttack(actions: Record<string, unknown>[], inferFromText: boolean) {
  for (const action of actions) {
    const desc = inferFromText ? asString(action.desc) ?? '' : '';
    let attackBonus = asNumber(action.attack_bonus);
    if (attackBonus === undefined) {
      const hit = /([+-]\d+)\s*to\s*hit/i.exec(desc);
      if (!hit) continue;
      attackBonus = Number(hit[1]);
    }
    let damage: string | undefined;
    if (Array.isArray(action.damage) && isRecord(action.damage[0])) {
      damage = firstDamage(action.damage[0]);
    } else if (inferFromText) {
      const dice = typeof action.damage_dice === 'string' ? action.damage_dice : /\((\d+d\d+(?:\s*[+-]\s*\d+)?)\)/.exec(desc)?.[1];
      damage = dice?.replace(/\s+/g, '');
    }
    return { name: String(inferFromText ? action.name ?? '' : action.name), attackBonus, damage };
  }
}

/** 将 5e / 5R SRD 怪物查询结果转为 `CharacterInput`（缺省字段与 2014 解析完全兼容） */
export function srdMonsterInputFromResult(result: SrdLookupForRulesetResult): Omit<CharacterInput, 'name'> {
  if ('candidates' in result) {
    throw new Error(candidatesText(result.query, result.candidates));
  }
  const data = result.data;
  const specials = Array.isArray(data.special_abilities) ? data.special_abilities : data.traits;
  const immune = data.condition_immunities;
  const immunities = Array.isArray(immune)
    ? immune.map((item) => isRecord(item) ? asString(item.index) ?? asString(item.name) : asString(item)?.trim()).filter((v) => v !== undefined)
    : asString(immune)?.split(',').map((s) => s.trim()).filter(Boolean);
  return monsterInput(data, {
    srd: slugFromEntry(data) || String(data.index ?? ''), ac: asNumber(armorValue(data.armor_class)),
    size: isRecord(data.size) ? data.size.name ?? data.size.key : data.size,
    scores: isRecord(data.ability_scores) ? data.ability_scores : undefined,
    specials: Array.isArray(specials) ? specials.filter(isRecord).map((s) => String(s.name ?? '')).filter(Boolean) : [],
    immunities, inferFromText: true,
  });
}

/** 直接读 2014 JSON 时保留原 index，只取显式的 attack_bonus 和 damage，不能从描述推断另一招。 */
export function srdMonsterInput(data: Record<string, unknown>): Omit<CharacterInput, 'name'> {
  const armor = data.armor_class;
  const immune = data.condition_immunities;
  const specials = data.special_abilities;
  return monsterInput(data, {
    srd: String(data.index ?? ''), ac: asNumber(Array.isArray(armor) ? armor[0]?.value : armor), size: data.size,
    specials: Array.isArray(specials) ? specials.filter(isRecord).map((s) => String(s.name)) : [],
    immunities: Array.isArray(immune) ? immune.flatMap((item) => {
      const name = typeof item === 'string' ? item : item?.index ?? item?.name;
      return typeof name === 'string' ? [name] : [];
    }) : undefined,
    inferFromText: false,
  });
}

interface MonsterFields {
  srd: string;
  ac?: number;
  size: unknown;
  scores?: Record<string, unknown>;
  specials: string[];
  immunities?: string[];
  inferFromText: boolean;
}

function monsterInput(data: Record<string, unknown>, fields: MonsterFields): Omit<CharacterInput, 'name'> {
  const { srd, ac, size, scores, specials, immunities } = fields;
  const abilities: Partial<Record<Ability, number>> = {};
  for (const a of ABILITIES) {
    const v = asNumber(data[SRD_ABILITY_KEYS[a]]) ?? asNumber(scores?.[a]);
    if (v !== undefined) abilities[a] = v;
  }
  const actions = Array.isArray(data.actions) ? data.actions.filter(isRecord) : [];
  const chosenAttack = firstAttack(actions, fields.inferFromText);
  const traits = specials.map((name) => SRD_TRAIT_MAP[name]).filter((t) => t !== undefined);
  const input: Omit<CharacterInput, 'name'> = { kind: 'monster', abilities, srd };
  if (ac !== undefined) input.ac = ac;
  const hp = asNumber(data.hit_points);
  if (hp !== undefined) input.maxHp = hp;
  if (chosenAttack !== undefined) {
    input.attackBonus = chosenAttack.attackBonus;
    if (chosenAttack.damage !== undefined) input.damage = chosenAttack.damage;
  }
  if (traits.length > 0) input.traits = traits;

  if (immunities) input.conditionImmunities = immunities;

  const speedObj = isRecord(data.speed) ? data.speed : undefined;
  const walk = /(\d+)/.exec(String(speedObj?.walk ?? ''));
  if (walk !== null) input.speed = Number(walk[1]);
  const fly = /(\d+)/.exec(String(speedObj?.fly ?? ''));
  if (fly !== null && Number(fly[1]) > 0) input.flySpeed = Number(fly[1]);
  if (speedObj?.hover === true) input.hover = true;

  const parsedSize = parseCreatureSize(size);
  if (parsedSize !== undefined && parsedSize !== 'medium') input.size = parsedSize;

  let maxReach = 5;
  for (const act of actions) {
    const reach = Number(/reach\s+(\d+)\s*ft/i.exec(asString(act.desc) ?? '')?.[1]);
    if (reach > maxReach && reach <= 60) maxReach = reach;
  }
  if (maxReach > 5) input.reach = maxReach;

  const notes = [chosenAttack && `攻击：${chosenAttack.name}`, specials.join('、')].filter(Boolean).join('；');
  if (notes) input.notes = notes;
  return input;
}
