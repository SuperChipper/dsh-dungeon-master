/**
 * 模组：章节 → 场景 → 房间，加上 NPC、线索、任务和剧情 flag。
 *
 * 模组是只读内容，从 JSON 加载后不改；跑团中变化的东西都在 Campaign 里。
 * 剧情状态只有一种原语：flag。触发器、任务、出口门槛、描述变体都读写 flag。
 * 触发器的「什么时候」用自然语言交给模型判断，「改了什么」是结构化的，由 dnd_story 校验 id。
 *
 * 房间 id 在整本模组里唯一，所以 Character.room / revealed / spawned 不用带场景前缀。
 * 旧的单地城（Dungeon）用 adventureFromDungeon 包成只有一个场景的模组。
 *
 * 加载位置：`<dnd 根目录>/adventures/<id>.json`，或 `adventures/<id>/adventure.json`
 * 加 `adventures/<id>/sites/*.json`（大模组按场景拆文件）。商业模组的文本只放本地，不要提交。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { Logger } from '../types.ts';
import {
  type ResolvedAdaptation,
  buildAdaptationAdventure,
  collectAdaptationWatchedFiles,
  ensureOutlineSite,
  mergeLocalSites,
  parseBaseImagePrefix,
  resolveAdventureImagePath,
  resolveEntityAlias,
} from './adaptation.ts';
import {
  type Dungeon,
  type DungeonMonster,
  type DungeonRoom,
  DungeonLibrary,
  type RoomGraph,
  exitsOf,
  validateMonster,
  validateRooms,
} from './dungeon.ts';
import { BUILTIN_DUNGEONS } from './dungeons/index.ts';
import { gridOf } from './grid.ts';
import { type Handout, inspectHandoutImages, validateHandoutRoots, validateHandouts } from './handouts.ts';
import { validateMechanism } from './mechanism.ts';
import { validateBoard } from './devices.ts';
import { type CreatureSize, SIZE_NAMES, defaultSpanForSize, sizeLabel } from './size.ts';
import { blocksMove, footprintBlocksMove } from './terrain.ts';

// ── 条件 ──

export type Attitude = 'friendly' | 'indifferent' | 'hostile';
export type QuestStatus = 'offered' | 'active' | 'completed' | 'rewarded' | 'failed';

export const ATTITUDES: readonly Attitude[] = ['friendly', 'indifferent', 'hostile'];
export const QUEST_STATUSES: readonly QuestStatus[] = ['offered', 'active', 'completed', 'rewarded', 'failed'];
export const FACT_VIAS = ['ask', 'persuade', 'intimidate', 'insight', 'captured', 'charmed', 'rumor'] as const;
export type FactVia = typeof FACT_VIAS[number];

// ── 战略时钟与势力表声明类型（供模组/改编层与 clocks.ts / factions.ts 共用） ──

const CLOCK_MODES_VALID = ['countdown', 'progress'] as const;
const CLOCK_CADENCES_VALID = ['long_rest', 'short_rest', 'any_rest', 'manual'] as const;

export interface ClockMilestone {
  /** 到达该刻度时触发（1..total） */
  at: number;
  /** 里程碑效果/事件提示（仅 DM 可见） */
  text: string;
  /** 触发该里程碑时自动设置的模组 flag 列表 */
  setFlags?: string[];
}

export interface AdventureClockDef {
  /** 模组内唯一时钟 id */
  id: string;
  /** 时钟名称（仅 DM 可见） */
  name: string;
  /** 满格/到期触发效果（仅 DM 可见） */
  effect: string;
  /** countdown（缺省，倒计时）或 progress（正向进度条） */
  mode?: 'countdown' | 'progress';
  /** 推进节奏（缺省由 clocks.ts 处理） */
  cadence?: 'long_rest' | 'short_rest' | 'any_rest' | 'manual';
  /** 总刻度（正整数 >= 1） */
  total: number;
  /** 可选初始值（progress 模式下为初始进度，默认 0；countdown 模式下可选） */
  initial?: number;
  /** 到期后是否循环重置 */
  repeat?: boolean;
  /** 多阶段里程碑 */
  milestones?: ClockMilestone[];
  /** 到期/满格时自动设置的模组 flag */
  setFlags?: string[];
  /** 可选 DM 备注 */
  notes?: string;
}

export const FACTION_STATUSES = [
  'hostile',
  'wary',
  'neutral',
  'friendly',
  'allied',
  'subdued',
  'recruited',
  'defeated',
] as const;
export type FactionStatus = (typeof FACTION_STATUSES)[number];

export interface AdventureFactionDef {
  /** 模组内唯一势力 id */
  id: string;
  /** 势力名称 */
  name: string;
  /** 势力别名（跨本去重/检索用） */
  aliases?: string[];
  /** DM 视角简述 */
  summary?: string;
  /** 势力目标/动机 */
  goal?: string;
  /** 初始数值好感（默认 0） */
  standing?: number;
  /** 好感下限（默认 -10） */
  minStanding?: number;
  /** 好感上限（默认 10） */
  maxStanding?: number;
  /** 好感分档说明，如 { "-5": "敌对追杀", "5": "愿意补给" } */
  tiers?: Record<string, string>;
  /** 初始离散态势（默认 neutral） */
  status?: FactionStatus;
  /** 初始 DM 备注 */
  notes?: string;
}

export type SiteStatus = 'unpacked' | 'outline';

export interface SourceRef {
  book?: string;
  chapter?: string;
  notes?: string;
}

export interface SourceDirEntry {
  /** 改编层（'adaptation'）或挂载底座 id */
  id: string;
  /** 展示名称 */
  label?: string;
  /** 绝对目录路径 */
  dir: string;
  /** 检索优先级权重（越小越优先；改编层为 0，底座从 1 递增） */
  priority: number;
  /** 是否为改编层目录 */
  isAdaptation?: boolean;
}

/** 字符串是 flag id 的简写 */
export type Condition =
  | string
  | { flag: string }
  /** 房间或场景 id：去过就算 */
  | { visited: string }
  | { quest: string; status: QuestStatus | QuestStatus[] }
  | { npc: string; alive?: boolean; attitude?: Attitude; met?: boolean }
  /** 玩家知道这条线索 */
  | { lead: string }
  /** 全队 PC 最低等级 ≥ n */
  | { level: number }
  /** 战略时钟条件：按时钟 id 检查当前刻度区间或是否已触发 */
  | { clock: string; min?: number; max?: number; triggered?: boolean }
  /** 势力条件：按势力 id 检查好感区间或离散态势 */
  | { faction: string; minStanding?: number; maxStanding?: number; status?: FactionStatus | FactionStatus[] }
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition };

// ── 房间里的剧情 ──

/** 模组里的 Developments：条件触发的状态变化 */
export interface Trigger {
  id: string;
  /** 自然语言的触发条件，模型判断，如「队伍在门厅大声喧哗」 */
  when: string;
  /** 满足时才能触发 */
  requires?: Condition;
  /** 发生了什么（DM 视角，模型据此叙述） */
  then: string;
  set?: string[];
  clear?: string[];
  leads?: string[];
  /** 追加的怪物（援兵、挣脱锁链的狼），刷在触发器所在房间 */
  spawn?: DungeonMonster[];
  /** 互斥触发器 id 列表（双向生效：任一已触发后，其余不可再触发也不再列为待触发，避免互斥机关同时落档） */
  mutex?: string[];
  /** 默认只触发一次；false = 可以重复 */
  once?: boolean;
}

/** 条件满足时换一套描述（后面的变体优先） */
export interface Variant {
  when: Condition;
  playerView?: string;
  dmNotes?: string;
}

/** 一条能被揭示的信息，挂在 NPC 或知识块上 */
export interface Fact {
  id: string;
  /** 玩家得知的内容（转述，可以说出口） */
  text: string;
  /** ask 直接问；persuade/intimidate/insight 要检定；captured/charmed 要求对方处在那个状态；rumor 酒馆传闻 */
  via: 'ask' | 'persuade' | 'intimidate' | 'insight' | 'captured' | 'charmed' | 'rumor';
  /** 有 DC 的要先 dnd_check 成功，再 dnd_story fact passed=true */
  dc?: number;
  requires?: Condition;
  leads?: string[];
  set?: string[];
}

/** 无名群体掌握的信息，如「任意一只被俘的地精」 */
export interface KnowledgeBlock {
  holder: string;
  facts: Fact[];
}

// ── 模组 ──

export interface FlagDef {
  id: string;
  /** 摘要里展示给 DM 的说明；不写就是内部 flag，不进摘要 */
  label?: string;
  /** 可选显式所属章节 ID；省略时自动按场景/房间/NPC/任务引用推断，用于动态快照按章节分流 */
  chapter?: string;
}

export interface Chapter {
  id: string;
  name: string;
  mode: 'linear' | 'hub' | 'sandbox' | 'dungeon';
  /** 一句话章节目标，进摘要 */
  goal: string;
  /** 本章跑团要点（DM 视角）；只注入当前章，不注入整本书 */
  dmGuide: string;
  /** 满足时摘要提示可以进入 next */
  exitWhen?: Condition;
  next?: string;
}

/**
 * 场景。dungeon（默认）：有坐标的房间图，只能走相邻房间。
 * hub：城镇，地点之间随便走（不用写 exits，坐标可省，加载时自动排版），
 * 地点可以用 knownWhen 藏起来，从任何地点都能出发去别的场景。
 */
export interface Site {
  id: string;
  name: string;
  kind?: 'dungeon' | 'hub';
  /** unpacked（缺省，已精拆）或 outline（大纲占位场景，可省 rooms，加载时自动合成稳定入口房） */
  status?: SiteStatus;
  /** 原书/改编推荐队伍等级区间（outline 进入预警与按需精拆调难用） */
  recommendedLevels?: { min: number; max: number };
  /** 原书定位参考（outline 软提醒与按需精拆快车道用） */
  sourceRef?: SourceRef;
  chapter?: string;
  /** DM 视角的一两句概述 */
  summary?: string;
  /** 首次抵达时念给玩家的话 */
  arrival?: string;
  /** 全场景通用规则：光照、声音、地形、掩护（General Features） */
  features?: string;
  /** 满足后玩家才知道这个场景；不写 = 一开始就知道 */
  knownWhen?: Condition;
  knowledge?: KnowledgeBlock[];
  /** 从别的场景过来时进入的房间 */
  entry: string;
  rooms: DungeonRoom[];
  /** 模组书里的地图（玩家版）。dnd_map 优先发它，没有才画方框示意图 */
  maps?: SiteMap[];
}

/** 原图像素坐标：左上角 x、y，宽、高 */
export type MapRect = [number, number, number, number];

export interface SiteMap {
  /** 图片路径，相对模组目录；只有目录形式的模组能用 */
  image: string;
  /** fog：只露出去过的房间并裁到那一片；full：整张给玩家看（城镇、区域图） */
  reveal?: 'fog' | 'full';
  /** 房间在图上的位置。一个房间可以给几块（房间本身 + 连着它的走廊）；full 图只用来标队伍位置 */
  rooms: Record<string, MapRect | MapRect[]>;
}

export interface Npc {
  id: string;
  name: string;
  aliases?: string[];
  /** DM 一句话：是谁、和主线什么关系 */
  role: string;
  /** 玩家看得到的：外貌、神态 */
  look: string;
  /** 扮演提示：说话方式、口头禅 */
  voice?: string;
  motive: string;
  faction?: string;
  home: { room: string };
  attitude: Attitude;
  /** 战斗数据：SRD index 或完整怪物数据；不写 = 平民 */
  stat?: { srd: string } | DungeonMonster;
  /** 具名施法者的可抄/随身法术书清单（dnd_lookup npc 直接展示，避免翻原书） */
  spellbook?: string[];
  /** 开战（fight=true）时自动同场刷出的随行护卫/扈从，免去主 DM 临场手建整队小怪 */
  escort?: DungeonMonster[];
  knows: Fact[];
  /** 这个 NPC 发布的任务 */
  offers?: string[];
  /** 能加入队伍（护送、同行） */
  canJoin?: boolean;
}

/** 线索图的一条边：玩家知道之后，某个场景 / NPC / 任务变成「已知」 */
export interface Lead {
  id: string;
  /** 玩家视角的一句话 */
  text: string;
  points: { site?: string; room?: string; npc?: string; quest?: string };
  /** 满足后这条线索算解决了，不再进摘要 */
  resolvedWhen?: Condition;
}

export interface QuestReward {
  gp?: number;
  items?: string[];
  set?: string[];
  text?: string;
  /** 要回去找发布人才拿得到 */
  atGiver?: boolean;
}

export interface Quest {
  id: string;
  name: string;
  giver?: string;
  /** 玩家视角的任务说明 */
  brief: string;
  dmNotes?: string;
  target: { site?: string; room?: string };
  /** 满足后自动变成 completed（奖励还没发） */
  completeWhen: Condition;
  failWhen?: Condition;
  reward: QuestReward;
}

/** 场景之间的路：有 routes 时跨场景移动必须沿着路走 */
export interface Route {
  from: string;
  to: string;
  days?: number;
  note?: string;
}

export interface Milestone {
  when: Condition;
  level: number;
  text?: string;
}

export interface Adventure {
  id: string;
  name: string;
  credits?: string;
  levels?: { start: number; end: number };
  /** 模组按几人写的遭遇；缺省 4（官方模组的默认）。本桌人多时 dnd_move 刷怪会提醒怎么调 */
  partySize?: number;
  /** 整本模组的 DM 机密：反派、计划、东西真正在哪；每条一句 */
  truth: string[];
  /** 开团念给玩家的开场（/dnd new 会直接发到群里） */
  hook: string;
  /** 进入第一个场景之前 DM 要带玩家做的事（互相介绍、和委托人的交情、行进队形……），一步一条 */
  opening?: string[];
  /** 开局所在的房间 id */
  start: string;
  chapters: Chapter[];
  sites: Site[];
  npcs: Npc[];
  leads: Lead[];
  quests: Quest[];
  /** flag 要先声明，校验和工具都会拒绝没声明的 */
  flags: FlagDef[];
  /** 玩家讲义白名单；未绑定事件的条目由 DM 手动发放。 */
  handouts?: Handout[];
  /** 模组/改编层预设战略时钟（建团自动入档、旧团懒同步） */
  clocks?: AdventureClockDef[];
  /** 模组/改编层预设势力表（建团自动入档、旧团懒同步） */
  factions?: AdventureFactionDef[];
  routes?: Route[];
  milestones?: Milestone[];
  /** 目录形式模组的所在目录，地图图片相对它；加载时填，不写在 JSON 里 */
  dir?: string;
  /** 改编层解析元数据（挂载底座、去重实体、裁剪列表）；加载时填，不写在 JSON 里 */
  adaptation?: ResolvedAdaptation;
  /** 多源原书检索目录（改编层 + 各挂载底座）；加载时填，不写在 JSON 里 */
  sourceDirs?: SourceDirEntry[];
  /** 挂载只读底座目录映射（baseId -> 绝对路径，供 baseId:img/... 安全解析）；加载时填 */
  baseDirs?: Record<string, string>;
}

// ── 索引 ──

interface AdventureIndex {
  graph: RoomGraph;
  siteOf: Map<string, Site>;
}

const indexes = new WeakMap<Adventure, AdventureIndex>();

function indexOf(adv: Adventure): AdventureIndex {
  let index = indexes.get(adv);
  if (index === undefined) {
    const siteOf = new Map<string, Site>();
    for (const site of adv.sites) for (const room of site.rooms) siteOf.set(room.id, site);
    index = { graph: { rooms: adv.sites.flatMap((s) => s.rooms) }, siteOf };
    indexes.set(adv, index);
  }
  return index;
}

/** 整本模组的全部房间，传给 findRoom / exitsOf 这类函数 */
export function roomGraph(adv: Adventure): RoomGraph {
  return indexOf(adv).graph;
}

export function siteOfRoom(adv: Adventure, roomId: string): Site | undefined {
  return indexOf(adv).siteOf.get(roomId);
}

export function findSite(adv: Adventure, siteId: string): Site | undefined {
  const q = siteId.trim();
  const direct = adv.sites.find((s) => s.id === q);
  if (direct !== undefined) return direct;
  const entity = resolveEntityAlias(adv, q, 'site');
  return entity === undefined ? undefined : adv.sites.find((s) => s.id === entity.canonicalId);
}

export function findNpc(adv: Adventure, query: string): Npc | undefined {
  const q = query.trim();
  const qLower = q.toLowerCase();
  const direct = adv.npcs.find((n) => n.id === q)
    ?? adv.npcs.find((n) => n.name === q || n.aliases?.includes(q) === true)
    ?? adv.npcs.find((n) => n.id.toLowerCase() === qLower || n.name.toLowerCase() === qLower || n.aliases?.some((a) => a.toLowerCase() === qLower) === true);
  if (direct !== undefined) return direct;
  const entity = resolveEntityAlias(adv, q, 'npc');
  return entity === undefined ? undefined : adv.npcs.find((n) => n.id === entity.canonicalId);
}

export function findQuest(adv: Adventure, query: string): Quest | undefined {
  const q = query.trim();
  return adv.quests.find((x) => x.id === q) ?? adv.quests.find((x) => x.name === q);
}

export function findLead(adv: Adventure, id: string): Lead | undefined {
  return adv.leads.find((l) => l.id === id.trim());
}

export function isHub(site: Site | undefined): boolean {
  return site?.kind === 'hub';
}

const HUB_COLUMNS = 4;

/** 城镇地点没写坐标的按网格排开（地图用），没写 exits 的补空数组 */
function layoutHub(site: Site): void {
  site.rooms.forEach((room, i) => {
    const r = room as Partial<DungeonRoom>;
    if (typeof r.x !== 'number' || typeof r.y !== 'number') {
      r.x = (i % HUB_COLUMNS) * 5;
      r.y = Math.floor(i / HUB_COLUMNS) * 4;
    }
    r.w ??= 4;
    r.h ??= 3;
    r.exits ??= [];
    r.dmNotes ??= '';
  });
}

/** 所有触发器（连同它所在的房间） */
export function allTriggers(adv: Adventure): Array<{ trigger: Trigger; room: DungeonRoom }> {
  return adv.sites.flatMap((s) => s.rooms.flatMap((room) => (room.triggers ?? []).map((trigger) => ({ trigger, room }))));
}

/** 所有可揭示的信息，连同持有者的说明 */
export function allFacts(adv: Adventure): Array<{ fact: Fact; holder: string; npc?: Npc }> {
  const result: Array<{ fact: Fact; holder: string; npc?: Npc }> = [];
  for (const npc of adv.npcs) for (const fact of npc.knows) result.push({ fact, holder: npc.name, npc });
  for (const site of adv.sites) {
    for (const block of site.knowledge ?? []) for (const fact of block.facts) result.push({ fact, holder: block.holder });
    for (const room of site.rooms) {
      for (const block of room.knowledge ?? []) for (const fact of block.facts) result.push({ fact, holder: block.holder });
    }
  }
  return result;
}

// ── 校验 ──

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

function walkCondition(cond: Condition, visit: (atom: Exclude<Condition, { all: unknown } | { any: unknown } | { not: unknown }>) => void): void {
  if (typeof cond === 'object' && cond !== null) {
    if ('all' in cond) return cond.all.forEach((c) => walkCondition(c, visit));
    if ('any' in cond) return cond.any.forEach((c) => walkCondition(c, visit));
    if ('not' in cond) return walkCondition(cond.not, visit);
  }
  visit(cond as Exclude<Condition, { all: unknown } | { any: unknown } | { not: unknown }>);
}

/** 校验模组结构和所有引用；不合法时抛出带原因的错误 */
function validateSiteMaps(site: Site): void {
  if (site.maps === undefined) return;
  if (!Array.isArray(site.maps)) throw new Error(`场景 ${site.id} 的 maps 要是数组`);
  const own = new Set(site.rooms.map((r) => r.id));
  for (const map of site.maps) {
    if (typeof map.image !== 'string' || map.image.length === 0) throw new Error(`场景 ${site.id} 的地图缺少 image`);
    if (map.reveal !== undefined && map.reveal !== 'fog' && map.reveal !== 'full') throw new Error(`场景 ${site.id} 的地图 reveal 只能是 fog 或 full`);
    if (typeof map.rooms !== 'object' || map.rooms === null) throw new Error(`场景 ${site.id} 的地图缺少 rooms`);
    for (const [roomId, value] of Object.entries(map.rooms)) {
      if (!own.has(roomId)) throw new Error(`场景 ${site.id} 的地图 ${map.image} 标了不属于本场景的房间 ${roomId}`);
      const rects = mapRects(value);
      const bad = rects.length === 0 || rects.some((r) => !Array.isArray(r) || r.length !== 4 || r.some((n) => typeof n !== 'number' || n < 0) || r[2] === 0 || r[3] === 0);
      if (bad) throw new Error(`场景 ${site.id} 的地图里房间 ${roomId} 的位置要写成 [x, y, 宽, 高]（或几个这样的数组）`);
    }
  }
}

/** 一个房间在地图上的全部矩形（单个矩形也统一成数组） */
export function mapRects(value: MapRect | MapRect[]): MapRect[] {
  return Array.isArray(value[0]) ? (value as MapRect[]) : [value as MapRect];
}

export function validateAdventure(input: unknown): Adventure {
  const raw = input as Partial<Adventure>;
  if (typeof raw !== 'object' || raw === null) throw new Error('模组必须是对象');
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) throw new Error('模组 id 只能用小写字母、数字和短横线');
  if (typeof raw.name !== 'string') throw new Error(`模组 ${raw.id} 缺少 name`);
  if (!Array.isArray(raw.sites) || raw.sites.length === 0) throw new Error(`模组 ${raw.id} 缺少 sites`);
  const adv: Adventure = {
    truth: [],
    hook: '',
    chapters: [],
    npcs: [],
    leads: [],
    quests: [],
    flags: [],
    ...raw,
  } as Adventure;
  const where = `模组 ${adv.id}`;

  const unique = (kind: string, ids: string[]): Set<string> => {
    const set = new Set<string>();
    for (const id of ids) {
      if (typeof id !== 'string' || id.length === 0 || set.has(id)) throw new Error(`${where}：${kind} id 缺失或重复: ${id}`);
      set.add(id);
    }
    return set;
  };

  const roomIds = new Set<string>();
  const siteIds = unique('场景', adv.sites.map((s) => s.id));
  for (const site of adv.sites) {
    if (site.status !== undefined && site.status !== 'unpacked' && site.status !== 'outline') {
      throw new Error(`场景 ${site.id} 的 status 只能是 unpacked 或 outline`);
    }
    if (site.recommendedLevels !== undefined) {
      const rl = site.recommendedLevels;
      if (
        typeof rl !== 'object' || rl === null
        || typeof rl.min !== 'number' || !Number.isInteger(rl.min) || rl.min < 1
        || typeof rl.max !== 'number' || !Number.isInteger(rl.max) || rl.max < rl.min
      ) {
        throw new Error(`场景 ${site.id} 的 recommendedLevels 必须是 { min, max } 正整数且 min <= max`);
      }
    }
    if (site.sourceRef !== undefined && (typeof site.sourceRef !== 'object' || site.sourceRef === null)) {
      throw new Error(`场景 ${site.id} 的 sourceRef 必须是对象`);
    }
    if (site.status === 'outline') ensureOutlineSite(site);
    if (typeof site.name !== 'string' || !Array.isArray(site.rooms) || site.rooms.length === 0) throw new Error(`场景 ${site.id} 缺少 name 或 rooms`);
    if (site.kind !== undefined && site.kind !== 'dungeon' && site.kind !== 'hub') throw new Error(`场景 ${site.id} 的 kind 只能是 dungeon 或 hub`);
    if (isHub(site)) layoutHub(site);
    validateRooms(`场景 ${site.id}`, site.rooms, roomIds, { deferBattlemapTo: true });
    if (!site.rooms.some((r) => r.id === site.entry)) throw new Error(`场景 ${site.id} 的 entry 不是本场景的房间`);
    validateSiteMaps(site);
  }
  for (const site of adv.sites) {
    for (const room of site.rooms) {
      for (const area of room.battlemap?.areas ?? []) {
        if (area.to !== undefined && !roomIds.has(area.to)) {
          throw new Error(`房间 ${room.id} 的 battlemap：${area.name ?? area.kind} 的 to 指向不存在的房间 ${area.to}`);
        }
      }
    }
  }
  if (!roomIds.has(adv.start)) throw new Error(`${where}：start 不是有效房间`);
  if (adv.opening !== undefined && (!Array.isArray(adv.opening) || adv.opening.some((s) => typeof s !== 'string'))) {
    throw new Error(`${where}：opening 要是字符串数组`);
  }

  const chapterIds = unique('章节', adv.chapters.map((c) => c.id));
  const npcIds = unique('NPC', adv.npcs.map((n) => n.id));
  const leadIds = unique('线索', adv.leads.map((l) => l.id));
  const questIds = unique('任务', adv.quests.map((q) => q.id));
  const flagIds = unique('flag', adv.flags.map((f) => f.id));
  const clockIds = unique('时钟', (adv.clocks ?? []).map((ck) => ck.id));
  const factionIds = unique('势力', (adv.factions ?? []).map((f) => f.id));
  const triggerIds = unique('触发器', allTriggers(adv).map((t) => t.trigger.id));
  unique('信息', allFacts(adv).map((f) => f.fact.id));
  validateHandouts(adv, { roomIds, triggerIds, npcIds, flagIds });

  const need = (ok: boolean, message: string): void => {
    if (!ok) throw new Error(`${where}：${message}`);
  };
  const checkCondition = (cond: Condition | undefined, owner: string): void => {
    if (cond === undefined) return;
    walkCondition(cond, (atom) => {
      if (typeof atom === 'string') return need(flagIds.has(atom), `${owner} 的条件用了没声明的 flag「${atom}」`);
      if ('flag' in atom) return need(flagIds.has(atom.flag), `${owner} 的条件用了没声明的 flag「${atom.flag}」`);
      if ('visited' in atom) return need(roomIds.has(atom.visited) || siteIds.has(atom.visited), `${owner} 的条件指向不存在的房间/场景 ${atom.visited}`);
      if ('quest' in atom) return need(questIds.has(atom.quest), `${owner} 的条件指向不存在的任务 ${atom.quest}`);
      if ('npc' in atom) return need(npcIds.has(atom.npc), `${owner} 的条件指向不存在的 NPC ${atom.npc}`);
      if ('lead' in atom) return need(leadIds.has(atom.lead), `${owner} 的条件指向不存在的线索 ${atom.lead}`);
      if ('level' in atom) return need(typeof atom.level === 'number', `${owner} 的 level 条件要是数字`);
      if ('clock' in atom) {
        need(typeof atom.clock === 'string' && clockIds.has(atom.clock), `${owner} 的条件指向不存在的时钟 ${String(atom.clock)}`);
        if (atom.min !== undefined) need(typeof atom.min === 'number' && Number.isFinite(atom.min), `${owner} 的 clock.min 要是数字`);
        if (atom.max !== undefined) need(typeof atom.max === 'number' && Number.isFinite(atom.max), `${owner} 的 clock.max 要是数字`);
        if (atom.triggered !== undefined) need(typeof atom.triggered === 'boolean', `${owner} 的 clock.triggered 要是布尔值`);
        return;
      }
      if ('faction' in atom) {
        need(typeof atom.faction === 'string' && factionIds.has(atom.faction), `${owner} 的条件指向不存在的势力 ${String(atom.faction)}`);
        if (atom.minStanding !== undefined) need(typeof atom.minStanding === 'number' && Number.isFinite(atom.minStanding), `${owner} 的 faction.minStanding 要是数字`);
        if (atom.maxStanding !== undefined) need(typeof atom.maxStanding === 'number' && Number.isFinite(atom.maxStanding), `${owner} 的 faction.maxStanding 要是数字`);
        if (atom.status !== undefined) {
          const list = Array.isArray(atom.status) ? atom.status : [atom.status];
          need(list.length > 0 && list.every((st) => FACTION_STATUSES.includes(st)), `${owner} 的 faction.status 无效，只能是 ${FACTION_STATUSES.join('/')}`);
        }
        return;
      }
      need(false, `${owner} 的条件格式不对: ${JSON.stringify(atom)}`);
    });
  };
  const checkFlags = (ids: string[] | undefined, owner: string): void => {
    for (const id of ids ?? []) need(flagIds.has(id), `${owner} 设置了没声明的 flag「${id}」`);
  };
  const checkLeads = (ids: string[] | undefined, owner: string): void => {
    for (const id of ids ?? []) need(leadIds.has(id), `${owner} 指向不存在的线索 ${id}`);
  };

  for (const chapter of adv.chapters) {
    need(chapter.next === undefined || chapterIds.has(chapter.next), `章节 ${chapter.id} 的 next 不存在`);
    checkCondition(chapter.exitWhen, `章节 ${chapter.id}`);
  }
  for (const site of adv.sites) {
    need(site.chapter === undefined || chapterIds.has(site.chapter), `场景 ${site.id} 的 chapter 不存在`);
    checkCondition(site.knownWhen, `场景 ${site.id}`);
    for (const room of site.rooms) {
      need(room.knownWhen === undefined || isHub(site), `房间 ${room.id} 的 knownWhen 只用于城镇（hub）地点；地城里藏房间用暗门`);
      need(room.knownWhen === undefined || room.id !== site.entry, `场景 ${site.id} 的入口不能藏起来（knownWhen）`);
      checkCondition(room.knownWhen, `地点 ${room.id}`);
      validateMechanism(room, checkCondition, roomIds);
      validateBoard(room, flagIds);
      for (const ref of room.board?.objects ?? []) {
        const point = room.points!.find(p => p.id === ref.point)!;
        const region = site.maps?.find(m => Object.hasOwn(m.rooms, room.id))?.rooms[room.id];
        if (!region || !mapRects(region).some(([x, y, w, h]) => point.x >= x && point.x < x + w && point.y >= y && point.y < y + h)) {
          throw new Error('房间 ' + room.id + ' 的公开编号地标不在玩家图内：' + point.id);
        }
      }
      for (const exit of room.exits) checkCondition(exit.requires, `${room.id} → ${exit.to} 的出口`);
      for (const variant of room.variants ?? []) checkCondition(variant.when, `房间 ${room.id} 的描述变体`);
      for (const id of room.npcs ?? []) need(npcIds.has(id), `房间 ${room.id} 列了不存在的 NPC ${id}`);
      for (const t of room.triggers ?? []) {
        checkCondition(t.requires, `触发器 ${t.id}`);
        checkFlags(t.set, `触发器 ${t.id}`);
        checkFlags(t.clear, `触发器 ${t.id}`);
        checkLeads(t.leads, `触发器 ${t.id}`);
        if (t.spawn !== undefined) {
          need(Array.isArray(t.spawn), `触发器 ${t.id} 的 spawn 要是怪物数组`);
          t.spawn.forEach((m, i) => validateMonster(`触发器 ${t.id} 的 spawn[${i}]`, m));
        }
        if (t.mutex !== undefined) {
          need(Array.isArray(t.mutex), `触发器 ${t.id} 的 mutex 要是字符串数组`);
          for (const mId of t.mutex) {
            need(typeof mId === 'string' && triggerIds.has(mId), `触发器 ${t.id} 的 mutex 指向不存在的触发器「${String(mId)}」`);
            need(mId !== t.id, `触发器 ${t.id} 的 mutex 不能指向自己`);
          }
        }
      }
    }
  }
  for (const { fact } of allFacts(adv)) {
    need(FACT_VIAS.includes(fact.via), `信息 ${fact.id} 的 via 无效（收到 ${String(fact.via)}），只能是 ${FACT_VIAS.join('/')}`);
    checkCondition(fact.requires, `信息 ${fact.id}`);
    checkFlags(fact.set, `信息 ${fact.id}`);
    checkLeads(fact.leads, `信息 ${fact.id}`);
  }
  for (const npc of adv.npcs) {
    need(roomIds.has(npc.home?.room), `NPC ${npc.id} 的 home.room 不存在`);
    need(ATTITUDES.includes(npc.attitude), `NPC ${npc.id} 的 attitude 无效（收到 ${String(npc.attitude)}），只能是 ${ATTITUDES.join('/')}`);
    need(Array.isArray(npc.knows), `NPC ${npc.id} 缺少 knows`);
    if (npc.stat !== undefined) {
      if ('hp' in npc.stat || 'ac' in npc.stat || 'name' in npc.stat) {
        validateMonster(`NPC ${npc.id} 的 stat`, npc.stat, { allowOmitCount: true });
      } else {
        need(typeof npc.stat.srd === 'string' && npc.stat.srd.trim().length > 0, `NPC ${npc.id} 的 stat 要写完整怪物数据或有效 srd`);
      }
    }
    if (npc.spellbook !== undefined) {
      need(Array.isArray(npc.spellbook) && npc.spellbook.every((s) => typeof s === 'string' && s.trim().length > 0), `NPC ${npc.id} 的 spellbook 要是非空字符串数组`);
    }
    if (npc.escort !== undefined) {
      need(Array.isArray(npc.escort), `NPC ${npc.id} 的 escort 要是怪物数组`);
      npc.escort.forEach((m, i) => validateMonster(`NPC ${npc.id} 的 escort[${i}]`, m));
    }
    for (const id of npc.offers ?? []) need(questIds.has(id), `NPC ${npc.id} 发布了不存在的任务 ${id}`);
  }
  for (const lead of adv.leads) {
    const p = lead.points ?? {};
    need(p.site === undefined || siteIds.has(p.site), `线索 ${lead.id} 指向不存在的场景 ${p.site}`);
    need(p.room === undefined || roomIds.has(p.room), `线索 ${lead.id} 指向不存在的房间 ${p.room}`);
    need(p.npc === undefined || npcIds.has(p.npc), `线索 ${lead.id} 指向不存在的 NPC ${p.npc}`);
    need(p.quest === undefined || questIds.has(p.quest), `线索 ${lead.id} 指向不存在的任务 ${p.quest}`);
    checkCondition(lead.resolvedWhen, `线索 ${lead.id}`);
  }
  for (const quest of adv.quests) {
    need(quest.giver === undefined || npcIds.has(quest.giver), `任务 ${quest.id} 的发布人不存在`);
    need(quest.target?.site === undefined || siteIds.has(quest.target.site), `任务 ${quest.id} 的目标场景不存在`);
    need(quest.target?.room === undefined || roomIds.has(quest.target.room), `任务 ${quest.id} 的目标房间不存在`);
    need(quest.completeWhen !== undefined, `任务 ${quest.id} 缺少 completeWhen`);
    checkCondition(quest.completeWhen, `任务 ${quest.id}`);
    checkCondition(quest.failWhen, `任务 ${quest.id}`);
    checkFlags(quest.reward?.set, `任务 ${quest.id} 的奖励`);
  }
  for (const route of adv.routes ?? []) {
    need(siteIds.has(route.from) && siteIds.has(route.to), `路线 ${route.from} → ${route.to} 指向不存在的场景`);
  }
  for (const m of adv.milestones ?? []) checkCondition(m.when, `${m.level} 级里程碑`);
  for (const ck of adv.clocks ?? []) {
    need(typeof ck.name === 'string' && ck.name.trim().length > 0, `时钟 ${ck.id} 缺少 name`);
    need(typeof ck.effect === 'string' && ck.effect.trim().length > 0, `时钟 ${ck.id} 缺少 effect`);
    need(typeof ck.total === 'number' && Number.isInteger(ck.total) && ck.total >= 1, `时钟 ${ck.id} 的 total 必须是 >= 1 的整数`);
    if (ck.mode !== undefined) {
      need(CLOCK_MODES_VALID.includes(ck.mode), `时钟 ${ck.id} 的 mode 只能是 ${CLOCK_MODES_VALID.join('/')}`);
    }
    if (ck.cadence !== undefined) {
      need(CLOCK_CADENCES_VALID.includes(ck.cadence), `时钟 ${ck.id} 的 cadence 只能是 ${CLOCK_CADENCES_VALID.join('/')}`);
    }
    if (ck.initial !== undefined) {
      need(typeof ck.initial === 'number' && Number.isInteger(ck.initial) && ck.initial >= 0 && ck.initial <= ck.total, `时钟 ${ck.id} 的 initial 必须在 0..${ck.total} 之间`);
    }
    checkFlags(ck.setFlags, `时钟 ${ck.id}`);
    if (ck.milestones !== undefined) {
      need(Array.isArray(ck.milestones), `时钟 ${ck.id} 的 milestones 要是数组`);
      for (const ms of ck.milestones) {
        need(typeof ms.at === 'number' && Number.isInteger(ms.at) && ms.at >= 1 && ms.at <= ck.total, `时钟 ${ck.id} 的里程碑 at 必须在 1..${ck.total} 之间`);
        need(typeof ms.text === 'string' && ms.text.trim().length > 0, `时钟 ${ck.id} 的里程碑缺少 text`);
        checkFlags(ms.setFlags, `时钟 ${ck.id} 里程碑@${ms.at}`);
      }
    }
  }
  for (const f of adv.factions ?? []) {
    need(typeof f.name === 'string' && f.name.trim().length > 0, `势力 ${f.id} 缺少 name`);
    if (f.status !== undefined) {
      need(FACTION_STATUSES.includes(f.status), `势力 ${f.id} 的 status 无效，只能是 ${FACTION_STATUSES.join('/')}`);
    }
    if (f.standing !== undefined) need(typeof f.standing === 'number' && Number.isFinite(f.standing), `势力 ${f.id} 的 standing 要是数字`);
    if (f.minStanding !== undefined) need(typeof f.minStanding === 'number' && Number.isFinite(f.minStanding), `势力 ${f.id} 的 minStanding 要是数字`);
    if (f.maxStanding !== undefined) need(typeof f.maxStanding === 'number' && Number.isFinite(f.maxStanding), `势力 ${f.id} 的 maxStanding 要是数字`);
    if (f.minStanding !== undefined && f.maxStanding !== undefined) {
      need(f.minStanding <= f.maxStanding, `势力 ${f.id} 的 minStanding 不能大于 maxStanding`);
    }
  }
  return adv;
}

/**
 * 不致命但多半写漏了的地方：没人设置的 flag、发布人没列出的任务、线索太少的场景。
 * 加载时打警告，不拒绝模组。
 */
export function adventureWarnings(adv: Adventure): string[] {
  const warnings: string[] = [];
  const produced = new Set<string>();
  for (const { trigger } of allTriggers(adv)) for (const f of trigger.set ?? []) produced.add(f);
  for (const { fact } of allFacts(adv)) for (const f of fact.set ?? []) produced.add(f);
  for (const q of adv.quests) for (const f of q.reward.set ?? []) produced.add(f);
  for (const ck of adv.clocks ?? []) {
    for (const f of ck.setFlags ?? []) produced.add(f);
    for (const ms of ck.milestones ?? []) for (const f of ms.setFlags ?? []) produced.add(f);
  }
  const used = new Set<string>();
  const collect = (cond: Condition | undefined): void => {
    if (cond === undefined) return;
    walkCondition(cond, (atom) => {
      if (typeof atom === 'string') used.add(atom);
      else if ('flag' in atom) used.add(atom.flag);
    });
  };
  for (const site of adv.sites) {
    collect(site.knownWhen);
    for (const room of site.rooms) {
      collect(room.knownWhen);
      room.exits.forEach((e) => collect(e.requires));
      room.variants?.forEach((v) => collect(v.when));
      room.triggers?.forEach((t) => collect(t.requires));
      for (const action of room.mechanism?.actions ?? []) {
        for (const outcome of action.outcomes) {
          collect(outcome.requires);
          for (const id of outcome.set ?? []) produced.add(id);
        }
      }
    }
  }
  adv.chapters.forEach((c) => collect(c.exitWhen));
  adv.quests.forEach((q) => { collect(q.completeWhen); collect(q.failWhen); });
  adv.leads.forEach((l) => collect(l.resolvedWhen));
  adv.milestones?.forEach((m) => collect(m.when));
  for (const h of adv.handouts ?? []) for (const variant of h.variants ?? []) used.add(variant.flag);
  allFacts(adv).forEach(({ fact }) => collect(fact.requires));
  for (const flag of used) {
    if (!produced.has(flag)) warnings.push(`flag「${flag}」被条件用到，但没有触发器/信息/任务奖励会设置它（只能靠 dnd_story flag 手动设）`);
  }

  for (const quest of adv.quests) {
    const giver = quest.giver === undefined ? undefined : adv.npcs.find((n) => n.id === quest.giver);
    if (giver !== undefined && giver.offers?.includes(quest.id) !== true) warnings.push(`任务 ${quest.id} 的发布人 ${giver.id} 的 offers 里没有它`);
  }

  // 关键场景至少要有两条线索指过去（三线索原则的宽松版）；outline 大纲占位场景暂未精拆免报
  const startSite = siteOfRoom(adv, adv.start)?.id;
  for (const site of adv.sites) {
    if (site.id === startSite || site.knownWhen === undefined || site.status === 'outline') continue;
    const incoming = adv.leads.filter((l) => l.points.site === site.id || (l.points.room !== undefined && siteOfRoom(adv, l.points.room)?.id === site.id));
    if (incoming.length < 2) warnings.push(`场景 ${site.id} 只有 ${incoming.length} 条线索指向它，玩家可能找不到`);
  }

  // 同房间多个可重复且无前置/互斥约束的触发器：容易在战中或回溯时同时落成矛盾状态
  for (const site of adv.sites) {
    for (const room of site.rooms) {
      const unconstrained = (room.triggers ?? []).filter(
        (t) => t.once === false && t.requires === undefined && (t.mutex?.length ?? 0) === 0,
      );
      if (unconstrained.length >= 2) {
        warnings.push(`房间 ${room.id} 有多个无前置且可重复的触发器（${unconstrained.map((t) => t.id).join('、')}），若属互斥机关请补充 mutex 或 requires`);
      }
    }
  }

  // 具名施法者 NPC 验收：缺法术位 resources、依赖裸 SRD 模板或缺 spellbook 清单时给出明确提醒
  const SRD_CASTER_RE = /^(?:mage|archmage|lich|priest|druid|acolyte|cult-fanatic|drow-mage|necromancer|evoker|conjurer|abjurer|enchanter|illusionist|diviner|transmuter)$/i;
  const SPELLBOOK_CASTER_RE = /红袍|法师|大法师|巫妖|法术书|spellbook|wizard|archmage|lich/i;
  for (const npc of adv.npcs) {
    const stat = npc.stat;
    const statSrd = stat !== undefined && 'srd' in stat ? stat.srd : undefined;
    const statNotes = stat !== undefined && 'hp' in stat ? (stat.notes ?? '') : '';
    const isBareSrdCaster = stat !== undefined && !('hp' in stat) && statSrd !== undefined && SRD_CASTER_RE.test(statSrd);
    const explicitNonCasterSrd = statSrd !== undefined && !SRD_CASTER_RE.test(statSrd)
      && !/施法|法术位|法术书|spellbook|spellcasting/i.test(statNotes);
    const isSpellbookCaster = !/非施法|不会施法/.test(npc.role) && !explicitNonCasterSrd && (
      (statSrd !== undefined && /^(?:mage|archmage|lich|drow-mage|necromancer|evoker|conjurer|abjurer|enchanter|illusionist|diviner|transmuter)$/i.test(statSrd))
      || SPELLBOOK_CASTER_RE.test(`${npc.role.replace(/法师塔|法师居所/g, '')} ${statNotes}`)
    );
    if (isBareSrdCaster) {
      warnings.push(`具名施法者 NPC ${npc.id} 仅使用裸 SRD 模板（${statSrd}），开战不会自动带入法术位或护卫，建议写全 stat（含 resources）与 escort`);
    } else if (stat !== undefined && 'hp' in stat && isSpellbookCaster && (stat.resources === undefined || Object.keys(stat.resources).length === 0)) {
      warnings.push(`具名施法者 NPC ${npc.id} 的 stat 缺少法术位 resources，开战时将没有预设法术位`);
    }
    if (isSpellbookCaster && (npc.spellbook?.length ?? 0) === 0) {
      warnings.push(`具名施法者 NPC ${npc.id} 未写 spellbook（可抄/随身法术清单），玩家搜查法术书时 DM 需临时翻原书`);
    }
  }

  // ── 空间与体型巡检（防不可达房间、门出口错配、10/20尺未翻倍、大体型塞不下与漏写 size） ──
  const graph = roomGraph(adv);
  for (const site of adv.sites) {
    if (site.status === 'outline') continue;
    if (!isHub(site) && site.rooms.length > 1) {
      const siteGraph: RoomGraph = { rooms: site.rooms };
      const reachable = new Set<string>([site.entry]);
      const queue = [site.entry];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const e of exitsOf(siteGraph, cur)) {
          if (!reachable.has(e.to)) {
            reachable.add(e.to);
            queue.push(e.to);
          }
        }
      }
      for (const room of site.rooms) {
        if (!reachable.has(room.id)) {
          warnings.push(`场景 ${site.id} 的房间 ${room.id} 从入口 ${site.entry} 不可达（缺少出口连通）`);
        }
      }
    }

    for (const room of site.rooms) {
      const roomExits = exitsOf(graph, room.id);
      const exitTargets = new Set(roomExits.map((e) => e.to));
      const roomNpcs = adv.npcs.filter((n) => n.home.room === room.id);
      const roomMonsters: Array<{ owner: string; monster: DungeonMonster; combat: boolean }> = [
        ...(room.encounter ?? []).map((monster) => ({ owner: `房间 ${room.id}`, monster, combat: true })),
        ...(room.triggers ?? []).flatMap((t) => (t.spawn ?? []).map((monster) => ({ owner: `触发器 ${t.id}`, monster, combat: true }))),
        ...roomNpcs.flatMap((n) => {
          const list: Array<{ owner: string; monster: DungeonMonster; combat: boolean }> = [];
          if (n.stat !== undefined && 'hp' in n.stat) {
            list.push({ owner: `NPC ${n.id}`, monster: n.stat, combat: n.attitude === 'hostile' });
          }
          for (const esc of n.escort ?? []) {
            list.push({ owner: `NPC ${n.id} 的 escort`, monster: esc, combat: n.attitude === 'hostile' });
          }
          return list;
        }),
      ];

      for (const { owner, monster } of roomMonsters) {
        if (monster.size === undefined) {
          const expected = expectedLargePlusSrdSize(monster.srd);
          if (expected !== undefined) {
            warnings.push(`${owner} 怪物「${monster.name}」（srd: ${monster.srd}）按 5e 规则为${SIZE_NAMES[expected]}（${expected}），建议显式补充 size 与 reach`);
          }
        }
      }

      const bm = room.battlemap;
      if (bm === undefined) continue;

      for (const area of bm.areas) {
        if (area.kind === 'door' && area.to !== undefined && !exitTargets.has(area.to)) {
          warnings.push(`房间 ${room.id} 的 battlemap 门「${area.name ?? '门'}」指向 ${area.to}，但该房间 exits 中未与之连通`);
        }
      }

      const hasNonWall = bm.areas.some((a) => a.kind !== 'wall');
      const hasVisibleExit = roomExits.some((e) => e.hidden !== true);
      if (!isHub(site) && hasNonWall && hasVisibleExit && !bm.areas.some((a) => a.kind === 'outside')) {
        warnings.push(`房间 ${room.id} 的 battlemap 缺少 outside（门外走廊/前厅）格，角色将无法退到门外或从走廊接敌/增援`);
      }

      let walkable = 0;
      for (let y = 0; y < bm.height; y++) {
        for (let x = 0; x < bm.width; x++) {
          if (!blocksMove(bm, { x, y })) walkable++;
        }
      }
      const grid = gridOf(bm);
      let maxSpan = 1;
      const checkedLarge = new Set<string>();
      for (const { monster } of roomMonsters) {
        const sz = monster.size ?? 'medium';
        const span = monster.footprint ?? defaultSpanForSize(sz);
        if (span > maxSpan) maxSpan = span;
        if (span >= 2 && !checkedLarge.has(`${monster.name}|${span}`)) {
          checkedLarge.add(`${monster.name}|${span}`);
          let fits = false;
          outer: for (let y = 0; y < bm.height; y++) {
            for (let x = 0; x < bm.width; x++) {
              if (!footprintBlocksMove(bm, { x, y }, span)) {
                fits = true;
                break outer;
              }
            }
          }
          if (!fits) {
            warnings.push(`房间 ${room.id} 的 battlemap 容不下${sizeLabel(sz, span, grid)}怪物「${monster.name}」（疑似原书 10/20 尺比例尺未翻倍或墙体过窄）`);
          }
        }
      }
      const hasCombat = roomMonsters.some((m) => m.combat);
      if (hasCombat && walkable > 0) {
        if (maxSpan >= 2 && walkable < 20) {
          warnings.push(`房间 ${room.id} 含大体型怪物但 battlemap 可通行空间仅 ${walkable} 格，建议核对原书 10/20 尺比例尺是否已翻倍，或把门外走廊包进 outside`);
        } else if (maxSpan === 1 && walkable < 12) {
          warnings.push(`房间 ${room.id} 含战斗遭遇但 battlemap 可通行空间仅 ${walkable} 格，疑似 10 尺图未 ×2 或未把门外走廊包进 outside`);
        }
      }
    }
  }
  return warnings;
}

const GARGANTUAN_SRD = new Set([
  'dragon-turtle', 'kraken', 'purple-worm', 'roc', 'tarrasque',
]);
const HUGE_SRD = new Set([
  'behir', 'cloud-giant', 'elephant', 'fire-giant', 'frost-giant', 'giant-ape',
  'giant-constrictor-snake', 'giant-crocodile', 'giant-elk', 'giant-shark',
  'hill-giant', 'hydra', 'mammoth', 'remorhaz', 'stone-giant', 'storm-giant',
  'treant', 'triceratops', 'tyrannosaurus-rex', 'balor', 'goristro', 'pit-fiend',
]);
const LARGE_SRD = new Set([
  'aboleth', 'air-elemental', 'allosaurus', 'ankylosaurus', 'beholder', 'black-pudding',
  'brown-bear', 'bulette', 'centaur', 'chimera', 'clay-golem', 'cloaker', 'dire-wolf',
  'djinni', 'drider', 'earth-elemental', 'efreeti', 'ettin', 'fire-elemental', 'flesh-golem',
  'gelatinous-cube', 'giant-boar', 'giant-eagle', 'giant-hyena', 'giant-octopus',
  'giant-scorpion', 'giant-spider', 'giant-toad', 'giant-vulture', 'glabrezu', 'gorgon',
  'griffon', 'guardian-naga', 'hezrou', 'hippogriff', 'iron-golem', 'lamia', 'manticore',
  'marilith', 'minotaur', 'nalfeshnee', 'nightmare', 'ochre-jelly', 'ogre', 'oni', 'owlbear',
  'pegasus', 'planetar', 'plesiosaurus', 'polar-bear', 'rhinoceros', 'riding-horse', 'roper',
  'saber-toothed-tiger', 'shambling-mound', 'solar', 'spirit-naga', 'stone-golem', 'troll',
  'umber-hulk', 'unicorn', 'vrock', 'warhorse', 'water-elemental', 'winter-wolf', 'worg', 'wyvern',
]);

/** 判断常见 SRD 怪物是否属于大型及以上（用于提醒补写 size/reach，不误报小型/中型龙裔或幼龙） */
export function expectedLargePlusSrdSize(srd: string | undefined): CreatureSize | undefined {
  if (srd === undefined) return undefined;
  const id = srd.trim().toLowerCase();
  if (id.length === 0) return undefined;
  if (GARGANTUAN_SRD.has(id) || /^ancient-[a-z-]+-dragon$/.test(id)) return 'gargantuan';
  if (HUGE_SRD.has(id) || /^adult-[a-z-]+-dragon$/.test(id)) return 'huge';
  if (LARGE_SRD.has(id) || /^young-[a-z-]+-dragon$/.test(id)) return 'large';
  return undefined;
}

const DM_MAP_NAME_RE = /(?:^|[-_.\s])dm(?:[-_.\s.]|$)|dm[-_]?map/i;

/** 校验模组引用的地图与战斗底图文件（路径越界、未挂载底座、文件缺失、疑似误用含编号/暗门的 DM 版原图） */
export function adventureImageWarnings(adv: Adventure, isDir: boolean): string[] {
  const warnings: string[] = [];
  const check = (owner: string, relImage: string): void => {
    if (!isDir) {
      warnings.push(`单文件模组用不了地图图片（${relImage}），要放进目录`);
      return;
    }
    if (adv.dir === undefined && adv.baseDirs === undefined) return;
    const full = resolveAdventureImagePath(adv, relImage);
    if (full === undefined) {
      const prefixed = parseBaseImagePrefix(relImage);
      if (prefixed !== undefined && adv.baseDirs?.[prefixed.baseId] === undefined) {
        warnings.push(`${owner} 引用了未挂载底座「${prefixed.baseId}」的图片: ${relImage}`);
      } else {
        warnings.push(`${owner} 的图片路径越出模组目录: ${relImage}`);
      }
      return;
    }
    if (!existsSync(full)) {
      warnings.push(`${owner} 的地图图片不存在: ${relImage}`);
      return;
    }
    const base = basename(full);
    if (!/player/i.test(base)) {
      if (DM_MAP_NAME_RE.test(base)) {
        warnings.push(`${owner} 疑似引用了含编号/暗门标记的 DM 版地图（${relImage}），请改用玩家版地图`);
        return;
      }
      const ext = extname(base);
      const stem = base.slice(0, base.length - ext.length);
      const parent = dirname(full);
      for (const sep of ['-', '_']) {
        const sibling = `${stem}${sep}player${ext}`;
        if (existsSync(join(parent, sibling))) {
          warnings.push(`${owner} 引用了 ${relImage}，但同目录存在玩家版 ${sibling}，请确认未误用 DM 版原图`);
          break;
        }
      }
    }
  };

  for (const site of adv.sites) {
    for (const map of site.maps ?? []) {
      check(`场景 ${site.id}`, map.image);
    }
    for (const room of site.rooms) {
      if (room.battlemap?.art !== undefined) {
        check(`房间 ${room.id} 的 battlemap.art`, room.battlemap.art.image);
      }
    }
  }
  warnings.push(...inspectHandoutImages(adv, isDir).warnings);
  return warnings;
}

/** 旧的单地城 → 只有一个场景、一个章节的模组 */
export function adventureFromDungeon(d: Dungeon): Adventure {
  return {
    id: d.id,
    name: d.name,
    ...(d.credits !== undefined ? { credits: d.credits } : {}),
    truth: d.intro.split('\n').map((l) => l.trim()).filter(Boolean),
    hook: d.hook,
    start: d.start,
    chapters: [{ id: 'main', name: d.name, mode: 'dungeon', goal: '', dmGuide: '' }],
    sites: [{ id: d.id, name: d.name, chapter: 'main', entry: d.start, rooms: d.rooms }],
    npcs: [],
    leads: [],
    quests: [],
    flags: [],
  };
}

// ── 加载 ──

export interface LoadAdventureOptions {
  /** 可选覆盖用于解析相对底座路径的父目录（默认 dirname(path)） */
  adventuresRoot?: string;
}

/**
 * 从模组目录（支持单目录 `adventure.json` + `sites/*.json` 与改编战役 `adaptation.json`）或单 `.json` 文件加载并校验模组。
 */
export function loadAdventureFromDir(path: string, options: LoadAdventureOptions = {}): Adventure {
  const isDir = statSync(path).isDirectory();
  if (!isDir) {
    const data = JSON.parse(readFileSync(path, 'utf8')) as Partial<Adventure>;
    validateHandoutRoots(data);
    return validateAdventure(data);
  }

  const manifestFile = join(path, 'adaptation.json');
  if (existsSync(manifestFile)) {
    const bundle = buildAdaptationAdventure(path, options);
    const adventure = validateAdventure(bundle.rawAdventure);
    adventure.dir = path;
    adventure.adaptation = bundle.adaptation;
    adventure.baseDirs = bundle.baseDirs;
    adventure.sourceDirs = bundle.sourceDirs;
    return adventure;
  }

  const main = join(path, 'adventure.json');
  if (!existsSync(main)) {
    throw new Error(`模组目录 ${path} 缺少 adventure.json 或 adaptation.json`);
  }
  const data = JSON.parse(readFileSync(main, 'utf8')) as Partial<Adventure>;
  validateHandoutRoots(data);
  const siteDir = join(path, 'sites');
  const siteFiles = existsSync(siteDir)
    ? readdirSync(siteDir).filter((f) => extname(f).toLowerCase() === '.json').sort().map((f) => join(siteDir, f))
    : [];
  const sites = mergeLocalSites(
    Array.isArray(data.sites) ? data.sites : [],
    siteFiles.map((f) => JSON.parse(readFileSync(f, 'utf8')) as Site),
    false,
  );
  const adventure = validateAdventure({ ...data, sites });
  adventure.dir = path;
  return adventure;
}

const builtinAdventures = new WeakMap<Dungeon, Adventure>();

function wrapBuiltin(d: Dungeon): Adventure {
  let adv = builtinAdventures.get(d);
  if (adv === undefined) {
    adv = adventureFromDungeon(d);
    builtinAdventures.set(d, adv);
  }
  return adv;
}

/** 内置地城 + dungeons/ 里的单地城 + adventures/ 里的模组（同 id 时后者覆盖前者） */
export class AdventureLibrary {
  private readonly dungeons: DungeonLibrary;
  private readonly adventuresDir: string | undefined;
  private readonly logger: Logger | undefined;
  /** 按文件集合 + 修改时间签名缓存，同时监听战役目录与挂载底座目录，改文件无需重启 Bot */
  private readonly cache = new Map<string, { sig: string; adventure: Adventure }>();

  public constructor(dirs: { dungeons?: string; adventures?: string } = {}, logger?: Logger) {
    this.dungeons = new DungeonLibrary(dirs.dungeons, logger);
    this.adventuresDir = dirs.adventures;
    this.logger = logger;
  }

  public list(): Adventure[] {
    const byId = new Map<string, Adventure>();
    for (const d of BUILTIN_DUNGEONS) byId.set(d.id, wrapBuiltin(d));
    for (const d of this.dungeons.list()) {
      if (!BUILTIN_DUNGEONS.includes(d)) byId.set(d.id, adventureFromDungeon(d));
    }
    for (const a of this.loadAdventures()) byId.set(a.id, a);
    return [...byId.values()];
  }

  public get(id: string): Adventure | undefined {
    return this.list().find((a) => a.id === id);
  }

  private loadAdventures(): Adventure[] {
    const dir = this.adventuresDir;
    if (dir === undefined || !existsSync(dir)) return [];
    const result: Adventure[] = [];
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      try {
        const loaded = this.loadOne(path, name);
        if (loaded !== undefined) result.push(loaded);
      } catch (err) {
        this.logger?.warn(`im-qqbot: 模组 ${name} 加载失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return result;
  }

  private loadOne(path: string, name: string): Adventure | undefined {
    const isDir = statSync(path).isDirectory();
    if (!isDir && extname(name).toLowerCase() !== '.json') return undefined;
    if (isDir && !existsSync(join(path, 'adventure.json')) && !existsSync(join(path, 'adaptation.json'))) {
      return undefined;
    }

    const watched = isDir
      ? collectAdaptationWatchedFiles(path, this.adventuresDir)
      : [path];
    const sig = watched.map((f) => `${f}:${statSync(f).mtimeMs}`).join('|');
    const cached = this.cache.get(path);
    if (cached !== undefined && cached.sig === sig) return cached.adventure;

    const adventure = loadAdventureFromDir(path, {
      ...(this.adventuresDir !== undefined ? { adventuresRoot: this.adventuresDir } : {}),
    });
    for (const w of adventureWarnings(adventure)) this.logger?.warn(`im-qqbot: 模组 ${adventure.id}: ${w}`);
    for (const w of adventureImageWarnings(adventure, isDir)) this.logger?.warn(`im-qqbot: 模组 ${adventure.id}: ${w}`);
    this.cache.set(path, { sig, adventure });
    return adventure;
  }
}
