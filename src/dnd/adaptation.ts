/**
 * 模组改编层（Read-Only Base Mounting + In-Memory Merge + Anti-Contamination）：
 *
 * 1. 多只读底座挂载（兼容「已拆 adventure.json 底座」与「纯原书资料底座」），绝不写回原书目录；
 * 2. 跨本实体去重（primaryBook 主条目优先 → 其余底座仅补 aliases/knows/缺失可选字段 → override 最高优先）
 *    与未声明重名/同 ID 冲突硬拦截；
 * 3. 记录被 exclude 裁剪的原书 NPC/场景/章节/势力元数据，供 dnd_lookup 与 source 检索明确提示「本战役已裁剪/移除」；
 * 4. 跨本地图安全路径解析 resolveAdventureImagePath（支持 baseId:img/...，严禁 .. 与符号链接越界）；
 * 5. 防串味置顶卡片（entityCanonNotesForText，大小写不敏感匹配 id/name/中英文 aliases，默认硬限 600 字）；
 * 6. 原子写入 <campaignDir>/prep-queue.json 备团队列镜像。
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { writeJsonAtomic } from '../shared/atomic-fs.ts';
import type {
  Adventure,
  AdventureClockDef,
  AdventureFactionDef,
  Chapter,
  Condition,
  FlagDef,
  KnowledgeBlock,
  Lead,
  Milestone,
  Npc,
  Quest,
  Route,
  Site,
  SiteMap,
  SourceDirEntry,
} from './adventure.ts';
import type { DungeonRoom } from './dungeon.ts';

// ── 类型定义 ──

export interface AdaptationBaseMount {
  /** 底座 ID（例如 "lmop"、"doip"），同时用作跨本地图前缀 `<baseId>:img/...` 与 `sources[].book` */
  id: string;
  /** 底座目录路径：省略时默认同级 `<adventuresRoot>/<id>`；相对路径相对战役目录解析 */
  dir?: string;
  /** 展示给 DM 的底座标题 */
  label?: string;
  /** 可选加载/检索优先级（数字越小越优先，默认按声明顺序） */
  priority?: number;
}

export type AdaptationEntityKind = 'npc' | 'site' | 'faction' | 'lore';

export interface AdaptationEntitySource {
  /** 底座 ID（对应 bases[].id） */
  book: string;
  /** 该实体在该底座中的原 ID 或名称 */
  ref: string;
}

export interface AdaptationEntity {
  /** 归并后的全战役唯一规范 ID */
  canonicalId: string;
  kind: AdaptationEntityKind;
  /** 归并后的规范展示名 */
  name: string;
  /** 额外中英文别名/绰号/旧译名 */
  aliases?: string[];
  /** 主条目底座 ID（缺省取 sources[0].book）；其余底座仅补充 aliases/knows/缺失可选字段，绝不覆盖主底座已有非空字段 */
  primaryBook?: string;
  /** 来源底座引用列表 */
  sources: AdaptationEntitySource[];
  /** 改编后的权威设定说明（查 source 涉及该实体时置顶【改编覆写优先】防串味） */
  canonNote?: string;
  /** 最高优先级字段覆写 */
  override?: Record<string, unknown>;
}

export type ExcludeFilterItem =
  | string
  | {
    id: string;
    name?: string;
    aliases?: string[];
    reason?: string;
  };

export interface AdaptationFilter {
  chapters?: string[];
  sites?: string[];
  npcs?: string[];
  quests?: string[];
  leads?: string[];
  factions?: string[];
  clocks?: string[];
}

export interface AdaptationExcludeFilter {
  chapters?: ExcludeFilterItem[];
  sites?: ExcludeFilterItem[];
  npcs?: ExcludeFilterItem[];
  quests?: ExcludeFilterItem[];
  leads?: ExcludeFilterItem[];
  factions?: ExcludeFilterItem[];
  clocks?: ExcludeFilterItem[];
}

export interface AdaptationOverrides {
  name?: string;
  credits?: string;
  levels?: { start: number; end: number };
  partySize?: number;
  start?: string;
  hook?: string;
  opening?: string[];
  /** 整体替换底座 truth */
  truth?: string[];
  /** 在底座 truth 后追加改编真相 */
  appendTruth?: string[];
  chapters?: Record<string, Partial<Chapter>>;
  sites?: Record<string, Partial<Site>>;
  rooms?: Record<string, Partial<DungeonRoom>>;
  npcs?: Record<string, Partial<Npc>>;
  quests?: Record<string, Partial<Quest>>;
  factions?: Record<string, Partial<AdventureFactionDef>>;
  clocks?: Record<string, Partial<AdventureClockDef>>;
}

export interface AdaptationManifest {
  id?: string;
  name?: string;
  /** 改编主题与核心路线一句话总纲 */
  summary?: string;
  /** 改编设计要点（仅 DM 可见） */
  notes?: string[];
  /** 挂载的一本或多本只读底座 */
  bases: AdaptationBaseMount[];
  /** 可选白名单 */
  include?: AdaptationFilter;
  /** 可选黑名单（支持字符串 ID、`book:id` 或带 reason 的对象） */
  exclude?: AdaptationExcludeFilter;
  /** 可选裁剪原因映射（键可为 id 或 `book:id`） */
  excludeReasons?: Record<string, string>;
  /** 跨本实体去重与覆写表 */
  entities?: AdaptationEntity[];
  /** 动机/真相/章节/场景/房间/NPC/任务/势力/时钟覆写 */
  overrides?: AdaptationOverrides;
  /** 改编层直接追加/覆写的结构化内容 */
  flags?: FlagDef[];
  clocks?: AdventureClockDef[];
  factions?: AdventureFactionDef[];
  routes?: Route[];
  milestones?: Milestone[];
  leads?: Lead[];
  quests?: Quest[];
  chapters?: Chapter[];
  sites?: Site[];
  npcs?: Npc[];
}

export interface ResolvedBaseInfo {
  id: string;
  label: string;
  dir: string;
  priority: number;
  /** 是否包含已拆 adventure.json（false 表示纯原书资料底座） */
  hasAdventureJson: boolean;
}

export type ExcludedEntityKind = 'npc' | 'site' | 'chapter' | 'faction' | 'quest';

export interface ExcludedEntityMeta {
  id: string;
  kind: ExcludedEntityKind;
  name: string;
  aliases?: string[];
  book?: string;
  reason?: string;
}

export interface ResolvedAdaptation {
  manifest: AdaptationManifest;
  bases: ResolvedBaseInfo[];
  entities: AdaptationEntity[];
  /** 被 exclude 裁剪的原书实体元数据，供 dnd_lookup 与 source 检索明示「本战役已裁剪/移除」 */
  excluded: ExcludedEntityMeta[];
  summary?: string;
  notes?: string[];
}

export type PrepQueueStatus = 'pending' | 'done';

export interface PrepQueueEntry {
  campaignKey: string;
  adventureId: string;
  unpackTargets: string[];
  adaptationNotes?: string;
  partySnapshot?: {
    averageLevel: number;
    partySize: number;
    chapter?: string;
    currentRoom?: string;
  };
  status?: PrepQueueStatus;
  updatedAt: number;
}

export interface PrepQueueFile {
  version: 1;
  updatedAt: number;
  entries: PrepQueueEntry[];
}

// ── 工具函数 ──

const BASE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const BASE_PREFIX_RE = /^([a-zA-Z0-9][a-zA-Z0-9_-]*):(.+)$/;
const ENTITY_KINDS: readonly AdaptationEntityKind[] = ['npc', 'site', 'faction', 'lore'];
export const DEFAULT_CANON_CARD_CHARS = 600;

function normalizeKey(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function dedupeStrings(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const k = trimmed.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(trimmed);
  }
  return out;
}

function isDriveLetterPrefix(prefix: string, rest: string): boolean {
  return prefix.length === 1 && (rest.startsWith('/') || rest.startsWith('\\'));
}

function hasParentTraversal(subPath: string): boolean {
  return subPath.split(/[\\/]+/).some((seg) => seg === '..');
}

function checkInsideRoot(rootDir: string, fullPath: string): boolean {
  const rel = relative(rootDir, fullPath);
  if (rel.startsWith('..') || isAbsolute(rel)) return false;
  if (existsSync(fullPath) && existsSync(rootDir)) {
    try {
      const rootReal = realpathSync.native(rootDir);
      const fullReal = realpathSync.native(fullPath);
      const realRel = relative(rootReal, fullReal);
      if (realRel.startsWith('..') || isAbsolute(realRel)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * 统一且安全地解析模组/改编战役的图片路径（site.maps / battlemap.art）。
 * - 支持 `<baseId>:img/...` 跨本引用只读底座玩家图；
 * - 严格禁止 `..`、绝对路径、未挂载底座前缀与符号链接逃逸。
 */
export function resolveAdventureImagePath(
  adv: Pick<Adventure, 'dir' | 'baseDirs'>,
  relImage: string,
): string | undefined {
  if (typeof relImage !== 'string') return undefined;
  const raw = relImage.trim();
  if (raw.length === 0 || raw.includes('\0')) return undefined;

  const prefixMatch = BASE_PREFIX_RE.exec(raw);
  if (prefixMatch !== null && !isDriveLetterPrefix(prefixMatch[1]!, prefixMatch[2]!)) {
    const baseId = prefixMatch[1]!;
    const subPath = prefixMatch[2]!;
    const baseRoot = adv.baseDirs?.[baseId];
    if (baseRoot === undefined) return undefined;
    if (subPath.length === 0 || isAbsolute(subPath) || subPath.startsWith('/') || subPath.startsWith('\\') || hasParentTraversal(subPath)) {
      return undefined;
    }
    const full = resolve(baseRoot, subPath);
    return checkInsideRoot(baseRoot, full) ? full : undefined;
  }

  if (adv.dir === undefined) return undefined;
  if (isAbsolute(raw) || raw.startsWith('/') || raw.startsWith('\\') || hasParentTraversal(raw)) {
    return undefined;
  }
  const full = resolve(adv.dir, raw);
  return checkInsideRoot(adv.dir, full) ? full : undefined;
}

/** 识别未挂载底座前缀（供 adventureImageWarnings 输出更明确的诊断信息） */
export function parseBaseImagePrefix(relImage: string): { baseId: string; subPath: string } | undefined {
  const raw = relImage.trim();
  const m = BASE_PREFIX_RE.exec(raw);
  if (m === null || isDriveLetterPrefix(m[1]!, m[2]!)) return undefined;
  return { baseId: m[1]!, subPath: m[2]! };
}

/**
 * 为 `status: 'outline'` 的大纲占位场景自动补齐稳定入口房 `<siteId>-entry`（或沿用显式 `entry`）。
 * 日后精拆落盘同 `entry` 的 `sites/<siteId>.json` 可热替换且零破坏旧团档。
 */
export function ensureOutlineSite(site: Site): Site {
  if (site.status !== 'outline') return site;
  const entryId = isNonEmptyString(site.entry) ? site.entry.trim() : `${site.id}-entry`;
  site.entry = entryId;
  if (!Array.isArray(site.rooms) || site.rooms.length === 0) {
    const refParts = [
      site.sourceRef?.book ? `原书：${site.sourceRef.book}` : '',
      site.sourceRef?.chapter ? `章节：${site.sourceRef.chapter}` : '',
      site.sourceRef?.notes ? `备注：${site.sourceRef.notes}` : '',
    ].filter(Boolean);
    const lvl = site.recommendedLevels !== undefined
      ? `推荐等级 ${site.recommendedLevels.min}-${site.recommendedLevels.max}`
      : '';
    const dmNotes = [
      '【大纲占位场景 · 尚未精拆】',
      site.summary?.trim() ?? '',
      lvl,
      refParts.join('｜'),
      '进入时可先用 dnd_lookup(kind="source") 叙事过渡，停团后按需精拆并落盘同 entry 房间。',
    ].filter(Boolean).join('；');
    site.rooms = [
      {
        id: entryId,
        name: `${site.name}（入口）`,
        x: 0,
        y: 0,
        w: 4,
        h: 3,
        playerView: site.arrival?.trim() || site.summary?.trim() || `你们抵达了${site.name}外围。`,
        dmNotes,
        exits: [],
      },
    ];
  }
  return site;
}

// ── 实体别名与防串味卡片 ──

/**
 * 按旧 ID、`book:ref`、canonicalId、展示名或中英文别名（大小写不敏感）解析跨本归并实体。
 */
export function resolveEntityAlias(
  adv: Pick<Adventure, 'adaptation'>,
  query: string,
  kind?: AdaptationEntityKind,
): AdaptationEntity | undefined {
  const q = normalizeKey(query);
  if (q.length === 0) return undefined;
  const entities = adv.adaptation?.entities;
  if (entities === undefined || entities.length === 0) return undefined;
  const pool = kind === undefined ? entities : entities.filter((e) => e.kind === kind);

  return pool.find((e) => normalizeKey(e.canonicalId) === q)
    ?? pool.find((e) => normalizeKey(e.name) === q)
    ?? pool.find((e) => (e.aliases ?? []).some((a) => normalizeKey(a) === q))
    ?? pool.find((e) => e.sources.some((s) => normalizeKey(s.ref) === q || normalizeKey(`${s.book}:${s.ref}`) === q));
}

/**
 * 查询某个名称/ID/别名是否属于本战役被 `exclude` 裁剪的原书实体。
 */
export function findExcludedEntity(
  adv: Pick<Adventure, 'adaptation'>,
  kind: ExcludedEntityKind | undefined,
  query: string,
): ExcludedEntityMeta | undefined {
  const q = normalizeKey(query);
  if (q.length === 0) return undefined;
  const excluded = adv.adaptation?.excluded;
  if (excluded === undefined || excluded.length === 0) return undefined;
  const pool = kind === undefined ? excluded : excluded.filter((e) => e.kind === kind);

  return pool.find((e) => normalizeKey(e.id) === q || (e.book !== undefined && normalizeKey(`${e.book}:${e.id}`) === q))
    ?? pool.find((e) => normalizeKey(e.name) === q)
    ?? pool.find((e) => (e.aliases ?? []).some((a) => normalizeKey(a) === q));
}

function summarizeOverride(override: Record<string, unknown> | undefined): string {
  if (override === undefined) return '';
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(override)) {
    if (typeof v === 'string' && v.trim().length > 0) pairs.push(`${k}=${v.trim()}`);
    else if (typeof v === 'number' || typeof v === 'boolean') pairs.push(`${k}=${String(v)}`);
    else if (v !== undefined) pairs.push(k);
  }
  return pairs.length > 0 ? `覆写：${pairs.join('；')}` : '';
}

function collectEntityMatchTokens(entity: AdaptationEntity): string[] {
  const raw = [
    entity.canonicalId,
    entity.name,
    ...(entity.aliases ?? []),
    ...entity.sources.map((s) => s.ref),
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (trimmed.length < 2) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(lower);
  }
  return out;
}

function clampSingleLine(line: string, maxLen: number): string {
  if (line.length <= maxLen) return line;
  if (maxLen <= 1) return line.slice(0, Math.max(0, maxLen));
  return `${line.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * 扫描给定查询/文本命中的所有带 `canonNote` 或 `override` 的改编实体（大小写不敏感匹配
 * `canonicalId`、`name`、全部中英文 `aliases` 及 `sources[].ref`），返回防串味提示行；
 * 严格受总字符预算 `maxChars`（默认 600 字）约束，超出时按匹配优先级截断并标注「…另命中 N 项已略」。
 */
export function entityCanonNotesForText(
  adv: Pick<Adventure, 'adaptation'>,
  text: string,
  maxChars = DEFAULT_CANON_CARD_CHARS,
): string[] {
  const entities = adv.adaptation?.entities;
  if (entities === undefined || entities.length === 0) return [];
  const haystack = text.toLowerCase();
  if (haystack.trim().length === 0) return [];

  const budget = Math.max(40, Math.trunc(maxChars));
  const matched: Array<{ entity: AdaptationEntity; score: number; order: number; line: string }> = [];

  entities.forEach((entity, order) => {
    const hasCanon = isNonEmptyString(entity.canonNote);
    const overrideNote = summarizeOverride(entity.override);
    if (!hasCanon && overrideNote.length === 0) return;

    const tokens = collectEntityMatchTokens(entity);
    let bestScore = 0;
    for (const token of tokens) {
      if (!haystack.includes(token)) continue;
      const isNameOrId = token === entity.canonicalId.toLowerCase() || token === entity.name.toLowerCase();
      const s = (hasCanon ? 100 : 50) + (isNameOrId ? 20 : 10) + Math.min(token.length, 20);
      if (s > bestScore) bestScore = s;
    }
    if (bestScore === 0) return;

    const noteText = hasCanon ? entity.canonNote!.trim() : overrideNote;
    const line = `- ${entity.name}（${entity.canonicalId}）：${noteText}`;
    matched.push({ entity, score: bestScore, order, line });
  });

  if (matched.length === 0) return [];
  matched.sort((a, b) => b.score - a.score || a.order - b.order);

  const result: string[] = [];
  let used = 0;
  for (let i = 0; i < matched.length; i++) {
    const item = matched[i]!;
    const remainingAfter = matched.length - i - 1;
    const omitSuffix = remainingAfter > 0 ? `…另命中 ${remainingAfter} 项已略` : '';
    const sepLen = result.length > 0 ? 1 : 0;
    const neededWithRest = used + sepLen + item.line.length + (remainingAfter > 0 ? 1 + omitSuffix.length : 0);

    if (neededWithRest <= budget) {
      result.push(item.line);
      used += sepLen + item.line.length;
      continue;
    }

    if (result.length === 0) {
      // 第一条本身超过预算：截断本条并视余项附带省略提示
      const tailLen = remainingAfter > 0 ? 1 + omitSuffix.length : 0;
      const lineCap = Math.max(12, budget - tailLen);
      result.push(clampSingleLine(item.line, lineCap));
      if (remainingAfter > 0) result.push(omitSuffix);
      break;
    }

    // 放不下当前条，把剩余条数汇总成一行提示
    const omitted = matched.length - i;
    const note = `…另命中 ${omitted} 项已略`;
    if (used + 1 + note.length <= budget) {
      result.push(note);
    } else {
      // 腾出空间给省略提示
      while (result.length > 1 && result.join('\n').length + 1 + note.length > budget) {
        result.pop();
      }
      const finalOmitted = matched.length - result.length;
      const finalNote = `…另命中 ${finalOmitted} 项已略`;
      if (result.join('\n').length + 1 + finalNote.length <= budget) {
        result.push(finalNote);
      } else if (result.length === 1) {
        const cap = Math.max(12, budget - 1 - finalNote.length);
        result[0] = clampSingleLine(result[0]!, cap);
        result.push(finalNote);
      }
    }
    break;
  }

  return result;
}

/**
 * 扫描给定查询/文本命中的所有已被 `exclude` 裁剪的原书实体，返回简短防串味提醒行（受 `maxChars` 约束）。
 */
export function excludedNoticesForText(
  adv: Pick<Adventure, 'adaptation'>,
  text: string,
  maxChars = 240,
): string[] {
  const excluded = adv.adaptation?.excluded;
  if (excluded === undefined || excluded.length === 0) return [];
  const haystack = text.toLowerCase();
  if (haystack.trim().length === 0) return [];

  const kindLabel: Record<ExcludedEntityKind, string> = {
    npc: 'NPC',
    site: '场景',
    chapter: '章节',
    faction: '势力',
    quest: '任务',
  };

  const hits: string[] = [];
  for (const item of excluded) {
    const tokens = dedupeStrings([item.id, item.name, ...(item.aliases ?? [])])
      .map((t) => t.toLowerCase())
      .filter((t) => t.length >= 2);
    if (!tokens.some((t) => haystack.includes(t))) continue;
    const reason = isNonEmptyString(item.reason) ? `（原因：${item.reason.trim()}）` : '';
    hits.push(`- ${kindLabel[item.kind]}「${item.name}」（${item.id}）本战役已裁剪/移除${reason}`);
  }
  if (hits.length === 0) return [];

  const budget = Math.max(40, Math.trunc(maxChars));
  const out: string[] = [];
  let used = 0;
  for (let i = 0; i < hits.length; i++) {
    const line = hits[i]!;
    const sepLen = out.length > 0 ? 1 : 0;
    const remain = hits.length - i - 1;
    const omit = remain > 0 ? `…另裁剪 ${remain} 项已略` : '';
    if (used + sepLen + line.length + (remain > 0 ? 1 + omit.length : 0) <= budget) {
      out.push(line);
      used += sepLen + line.length;
    } else if (out.length === 0) {
      out.push(clampSingleLine(line, budget - (remain > 0 ? 1 + omit.length : 0)));
      if (remain > 0) out.push(omit);
      break;
    } else {
      const note = `…另裁剪 ${hits.length - i} 项已略`;
      if (used + 1 + note.length <= budget) out.push(note);
      break;
    }
  }
  return out;
}

/**
 * 供 DM 私有 `dnd_prepare` 与摘要使用的改编清单概览（不泄露给玩家）。
 */
export function adaptationSummaryLines(adv: Pick<Adventure, 'adaptation' | 'sites'>): string[] {
  const adaptation = adv.adaptation;
  if (adaptation === undefined) return [];
  const lines: string[] = [];
  const baseLabels = adaptation.bases.map((b) => `${b.label}(${b.id}${b.hasAdventureJson ? '' : '·纯原书'})`).join(' + ');
  lines.push(`【改编战役底座】${baseLabels || '（无底座）'}`);
  if (isNonEmptyString(adaptation.summary)) {
    lines.push(`改编总纲：${adaptation.summary.trim()}`);
  }
  if (adaptation.notes !== undefined && adaptation.notes.length > 0) {
    lines.push(`改编要点：${adaptation.notes.map((n) => n.trim()).filter(Boolean).join('；')}`);
  }
  const canonEntities = adaptation.entities.filter((e) => isNonEmptyString(e.canonNote) || e.override !== undefined);
  if (canonEntities.length > 0) {
    const preview = canonEntities.slice(0, 6).map((e) => `${e.name}(${e.canonicalId})`).join('、');
    lines.push(`已归并/覆写实体（${canonEntities.length} 个）：${preview}${canonEntities.length > 6 ? '…' : ''}`);
  }
  if (adaptation.excluded.length > 0) {
    const preview = adaptation.excluded.slice(0, 6).map((e) => `${e.name}(${e.id})`).join('、');
    lines.push(`已裁剪实体（${adaptation.excluded.length} 个）：${preview}${adaptation.excluded.length > 6 ? '…' : ''}`);
  }
  const outlines = (adv.sites ?? []).filter((s) => s.status === 'outline');
  if (outlines.length > 0) {
    lines.push(`待按需精拆的大纲场景（${outlines.length} 个）：${outlines.map((s) => `${s.name}(${s.id})`).join('、')}`);
  }
  return lines;
}

// ── prep-queue.json 原子读写 ──

export function readPrepQueueFile(adventureDir: string): PrepQueueFile | undefined {
  const filePath = join(adventureDir, 'prep-queue.json');
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PrepQueueFile>;
    if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
      return {
        version: 1,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
        entries: parsed.entries,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * 将单团待精拆副本与改编备注原子镜像到 `<adventureDir>/prep-queue.json`（按 campaignKey upsert）。
 */
export function upsertPrepQueueEntry(
  adventureDir: string,
  entry: Omit<PrepQueueEntry, 'updatedAt'> & { updatedAt?: number },
): PrepQueueFile {
  const now = entry.updatedAt ?? Date.now();
  const normalized: PrepQueueEntry = {
    campaignKey: entry.campaignKey.trim(),
    adventureId: entry.adventureId.trim(),
    unpackTargets: dedupeStrings(entry.unpackTargets),
    ...(isNonEmptyString(entry.adaptationNotes) ? { adaptationNotes: entry.adaptationNotes.trim() } : {}),
    ...(entry.partySnapshot !== undefined ? { partySnapshot: entry.partySnapshot } : {}),
    status: entry.status ?? 'pending',
    updatedAt: now,
  };
  if (normalized.campaignKey.length === 0) throw new Error('prep-queue: campaignKey 不能为空');
  if (normalized.adventureId.length === 0) throw new Error('prep-queue: adventureId 不能为空');

  const existing = readPrepQueueFile(adventureDir) ?? { version: 1 as const, updatedAt: now, entries: [] };
  const idx = existing.entries.findIndex((e) => e.campaignKey === normalized.campaignKey);
  const nextEntries = [...existing.entries];
  if (idx >= 0) nextEntries[idx] = normalized;
  else nextEntries.push(normalized);

  const file: PrepQueueFile = {
    version: 1,
    updatedAt: now,
    entries: nextEntries,
  };
  writeJsonAtomic(join(adventureDir, 'prep-queue.json'), file, { indent: 2, trailingNewline: true });
  return file;
}

// ── 多只读底座内存合并引擎 ──

interface NormalizedExcludeSpec {
  id: string;
  book?: string;
  name?: string;
  aliases?: string[];
  reason?: string;
}

interface RawDirAdventure {
  data: Partial<Adventure>;
  sites: Site[];
  hasAdventureJson: boolean;
}

function readSiteFiles(dir: string): Site[] {
  const siteDir = join(dir, 'sites');
  if (!existsSync(siteDir)) return [];
  return readdirSync(siteDir)
    .filter((f) => extname(f).toLowerCase() === '.json')
    .sort()
    .map((f) => JSON.parse(readFileSync(join(siteDir, f), 'utf8')) as Site);
}

function readRawDirAdventure(dir: string): RawDirAdventure {
  const mainFile = join(dir, 'adventure.json');
  const hasAdventureJson = existsSync(mainFile);
  const data: Partial<Adventure> = hasAdventureJson
    ? (JSON.parse(readFileSync(mainFile, 'utf8')) as Partial<Adventure>)
    : {};
  const inlineSites = Array.isArray(data.sites) ? structuredClone(data.sites) : [];
  const fileSites = readSiteFiles(dir);
  const sites = mergeLocalSites(inlineSites, fileSites, false);
  return { data, sites, hasAdventureJson };
}

/**
 * 合并 `adventure.json` 内联 sites 与 `sites/*.json`：
 * - allowReplaceAll=true（改编战役本地目录）：本地 `sites/*.json` 可覆盖任意同 ID 场景；
 * - allowReplaceAll=false（常规单目录模组）：仅允许 `sites/<siteId>.json` 热替换同 ID 的 `status: 'outline'` 占位场景，
 *   非 outline 重复 ID 仍保留给 `validateAdventure` 报错拦截。
 */
export function mergeLocalSites(baseSites: Site[], fileSites: Site[], allowReplaceAll: boolean): Site[] {
  const out = baseSites.map((s) => structuredClone(s));
  for (const incoming of fileSites) {
    const idx = out.findIndex((s) => s.id === incoming.id);
    if (idx >= 0 && (allowReplaceAll || out[idx]!.status === 'outline')) {
      out[idx] = structuredClone(incoming);
    } else {
      out.push(structuredClone(incoming));
    }
  }
  return out;
}

function parseExcludeItems(
  items: readonly ExcludeFilterItem[] | undefined,
  reasons?: Record<string, string>,
): NormalizedExcludeSpec[] {
  if (!Array.isArray(items)) return [];
  const out: NormalizedExcludeSpec[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const colon = trimmed.indexOf(':');
      const book = colon > 0 ? trimmed.slice(0, colon) : undefined;
      const id = colon > 0 ? trimmed.slice(colon + 1) : trimmed;
      const reason = reasons?.[trimmed] ?? reasons?.[id];
      out.push({ id, ...(book !== undefined ? { book } : {}), ...(reason !== undefined ? { reason } : {}) });
    } else if (item !== null && typeof item === 'object' && isNonEmptyString(item.id)) {
      const trimmed = item.id.trim();
      const colon = trimmed.indexOf(':');
      const book = colon > 0 ? trimmed.slice(0, colon) : undefined;
      const id = colon > 0 ? trimmed.slice(colon + 1) : trimmed;
      const reason = item.reason ?? reasons?.[trimmed] ?? reasons?.[id];
      out.push({
        id,
        ...(book !== undefined ? { book } : {}),
        ...(isNonEmptyString(item.name) ? { name: item.name.trim() } : {}),
        ...(Array.isArray(item.aliases) ? { aliases: dedupeStrings(item.aliases) } : {}),
        ...(reason !== undefined ? { reason } : {}),
      });
    }
  }
  return out;
}

function matchesInclude(list: readonly string[] | undefined, book: string, id: string): boolean {
  if (list === undefined || list.length === 0) return true;
  return list.includes(id) || list.includes(`${book}:${id}`);
}

function findMatchingExclude(specs: readonly NormalizedExcludeSpec[], book: string, id: string): NormalizedExcludeSpec | undefined {
  return specs.find((s) => s.id === id && (s.book === undefined || s.book === book));
}

function qualifyBaseImage(baseId: string, img: string): string {
  const trimmed = img.trim();
  if (trimmed.length === 0) return img;
  if (isAbsolute(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) return img;
  if (parseBaseImagePrefix(trimmed) !== undefined) return img;
  return `${baseId}:${trimmed}`;
}

function qualifySiteImages(baseId: string, site: Site): void {
  if (Array.isArray(site.maps)) {
    for (const m of site.maps) {
      if (typeof m.image === 'string') m.image = qualifyBaseImage(baseId, m.image);
    }
  }
  if (Array.isArray(site.rooms)) {
    for (const room of site.rooms) {
      if (room.battlemap?.art && typeof room.battlemap.art.image === 'string') {
        room.battlemap.art.image = qualifyBaseImage(baseId, room.battlemap.art.image);
      }
    }
  }
}

function remapCondition(
  cond: Condition | undefined,
  maps: { npc: Map<string, string>; site: Map<string, string>; faction: Map<string, string> },
): Condition | undefined {
  if (cond === undefined || typeof cond === 'string') return cond;
  if ('all' in cond) return { all: cond.all.map((c) => remapCondition(c, maps)!) };
  if ('any' in cond) return { any: cond.any.map((c) => remapCondition(c, maps)!) };
  if ('not' in cond) return { not: remapCondition(cond.not, maps)! };
  if ('npc' in cond) return { ...cond, npc: maps.npc.get(cond.npc) ?? cond.npc };
  if ('visited' in cond) return { ...cond, visited: maps.site.get(cond.visited) ?? cond.visited };
  if ('faction' in cond) return { ...cond, faction: maps.faction.get(cond.faction) ?? cond.faction };
  return cond;
}

function fillMissingScalar<T extends object, K extends keyof T>(target: T, source: T, key: K): void {
  const cur = target[key];
  const incoming = source[key];
  if (incoming === undefined) return;
  if (cur === undefined || (typeof cur === 'string' && cur.trim().length === 0)) {
    target[key] = structuredClone(incoming);
  }
}

function mergeKnowledgeBlocks(primary: KnowledgeBlock[] | undefined, secondary: KnowledgeBlock[] | undefined): KnowledgeBlock[] | undefined {
  if (primary === undefined && secondary === undefined) return undefined;
  const out: KnowledgeBlock[] = structuredClone(primary ?? []);
  const seenFactIds = new Set<string>(out.flatMap((b) => b.facts.map((f) => f.id)));
  for (const block of secondary ?? []) {
    const extraFacts = block.facts.filter((f) => !seenFactIds.has(f.id));
    if (extraFacts.length === 0) continue;
    for (const f of extraFacts) seenFactIds.add(f.id);
    const existingBlock = out.find((b) => b.holder === block.holder);
    if (existingBlock !== undefined) {
      existingBlock.facts.push(...structuredClone(extraFacts));
    } else {
      out.push({ holder: block.holder, facts: structuredClone(extraFacts) });
    }
  }
  return out.length > 0 ? out : undefined;
}

function mergeNpcEntries(
  entity: AdaptationEntity,
  entries: Array<{ book: string; item: Npc }>,
): Npc {
  const primaryBook = entity.primaryBook ?? entity.sources[0]?.book;
  const primaryEntry = entries.find((e) => e.book === primaryBook) ?? entries[0]!;
  const others = entries.filter((e) => e !== primaryEntry);

  const merged: Npc = structuredClone(primaryEntry.item);
  merged.id = entity.canonicalId;
  merged.knows ??= [];
  if (isNonEmptyString(entity.name)) merged.name = entity.name.trim();

  const aliasPool: string[] = [
    ...(merged.aliases ?? []),
    primaryEntry.item.name,
    ...(entity.aliases ?? []),
  ];
  const factIds = new Set<string>((merged.knows ?? []).map((f) => f.id));
  const offers = new Set<string>(merged.offers ?? []);

  for (const { item: sec } of others) {
    aliasPool.push(sec.name, ...(sec.aliases ?? []));
    // 绝不覆盖主底座已有非空字段，仅补充缺失可选字段、aliases、knows（按 fact.id 去重）与 offers
    fillMissingScalar(merged, sec, 'role');
    fillMissingScalar(merged, sec, 'look');
    fillMissingScalar(merged, sec, 'voice');
    fillMissingScalar(merged, sec, 'motive');
    fillMissingScalar(merged, sec, 'faction');
    fillMissingScalar(merged, sec, 'attitude');
    fillMissingScalar(merged, sec, 'stat');
    fillMissingScalar(merged, sec, 'spellbook');
    fillMissingScalar(merged, sec, 'escort');
    fillMissingScalar(merged, sec, 'canJoin');
    if (!isNonEmptyString(merged.home?.room) && isNonEmptyString(sec.home?.room)) {
      merged.home = structuredClone(sec.home);
    }
    for (const fact of sec.knows ?? []) {
      if (!factIds.has(fact.id)) {
        factIds.add(fact.id);
        merged.knows.push(structuredClone(fact));
      }
    }
    for (const qId of sec.offers ?? []) offers.add(qId);
  }

  const finalAliases = dedupeStrings(aliasPool).filter((a) => normalizeKey(a) !== normalizeKey(merged.name));
  if (finalAliases.length > 0) merged.aliases = finalAliases;
  if (offers.size > 0) merged.offers = [...offers];

  // entity.override 最高优先级覆写
  if (entity.override !== undefined) {
    const ov = structuredClone(entity.override);
    if (Array.isArray(ov.aliases)) {
      ov.aliases = dedupeStrings([...(merged.aliases ?? []), ...(ov.aliases as string[])])
        .filter((a) => normalizeKey(a) !== normalizeKey(typeof ov.name === 'string' ? ov.name : merged.name));
    }
    Object.assign(merged, ov);
    merged.id = entity.canonicalId;
  }
  return merged;
}

function mergeRoomPreservingPrimary(primary: DungeonRoom, secondary: DungeonRoom): DungeonRoom {
  const out = structuredClone(primary);
  fillMissingScalar(out, secondary, 'playerView');
  fillMissingScalar(out, secondary, 'dmNotes');
  fillMissingScalar(out, secondary, 'battlemap');
  fillMissingScalar(out, secondary, 'encounter');
  fillMissingScalar(out, secondary, 'knownWhen');
  fillMissingScalar(out, secondary, 'shop');
  if (secondary.npcs !== undefined && secondary.npcs.length > 0) {
    out.npcs = dedupeStrings([...(out.npcs ?? []), ...secondary.npcs]);
  }
  if (secondary.triggers !== undefined && secondary.triggers.length > 0) {
    const seen = new Set((out.triggers ?? []).map((t) => t.id));
    out.triggers = [...(out.triggers ?? [])];
    for (const t of secondary.triggers) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        out.triggers.push(structuredClone(t));
      }
    }
  }
  const mergedKnowledge = mergeKnowledgeBlocks(out.knowledge, secondary.knowledge);
  if (mergedKnowledge !== undefined) out.knowledge = mergedKnowledge;
  return out;
}

function mergeSiteEntries(
  entity: AdaptationEntity,
  entries: Array<{ book: string; item: Site }>,
): Site {
  const primaryBook = entity.primaryBook ?? entity.sources[0]?.book;
  const primaryEntry = entries.find((e) => e.book === primaryBook) ?? entries[0]!;
  const others = entries.filter((e) => e !== primaryEntry);

  const merged: Site = structuredClone(primaryEntry.item);
  merged.id = entity.canonicalId;
  if (isNonEmptyString(entity.name)) merged.name = entity.name.trim();

  for (const { item: sec } of others) {
    fillMissingScalar(merged, sec, 'kind');
    fillMissingScalar(merged, sec, 'chapter');
    fillMissingScalar(merged, sec, 'summary');
    fillMissingScalar(merged, sec, 'arrival');
    fillMissingScalar(merged, sec, 'features');
    fillMissingScalar(merged, sec, 'knownWhen');
    fillMissingScalar(merged, sec, 'status');
    fillMissingScalar(merged, sec, 'recommendedLevels');
    fillMissingScalar(merged, sec, 'sourceRef');
    fillMissingScalar(merged, sec, 'entry');

    const mergedKnowledge = mergeKnowledgeBlocks(merged.knowledge, sec.knowledge);
    if (mergedKnowledge !== undefined) merged.knowledge = mergedKnowledge;

    // 房间：主底座房间原样保留，仅按 id 补充主底座缺少的房间（同 id 房间仅补缺失可选字段）
    merged.rooms ??= [];
    for (const room of sec.rooms ?? []) {
      const idx = merged.rooms.findIndex((r) => r.id === room.id);
      if (idx >= 0) {
        merged.rooms[idx] = mergeRoomPreservingPrimary(merged.rooms[idx]!, room);
      } else {
        merged.rooms.push(structuredClone(room));
      }
    }

    if (sec.maps !== undefined && sec.maps.length > 0) {
      const seenImages = new Set((merged.maps ?? []).map((m) => m.image));
      const maps: SiteMap[] = [...(merged.maps ?? [])];
      for (const m of sec.maps) {
        if (!seenImages.has(m.image)) {
          seenImages.add(m.image);
          maps.push(structuredClone(m));
        }
      }
      merged.maps = maps;
    }
  }

  if (entity.override !== undefined) {
    Object.assign(merged, structuredClone(entity.override));
    merged.id = entity.canonicalId;
  }
  return merged;
}

function mergeFactionEntries(
  entity: AdaptationEntity,
  entries: Array<{ book: string; item: AdventureFactionDef }>,
): AdventureFactionDef {
  const primaryBook = entity.primaryBook ?? entity.sources[0]?.book;
  const primaryEntry = entries.find((e) => e.book === primaryBook) ?? entries[0]!;
  const others = entries.filter((e) => e !== primaryEntry);

  const merged: AdventureFactionDef = structuredClone(primaryEntry.item);
  merged.id = entity.canonicalId;
  if (isNonEmptyString(entity.name)) merged.name = entity.name.trim();

  const aliasPool: string[] = [
    ...(merged.aliases ?? []),
    primaryEntry.item.name,
    ...(entity.aliases ?? []),
  ];

  for (const { item: sec } of others) {
    aliasPool.push(sec.name, ...(sec.aliases ?? []));
    fillMissingScalar(merged, sec, 'summary');
    fillMissingScalar(merged, sec, 'goal');
    fillMissingScalar(merged, sec, 'standing');
    fillMissingScalar(merged, sec, 'minStanding');
    fillMissingScalar(merged, sec, 'maxStanding');
    fillMissingScalar(merged, sec, 'tiers');
    fillMissingScalar(merged, sec, 'status');
    fillMissingScalar(merged, sec, 'notes');
  }

  const finalAliases = dedupeStrings(aliasPool).filter((a) => normalizeKey(a) !== normalizeKey(merged.name));
  if (finalAliases.length > 0) merged.aliases = finalAliases;

  if (entity.override !== undefined) {
    Object.assign(merged, structuredClone(entity.override));
    merged.id = entity.canonicalId;
  }
  return merged;
}

function matchEntityForItem(
  entities: readonly AdaptationEntity[],
  kind: 'npc' | 'site' | 'faction',
  book: string,
  item: { id: string; name: string },
): AdaptationEntity | undefined {
  const idLower = normalizeKey(item.id);
  const nameLower = normalizeKey(item.name);
  for (const e of entities) {
    if (e.kind !== kind) continue;
    const hitSource = e.sources.some(
      (s) => s.book === book && (normalizeKey(s.ref) === idLower || normalizeKey(s.ref) === nameLower),
    );
    if (hitSource) return e;
  }
  for (const e of entities) {
    if (e.kind !== kind) continue;
    if (normalizeKey(e.canonicalId) === idLower && (e.sources.length === 0 || e.sources.some((s) => s.book === book))) {
      return e;
    }
  }
  return undefined;
}

function upsertById<T extends { id: string }>(target: T[], incoming: readonly T[]): T[] {
  const out = [...target];
  for (const item of incoming) {
    const idx = out.findIndex((x) => x.id === item.id);
    if (idx >= 0) out[idx] = structuredClone(item);
    else out.push(structuredClone(item));
  }
  return out;
}

/**
 * 校验并解析 `adaptation.json` 挂载的底座目录列表。
 */
export function resolveAdaptationBases(
  campaignDir: string,
  manifest: AdaptationManifest,
  adventuresRoot?: string,
): ResolvedBaseInfo[] {
  if (typeof manifest !== 'object' || manifest === null) {
    throw new Error(`改编清单 adaptation.json 必须是对象（${campaignDir}）`);
  }
  if (!Array.isArray(manifest.bases)) {
    throw new Error(`改编清单 adaptation.json 缺少 bases 数组（${campaignDir}）`);
  }
  const seenIds = new Set<string>();
  const parentDir = adventuresRoot ?? dirname(campaignDir);

  const indexed = manifest.bases.map((base, idx) => {
    if (typeof base !== 'object' || base === null || !isNonEmptyString(base.id) || !BASE_ID_RE.test(base.id.trim())) {
      throw new Error(`改编清单 bases[${idx}] 缺少合法 id（仅允许字母、数字、-、_）`);
    }
    const id = base.id.trim();
    if (seenIds.has(id)) throw new Error(`改编清单 bases 中存在重复底座 id: ${id}`);
    seenIds.add(id);

    const resolvedDir = base.dir !== undefined && base.dir.trim().length > 0
      ? (isAbsolute(base.dir) ? resolve(base.dir) : resolve(campaignDir, base.dir))
      : resolve(parentDir, id);

    if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) {
      throw new Error(`改编清单挂载的底座「${id}」目录不存在: ${resolvedDir}`);
    }
    const hasAdventureJson = existsSync(join(resolvedDir, 'adventure.json'));
    return {
      id,
      label: isNonEmptyString(base.label) ? base.label.trim() : id,
      dir: resolvedDir,
      priority: typeof base.priority === 'number' && Number.isFinite(base.priority) ? base.priority : idx,
      order: idx,
      hasAdventureJson,
    };
  });

  indexed.sort((a, b) => a.priority - b.priority || a.order - b.order);
  return indexed.map(({ order: _order, ...rest }) => rest);
}

function validateEntitiesList(entities: readonly AdaptationEntity[] | undefined, baseIds: Set<string>): AdaptationEntity[] {
  if (entities === undefined) return [];
  if (!Array.isArray(entities)) throw new Error('改编清单 entities 必须是数组');
  const seen = new Set<string>();
  const out: AdaptationEntity[] = [];
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    if (typeof e !== 'object' || e === null) throw new Error(`改编清单 entities[${i}] 必须是对象`);
    if (!isNonEmptyString(e.canonicalId)) throw new Error(`改编清单 entities[${i}] 缺少 canonicalId`);
    if (!ENTITY_KINDS.includes(e.kind)) {
      throw new Error(`改编清单 entities[${i}] 的 kind 无效: ${String(e.kind)}（支持 ${ENTITY_KINDS.join('/')}）`);
    }
    if (!isNonEmptyString(e.name)) throw new Error(`改编清单 entities[${i}] 缺少 name`);
    if (!Array.isArray(e.sources)) throw new Error(`改编清单 entities[${i}] 缺少 sources 数组`);
    const key = `${e.kind}:${normalizeKey(e.canonicalId)}`;
    if (seen.has(key)) throw new Error(`改编清单 entities 存在重复条目: ${e.kind}/${e.canonicalId}`);
    seen.add(key);
    for (const s of e.sources) {
      if (typeof s !== 'object' || s === null || !isNonEmptyString(s.book) || !isNonEmptyString(s.ref)) {
        throw new Error(`改编清单实体 ${e.canonicalId} 的 sources 项必须包含非空 book 与 ref`);
      }
      if (baseIds.size > 0 && !baseIds.has(s.book)) {
        throw new Error(`改编清单实体 ${e.canonicalId} 引用了未挂载的底座「${s.book}」`);
      }
    }
    if (e.primaryBook !== undefined) {
      if (!isNonEmptyString(e.primaryBook)) {
        throw new Error(`改编清单实体 ${e.canonicalId} 的 primaryBook 不能为空`);
      }
      if (baseIds.size > 0 && !baseIds.has(e.primaryBook)) {
        throw new Error(`改编清单实体 ${e.canonicalId} 的 primaryBook 指向未挂载底座「${e.primaryBook}」`);
      }
    }
    out.push(structuredClone(e));
  }
  return out;
}

/**
 * 收集改编战役目录及其所有挂载底座的监听文件清单（供 AdventureLibrary 计算热加载签名）。
 */
export function collectAdaptationWatchedFiles(campaignDir: string, adventuresRoot?: string): string[] {
  const files: string[] = [];
  const addDirJsonFiles = (dir: string): void => {
    for (const name of ['adaptation.json', 'adventure.json']) {
      const f = join(dir, name);
      if (existsSync(f)) files.push(f);
    }
    const siteDir = join(dir, 'sites');
    if (existsSync(siteDir)) {
      for (const f of readdirSync(siteDir).filter((x) => extname(x).toLowerCase() === '.json').sort()) {
        files.push(join(siteDir, f));
      }
    }
  };

  addDirJsonFiles(campaignDir);

  const manifestFile = join(campaignDir, 'adaptation.json');
  if (existsSync(manifestFile)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as AdaptationManifest;
      const bases = resolveAdaptationBases(campaignDir, manifest, adventuresRoot);
      for (const b of bases) addDirJsonFiles(b.dir);
    } catch {
      // 清单有语法或路径错误时留给真正加载阶段抛错，此处仍监听 adaptation.json 本身以便修复后热加载
    }
  }
  return files;
}

export interface MergedAdaptationBundle {
  rawAdventure: Partial<Adventure>;
  adaptation: ResolvedAdaptation;
  baseDirs: Record<string, string>;
  sourceDirs: SourceDirEntry[];
}

/**
 * 读取并按「底座（按优先级）→ 改编清单（include/exclude + entities 归并/冲突拦截 + overrides）→ 本地 adventure.json + sites/*.json」
 * 在内存中合并生成待校验的模组对象，绝不写回任何底座目录。
 */
export function buildAdaptationAdventure(
  campaignDir: string,
  options: { adventuresRoot?: string } = {},
): MergedAdaptationBundle {
  const manifestPath = join(campaignDir, 'adaptation.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as AdaptationManifest;
  const bases = resolveAdaptationBases(campaignDir, manifest, options.adventuresRoot);
  const baseIds = new Set(bases.map((b) => b.id));
  const entities = validateEntitiesList(manifest.entities, baseIds);

  const exChapters = parseExcludeItems(manifest.exclude?.chapters, manifest.excludeReasons);
  const exSites = parseExcludeItems(manifest.exclude?.sites, manifest.excludeReasons);
  const exNpcs = parseExcludeItems(manifest.exclude?.npcs, manifest.excludeReasons);
  const exFactions = parseExcludeItems(manifest.exclude?.factions, manifest.excludeReasons);
  const exQuests = parseExcludeItems(manifest.exclude?.quests, manifest.excludeReasons);
  const exLeads = parseExcludeItems(manifest.exclude?.leads, manifest.excludeReasons);
  const exClocks = parseExcludeItems(manifest.exclude?.clocks, manifest.excludeReasons);

  const excludedMeta: ExcludedEntityMeta[] = [];
  const excludedKeys = new Set<string>();
  const recordExcluded = (meta: ExcludedEntityMeta): void => {
    const key = `${meta.kind}:${meta.book ?? ''}:${meta.id}`;
    if (excludedKeys.has(key)) return;
    excludedKeys.add(key);
    excludedMeta.push(meta);
  };

  interface LoadedBase {
    info: ResolvedBaseInfo;
    data: Partial<Adventure>;
    chapters: Chapter[];
    sites: Site[];
    npcs: Npc[];
    factions: AdventureFactionDef[];
    clocks: AdventureClockDef[];
    quests: Quest[];
    leads: Lead[];
    flags: FlagDef[];
    routes: Route[];
    milestones: Milestone[];
    truth: string[];
  }

  const loadedBases: LoadedBase[] = [];

  for (const info of bases) {
    if (!info.hasAdventureJson) continue;
    const raw = readRawDirAdventure(info.dir);
    const data = raw.data;

    // 1. 章节过滤
    const keptChapters: Chapter[] = [];
    const droppedChapterIds = new Set<string>();
    for (const ch of structuredClone(data.chapters ?? [])) {
      const ex = findMatchingExclude(exChapters, info.id, ch.id);
      const inc = matchesInclude(manifest.include?.chapters, info.id, ch.id);
      if (ex !== undefined || !inc) {
        droppedChapterIds.add(ch.id);
        if (ex !== undefined) {
          recordExcluded({
            id: ch.id,
            kind: 'chapter',
            name: ex.name ?? ch.name,
            ...(ex.aliases ? { aliases: ex.aliases } : {}),
            book: info.id,
            ...(ex.reason ? { reason: ex.reason } : {}),
          });
        }
        continue;
      }
      keptChapters.push(ch);
    }

    // 2. 场景过滤（顺带清理属于已排除章节且未被显式覆写 chapter 的场景）
    const keptSites: Site[] = [];
    const droppedSiteIds = new Set<string>();
    const droppedRoomIds = new Set<string>();
    for (const site of raw.sites) {
      ensureOutlineSite(site);
      qualifySiteImages(info.id, site);
      const ex = findMatchingExclude(exSites, info.id, site.id);
      const inc = matchesInclude(manifest.include?.sites, info.id, site.id);
      const overriddenChapter = manifest.overrides?.sites?.[site.id]?.chapter;
      const chapterDropped = site.chapter !== undefined
        && droppedChapterIds.has(site.chapter)
        && overriddenChapter === undefined
        && !(manifest.include?.sites?.includes(site.id) || manifest.include?.sites?.includes(`${info.id}:${site.id}`));

      if (ex !== undefined || !inc || chapterDropped) {
        droppedSiteIds.add(site.id);
        for (const r of site.rooms ?? []) droppedRoomIds.add(r.id);
        if (ex !== undefined) {
          recordExcluded({
            id: site.id,
            kind: 'site',
            name: ex.name ?? site.name,
            ...(ex.aliases ? { aliases: ex.aliases } : {}),
            book: info.id,
            ...(ex.reason ? { reason: ex.reason } : {}),
          });
        }
        continue;
      }
      keptSites.push(site);
    }

    // 3. NPC 过滤
    const keptNpcs: Npc[] = [];
    const droppedNpcIds = new Set<string>();
    for (const npc of structuredClone(data.npcs ?? [])) {
      const ex = findMatchingExclude(exNpcs, info.id, npc.id);
      const inc = matchesInclude(manifest.include?.npcs, info.id, npc.id);
      const entityOverrideHome = matchEntityForItem(entities, 'npc', info.id, npc)?.override?.home;
      const overrideHome = manifest.overrides?.npcs?.[npc.id]?.home;
      const homeDropped = droppedRoomIds.has(npc.home?.room) && entityOverrideHome === undefined && overrideHome === undefined;
      if (ex !== undefined || !inc || homeDropped) {
        droppedNpcIds.add(npc.id);
        if (ex !== undefined) {
          recordExcluded({
            id: npc.id,
            kind: 'npc',
            name: ex.name ?? npc.name,
            aliases: dedupeStrings([...(npc.aliases ?? []), ...(ex.aliases ?? [])]),
            book: info.id,
            ...(ex.reason ? { reason: ex.reason } : {}),
          });
        }
        continue;
      }
      keptNpcs.push(npc);
    }

    // 从保留房间的 room.npcs 中剔除被排除的 NPC
    if (droppedNpcIds.size > 0) {
      for (const site of keptSites) {
        for (const room of site.rooms ?? []) {
          if (room.npcs !== undefined) {
            room.npcs = room.npcs.filter((id) => !droppedNpcIds.has(id));
          }
        }
      }
    }

    // 4. 势力过滤
    const keptFactions: AdventureFactionDef[] = [];
    for (const fac of structuredClone(data.factions ?? [])) {
      const ex = findMatchingExclude(exFactions, info.id, fac.id);
      const inc = matchesInclude(manifest.include?.factions, info.id, fac.id);
      if (ex !== undefined || !inc) {
        if (ex !== undefined) {
          recordExcluded({
            id: fac.id,
            kind: 'faction',
            name: ex.name ?? fac.name,
            aliases: dedupeStrings([...(fac.aliases ?? []), ...(ex.aliases ?? [])]),
            book: info.id,
            ...(ex.reason ? { reason: ex.reason } : {}),
          });
        }
        continue;
      }
      keptFactions.push(fac);
    }

    // 5. 任务、线索、时钟、路线过滤
    const keptQuests: Quest[] = [];
    const droppedQuestIds = new Set<string>();
    for (const q of structuredClone(data.quests ?? [])) {
      const ex = findMatchingExclude(exQuests, info.id, q.id);
      const inc = matchesInclude(manifest.include?.quests, info.id, q.id);
      const targetDropped = (q.target?.site !== undefined && droppedSiteIds.has(q.target.site))
        || (q.target?.room !== undefined && droppedRoomIds.has(q.target.room))
        || (q.giver !== undefined && droppedNpcIds.has(q.giver));
      if (ex !== undefined || !inc || targetDropped) {
        droppedQuestIds.add(q.id);
        if (ex !== undefined) {
          recordExcluded({
            id: q.id,
            kind: 'quest',
            name: ex.name ?? q.name,
            ...(ex.aliases ? { aliases: ex.aliases } : {}),
            book: info.id,
            ...(ex.reason ? { reason: ex.reason } : {}),
          });
        }
        continue;
      }
      keptQuests.push(q);
    }
    if (droppedQuestIds.size > 0) {
      for (const npc of keptNpcs) {
        if (npc.offers !== undefined) npc.offers = npc.offers.filter((qId) => !droppedQuestIds.has(qId));
      }
    }

    const keptLeads = structuredClone(data.leads ?? []).filter((l) => {
      if (findMatchingExclude(exLeads, info.id, l.id) !== undefined) return false;
      if (!matchesInclude(manifest.include?.leads, info.id, l.id)) return false;
      if (l.points?.site !== undefined && droppedSiteIds.has(l.points.site)) return false;
      if (l.points?.room !== undefined && droppedRoomIds.has(l.points.room)) return false;
      if (l.points?.npc !== undefined && droppedNpcIds.has(l.points.npc)) return false;
      if (l.points?.quest !== undefined && droppedQuestIds.has(l.points.quest)) return false;
      return true;
    });

    const keptClocks = structuredClone(data.clocks ?? []).filter((ck) =>
      findMatchingExclude(exClocks, info.id, ck.id) === undefined
      && matchesInclude(manifest.include?.clocks, info.id, ck.id),
    );

    const keptRoutes = structuredClone(data.routes ?? []).filter(
      (r) => !droppedSiteIds.has(r.from) && !droppedSiteIds.has(r.to),
    );

    loadedBases.push({
      info,
      data,
      chapters: keptChapters,
      sites: keptSites,
      npcs: keptNpcs,
      factions: keptFactions,
      clocks: keptClocks,
      quests: keptQuests,
      leads: keptLeads,
      flags: structuredClone(data.flags ?? []),
      routes: keptRoutes,
      milestones: structuredClone(data.milestones ?? []),
      truth: structuredClone(data.truth ?? []),
    });
  }

  // 记录纯原书资料底座（无 adventure.json）或在 exclude 里显式带 name/aliases 的裁剪项
  const addManualExcluded = (kind: ExcludedEntityKind, specs: readonly NormalizedExcludeSpec[]): void => {
    for (const s of specs) {
      const already = excludedMeta.some((m) => m.kind === kind && m.id === s.id && (s.book === undefined || m.book === s.book));
      if (!already) {
        recordExcluded({
          id: s.id,
          kind,
          name: s.name ?? s.id,
          ...(s.aliases ? { aliases: s.aliases } : {}),
          ...(s.book ? { book: s.book } : {}),
          ...(s.reason ? { reason: s.reason } : {}),
        });
      }
    }
  };
  addManualExcluded('npc', exNpcs);
  addManualExcluded('site', exSites);
  addManualExcluded('chapter', exChapters);
  addManualExcluded('faction', exFactions);
  addManualExcluded('quest', exQuests);

  // ── 跨本实体冲突硬拦截 + 去重归并（NPC / Site / Faction） ──

  const perBaseRemap = new Map<string, { npc: Map<string, string>; site: Map<string, string>; faction: Map<string, string> }>();
  for (const lb of loadedBases) {
    perBaseRemap.set(lb.info.id, { npc: new Map(), site: new Map(), faction: new Map() });
  }

  function resolveKindAcrossBases<T extends { id: string; name: string }>(
    kind: 'npc' | 'site' | 'faction',
    kindLabel: string,
    getItems: (lb: LoadedBase) => T[],
    mergeFn: (entity: AdaptationEntity, entries: Array<{ book: string; item: T }>) => T,
  ): T[] {
    interface Tagged {
      book: string;
      item: T;
      entity: AdaptationEntity | undefined;
      effectiveId: string;
      effectiveName: string;
    }

    const tagged: Tagged[] = [];
    for (const lb of loadedBases) {
      for (const item of getItems(lb)) {
        const entity = matchEntityForItem(entities, kind, lb.info.id, item);
        const effectiveId = entity?.canonicalId ?? item.id;
        const effectiveName = entity?.name ?? item.name;
        if (entity !== undefined && entity.canonicalId !== item.id) {
          perBaseRemap.get(lb.info.id)![kind].set(item.id, entity.canonicalId);
        }
        tagged.push({ book: lb.info.id, item, entity, effectiveId, effectiveName });
      }
    }

    // 检测跨底座未声明归并的同 ID 或同名冲突
    const seenById = new Map<string, Tagged>();
    const seenByName = new Map<string, Tagged>();
    for (const cur of tagged) {
      const idKey = normalizeKey(cur.effectiveId);
      const nameKey = normalizeKey(cur.effectiveName);

      const prevId = seenById.get(idKey);
      if (prevId !== undefined && prevId.book !== cur.book) {
        const sameDeclaredEntity = prevId.entity !== undefined && cur.entity !== undefined && prevId.entity === cur.entity;
        if (!sameDeclaredEntity) {
          throw new Error(
            `改编冲突：底座「${prevId.book}」与「${cur.book}」存在未声明归并的同 ID ${kindLabel}「${cur.effectiveId}」（${prevId.book}:${prevId.item.id}「${prevId.item.name}」 vs ${cur.book}:${cur.item.id}「${cur.item.name}」），请在 adaptation.json 的 entities 中显式声明去重映射或在 exclude 中排除其一`,
          );
        }
      } else if (prevId === undefined) {
        seenById.set(idKey, cur);
      }

      const prevName = seenByName.get(nameKey);
      if (prevName !== undefined && prevName.book !== cur.book) {
        const sameDeclaredEntity = prevName.entity !== undefined && cur.entity !== undefined && prevName.entity === cur.entity;
        if (!sameDeclaredEntity) {
          throw new Error(
            `改编冲突：底座「${prevName.book}」与「${cur.book}」存在未声明归并的同名 ${kindLabel}「${cur.item.name}」（${prevName.book}:${prevName.item.id} vs ${cur.book}:${cur.item.id}），请在 adaptation.json 的 entities 中显式声明去重映射或在 exclude 中排除其一`,
          );
        }
      } else if (prevName === undefined) {
        seenByName.set(nameKey, cur);
      }
    }

    // 按实体分组归并（保留首次出现顺序）
    const out: T[] = [];
    const entityGroups = new Map<AdaptationEntity, Array<{ book: string; item: T }>>();
    const emittedEntities = new Set<AdaptationEntity>();

    for (const t of tagged) {
      if (t.entity !== undefined) {
        const list = entityGroups.get(t.entity) ?? [];
        list.push({ book: t.book, item: t.item });
        entityGroups.set(t.entity, list);
      }
    }

    for (const t of tagged) {
      if (t.entity !== undefined) {
        if (emittedEntities.has(t.entity)) continue;
        emittedEntities.add(t.entity);
        out.push(mergeFn(t.entity, entityGroups.get(t.entity)!));
      } else {
        out.push(structuredClone(t.item));
      }
    }
    return out;
  }

  // 先建立三类实体的映射并执行冲突硬拦截 + 归并
  // 注意：为确保归并后的 site/npc/faction 内部引用都已完成旧 ID -> canonicalId 改写，先跑一遍 remap 收集，再回写底座内部引用
  for (const lb of loadedBases) {
    const remap = perBaseRemap.get(lb.info.id)!;
    for (const npc of lb.npcs) {
      const e = matchEntityForItem(entities, 'npc', lb.info.id, npc);
      if (e !== undefined && e.canonicalId !== npc.id) remap.npc.set(npc.id, e.canonicalId);
    }
    for (const site of lb.sites) {
      const e = matchEntityForItem(entities, 'site', lb.info.id, site);
      if (e !== undefined && e.canonicalId !== site.id) remap.site.set(site.id, e.canonicalId);
    }
    for (const fac of lb.factions) {
      const e = matchEntityForItem(entities, 'faction', lb.info.id, fac);
      if (e !== undefined && e.canonicalId !== fac.id) remap.faction.set(fac.id, e.canonicalId);
    }
  }

  // 对每本底座内部的条件与外键引用做旧 ID → canonicalId 改写
  for (const lb of loadedBases) {
    const remap = perBaseRemap.get(lb.info.id)!;
    const hasRemap = remap.npc.size > 0 || remap.site.size > 0 || remap.faction.size > 0;
    if (!hasRemap) continue;

    for (const ch of lb.chapters) ch.exitWhen = remapCondition(ch.exitWhen, remap);
    for (const site of lb.sites) {
      site.knownWhen = remapCondition(site.knownWhen, remap);
      for (const room of site.rooms ?? []) {
        room.knownWhen = remapCondition(room.knownWhen, remap);
        if (room.npcs !== undefined) room.npcs = dedupeStrings(room.npcs.map((id) => remap.npc.get(id) ?? id));
        for (const ex of room.exits ?? []) ex.requires = remapCondition(ex.requires, remap);
        for (const v of room.variants ?? []) v.when = remapCondition(v.when, remap)!;
        for (const t of room.triggers ?? []) t.requires = remapCondition(t.requires, remap);
        for (const kb of room.knowledge ?? []) for (const f of kb.facts) f.requires = remapCondition(f.requires, remap);
      }
      for (const kb of site.knowledge ?? []) for (const f of kb.facts) f.requires = remapCondition(f.requires, remap);
    }
    for (const npc of lb.npcs) {
      if (npc.faction !== undefined) npc.faction = remap.faction.get(npc.faction) ?? npc.faction;
      for (const f of npc.knows ?? []) f.requires = remapCondition(f.requires, remap);
    }
    for (const lead of lb.leads) {
      if (lead.points?.site !== undefined) lead.points.site = remap.site.get(lead.points.site) ?? lead.points.site;
      if (lead.points?.npc !== undefined) lead.points.npc = remap.npc.get(lead.points.npc) ?? lead.points.npc;
      lead.resolvedWhen = remapCondition(lead.resolvedWhen, remap);
    }
    for (const q of lb.quests) {
      if (q.giver !== undefined) q.giver = remap.npc.get(q.giver) ?? q.giver;
      if (q.target?.site !== undefined) q.target.site = remap.site.get(q.target.site) ?? q.target.site;
      q.completeWhen = remapCondition(q.completeWhen, remap)!;
      q.failWhen = remapCondition(q.failWhen, remap);
    }
    for (const r of lb.routes) {
      r.from = remap.site.get(r.from) ?? r.from;
      r.to = remap.site.get(r.to) ?? r.to;
    }
    for (const m of lb.milestones) m.when = remapCondition(m.when, remap)!;
  }

  let mergedSites = resolveKindAcrossBases('site', '场景', (lb) => lb.sites, mergeSiteEntries);
  let mergedNpcs = resolveKindAcrossBases('npc', 'NPC', (lb) => lb.npcs, mergeNpcEntries);
  let mergedFactions = resolveKindAcrossBases('faction', '势力', (lb) => lb.factions, mergeFactionEntries);

  // 合并其余集合（按底座顺序，先声明底座优先）
  let mergedChapters: Chapter[] = [];
  let mergedFlags: FlagDef[] = [];
  let mergedQuests: Quest[] = [];
  let mergedLeads: Lead[] = [];
  let mergedClocks: AdventureClockDef[] = [];
  let mergedRoutes: Route[] = [];
  let mergedMilestones: Milestone[] = [];
  let mergedTruth: string[] = [];

  const addIfMissing = <T extends { id: string }>(arr: T[], incoming: readonly T[]): void => {
    const seen = new Set(arr.map((x) => x.id));
    for (const item of incoming) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        arr.push(structuredClone(item));
      }
    }
  };

  const seenRoutes = new Set<string>();
  for (const lb of loadedBases) {
    addIfMissing(mergedChapters, lb.chapters);
    for (const fl of lb.flags) {
      const existing = mergedFlags.find((x) => x.id === fl.id);
      if (existing === undefined) {
        mergedFlags.push(structuredClone(fl));
      } else {
        if (existing.label === undefined && fl.label !== undefined) existing.label = fl.label;
        if (existing.chapter === undefined && fl.chapter !== undefined) existing.chapter = fl.chapter;
      }
    }
    addIfMissing(mergedQuests, lb.quests);
    addIfMissing(mergedLeads, lb.leads);
    addIfMissing(mergedClocks, lb.clocks);
    for (const r of lb.routes) {
      const rk = `${r.from}->${r.to}`;
      if (!seenRoutes.has(rk)) {
        seenRoutes.add(rk);
        mergedRoutes.push(structuredClone(r));
      }
    }
    mergedMilestones.push(...structuredClone(lb.milestones));
    mergedTruth.push(...lb.truth);
  }
  mergedTruth = dedupeStrings(mergedTruth);

  // 基础标量字段（id 绝不继承底座 id，缺省取战役目录名；其余标量取第一个有值的底座）
  const firstBase = loadedBases[0]?.data;
  const merged: Partial<Adventure> = {
    id: isNonEmptyString(manifest.id) ? manifest.id.trim() : basename(campaignDir),
    name: isNonEmptyString(manifest.name) ? manifest.name.trim() : (firstBase?.name ?? basename(campaignDir)),
    ...(firstBase?.credits !== undefined ? { credits: firstBase.credits } : {}),
    ...(firstBase?.levels !== undefined ? { levels: structuredClone(firstBase.levels) } : {}),
    ...(firstBase?.partySize !== undefined ? { partySize: firstBase.partySize } : {}),
    truth: mergedTruth,
    hook: loadedBases.map((lb) => lb.data.hook).find(isNonEmptyString) ?? '',
    ...(loadedBases.map((lb) => lb.data.opening).find((o) => Array.isArray(o) && o.length > 0) !== undefined
      ? { opening: structuredClone(loadedBases.map((lb) => lb.data.opening).find((o) => Array.isArray(o) && o.length > 0)!) }
      : {}),
    start: loadedBases.map((lb) => lb.data.start).find(isNonEmptyString) ?? '',
  };

  // ── 合并 adaptation.json 直接声明的集合 ──
  if (manifest.chapters?.length) mergedChapters = upsertById(mergedChapters, manifest.chapters);
  if (manifest.sites?.length) mergedSites = upsertById(mergedSites, manifest.sites.map((s) => ensureOutlineSite(structuredClone(s))));
  if (manifest.npcs?.length) mergedNpcs = upsertById(mergedNpcs, manifest.npcs);
  if (manifest.leads?.length) mergedLeads = upsertById(mergedLeads, manifest.leads);
  if (manifest.quests?.length) mergedQuests = upsertById(mergedQuests, manifest.quests);
  if (manifest.flags?.length) mergedFlags = upsertById(mergedFlags, manifest.flags);
  if (manifest.clocks?.length) mergedClocks = upsertById(mergedClocks, manifest.clocks);
  if (manifest.factions?.length) mergedFactions = upsertById(mergedFactions, manifest.factions);
  if (manifest.routes?.length) {
    for (const r of manifest.routes) {
      const rk = `${r.from}->${r.to}`;
      if (!seenRoutes.has(rk)) {
        seenRoutes.add(rk);
        mergedRoutes.push(structuredClone(r));
      }
    }
  }
  if (manifest.milestones?.length) mergedMilestones.push(...structuredClone(manifest.milestones));

  // ── 应用 manifest.overrides ──
  const ov = manifest.overrides;
  if (ov !== undefined) {
    if (ov.name !== undefined) merged.name = ov.name;
    if (ov.credits !== undefined) merged.credits = ov.credits;
    if (ov.levels !== undefined) merged.levels = structuredClone(ov.levels);
    if (ov.partySize !== undefined) merged.partySize = ov.partySize;
    if (ov.start !== undefined) merged.start = ov.start;
    if (ov.hook !== undefined) merged.hook = ov.hook;
    if (ov.opening !== undefined) merged.opening = structuredClone(ov.opening);
    if (ov.truth !== undefined) merged.truth = structuredClone(ov.truth);
    if (ov.appendTruth !== undefined && ov.appendTruth.length > 0) {
      merged.truth = dedupeStrings([...(merged.truth ?? []), ...ov.appendTruth]);
    }
    if (ov.chapters !== undefined) {
      for (const [id, patch] of Object.entries(ov.chapters)) {
        const target = mergedChapters.find((c) => c.id === id);
        if (target !== undefined) Object.assign(target, structuredClone(patch), { id });
      }
    }
    if (ov.sites !== undefined) {
      for (const [id, patch] of Object.entries(ov.sites)) {
        const target = mergedSites.find((s) => s.id === id);
        if (target !== undefined) {
          Object.assign(target, structuredClone(patch), { id });
          ensureOutlineSite(target);
        }
      }
    }
    if (ov.rooms !== undefined) {
      for (const [roomId, patch] of Object.entries(ov.rooms)) {
        for (const site of mergedSites) {
          const target = site.rooms.find((r) => r.id === roomId);
          if (target !== undefined) {
            Object.assign(target, structuredClone(patch), { id: roomId });
            break;
          }
        }
      }
    }
    if (ov.npcs !== undefined) {
      for (const [id, patch] of Object.entries(ov.npcs)) {
        const target = mergedNpcs.find((n) => n.id === id);
        if (target !== undefined) Object.assign(target, structuredClone(patch), { id });
      }
    }
    if (ov.quests !== undefined) {
      for (const [id, patch] of Object.entries(ov.quests)) {
        const target = mergedQuests.find((q) => q.id === id);
        if (target !== undefined) Object.assign(target, structuredClone(patch), { id });
      }
    }
    if (ov.factions !== undefined) {
      for (const [id, patch] of Object.entries(ov.factions)) {
        const target = mergedFactions.find((f) => f.id === id);
        if (target !== undefined) Object.assign(target, structuredClone(patch), { id });
      }
    }
    if (ov.clocks !== undefined) {
      for (const [id, patch] of Object.entries(ov.clocks)) {
        const target = mergedClocks.find((ck) => ck.id === id);
        if (target !== undefined) Object.assign(target, structuredClone(patch), { id });
      }
    }
  }

  // ── 合并本地 adventure.json + sites/*.json（最高优先级） ──
  const localMain = join(campaignDir, 'adventure.json');
  const localData: Partial<Adventure> = existsSync(localMain)
    ? (JSON.parse(readFileSync(localMain, 'utf8')) as Partial<Adventure>)
    : {};
  const localSiteFiles = readSiteFiles(campaignDir);

  if (isNonEmptyString(localData.id)) merged.id = localData.id.trim();
  if (isNonEmptyString(localData.name)) merged.name = localData.name.trim();

  // 严禁改编战役与任一挂载底座同 ID（否则 AdventureLibrary.list() 会静默顶替原底座）
  const finalId = merged.id?.trim() ?? '';
  const collidedBase = bases.find((b) => b.id === finalId)
    ?? loadedBases.find((lb) => lb.data.id === finalId)?.info;
  if (collidedBase !== undefined) {
    throw new Error(
      `改编战役 id「${finalId}」不能与挂载底座「${collidedBase.id}」同名（会覆盖原底座模组），请在 adaptation.json 或 adventure.json 中指定独立 id`,
    );
  }
  if (localData.credits !== undefined) merged.credits = localData.credits;
  if (localData.levels !== undefined) merged.levels = structuredClone(localData.levels);
  if (localData.partySize !== undefined) merged.partySize = localData.partySize;
  if (isNonEmptyString(localData.start)) merged.start = localData.start;
  if (isNonEmptyString(localData.hook)) merged.hook = localData.hook;
  if (localData.opening !== undefined) merged.opening = structuredClone(localData.opening);
  // 改编只发布显式列出的讲义；引用底座美术用 baseId:img/...，不继承底座的自动出示条件。
  if (localData.handouts !== undefined) merged.handouts = structuredClone(localData.handouts);
  if (Array.isArray(localData.truth) && localData.truth.length > 0) {
    merged.truth = dedupeStrings([...(merged.truth ?? []), ...localData.truth]);
  }

  if (localData.chapters?.length) mergedChapters = upsertById(mergedChapters, localData.chapters);
  if (localData.sites?.length) {
    mergedSites = upsertById(mergedSites, localData.sites.map((s) => ensureOutlineSite(structuredClone(s))));
  }
  if (localSiteFiles.length > 0) {
    mergedSites = mergeLocalSites(mergedSites, localSiteFiles.map((s) => ensureOutlineSite(s)), true);
  }
  if (localData.npcs?.length) mergedNpcs = upsertById(mergedNpcs, localData.npcs);
  if (localData.leads?.length) mergedLeads = upsertById(mergedLeads, localData.leads);
  if (localData.quests?.length) mergedQuests = upsertById(mergedQuests, localData.quests);
  if (localData.flags?.length) mergedFlags = upsertById(mergedFlags, localData.flags);
  if (localData.clocks?.length) mergedClocks = upsertById(mergedClocks, localData.clocks);
  if (localData.factions?.length) mergedFactions = upsertById(mergedFactions, localData.factions);
  if (localData.routes?.length) {
    for (const r of localData.routes) {
      const rk = `${r.from}->${r.to}`;
      if (!seenRoutes.has(rk)) {
        seenRoutes.add(rk);
        mergedRoutes.push(structuredClone(r));
      }
    }
  }
  if (localData.milestones?.length) mergedMilestones.push(...structuredClone(localData.milestones));

  // 如果仍无 start，自动兜底到第一个场景的 entry
  if (!isNonEmptyString(merged.start) && mergedSites.length > 0) {
    ensureOutlineSite(mergedSites[0]!);
    merged.start = mergedSites[0]!.entry;
  }

  merged.chapters = mergedChapters;
  merged.sites = mergedSites;
  merged.npcs = mergedNpcs;
  merged.leads = mergedLeads;
  merged.quests = mergedQuests;
  merged.flags = mergedFlags;
  if (mergedRoutes.length > 0) merged.routes = mergedRoutes;
  if (mergedMilestones.length > 0) merged.milestones = mergedMilestones;
  if (mergedClocks.length > 0) merged.clocks = mergedClocks;
  if (mergedFactions.length > 0) merged.factions = mergedFactions;

  const baseDirs: Record<string, string> = {};
  const sourceDirs: SourceDirEntry[] = [
    {
      id: 'adaptation',
      label: merged.name ?? basename(campaignDir),
      dir: campaignDir,
      priority: 0,
      isAdaptation: true,
    },
  ];
  bases.forEach((b, idx) => {
    baseDirs[b.id] = b.dir;
    sourceDirs.push({
      id: b.id,
      label: b.label,
      dir: b.dir,
      priority: idx + 1,
      isAdaptation: false,
    });
  });

  const adaptation: ResolvedAdaptation = {
    manifest,
    bases,
    entities,
    excluded: excludedMeta,
    ...(isNonEmptyString(manifest.summary) ? { summary: manifest.summary.trim() } : {}),
    ...(Array.isArray(manifest.notes) && manifest.notes.length > 0 ? { notes: manifest.notes.map((n) => n.trim()).filter(Boolean) } : {}),
  };

  return { rawAdventure: merged, adaptation, baseDirs, sourceDirs };
}
