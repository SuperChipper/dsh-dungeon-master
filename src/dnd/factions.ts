/**
 * 独立势力表（Campaign Factions）：记录各派系/势力的数值好感（standing + 分档标签）、
 * 离散态势（FACTION_STATUSES 8 档）、DM 备注与变更记录。
 *
 * 严格 DM 私有：仅进 summarize() 与 dnd_prepare，绝不进入 playerStatus()；
 * 存储在团档 `Campaign.factions` 中，天然随 `dnd_undo` 原子回滚。
 */
import { resolveEntityAlias } from './adaptation.ts';
import {
  type Adventure,
  type AdventureFactionDef,
  FACTION_STATUSES,
  type FactionStatus,
} from './adventure.ts';
import type { Campaign } from './campaign.ts';

export const FACTION_STATUS_NAMES: Record<FactionStatus, string> = {
  hostile: '敌对',
  wary: '警惕',
  neutral: '中立',
  friendly: '友善',
  allied: '同盟',
  subdued: '降服',
  recruited: '招募',
  defeated: '覆灭',
};

export interface FactionState {
  /** 势力唯一 id */
  id: string;
  /** 势力展示名 */
  name: string;
  /** 可选别名（支持跨本去重/检索） */
  aliases?: string[];
  /** DM 视角简述 */
  summary?: string;
  /** 势力目标/动机 */
  goal?: string;
  /** 当前数值好感（夹紧在 minStanding..maxStanding） */
  standing: number;
  /** 好感下限（默认 -10） */
  minStanding: number;
  /** 好感上限（默认 10） */
  maxStanding: number;
  /** 好感分档说明，如 { "-5": "敌对追杀", "5": "愿意补给" } */
  tiers?: Record<string, string>;
  /** 离散态势 */
  status: FactionStatus;
  /** DM 备注 */
  notes?: string;
  /** 最近变更日志（最多保留 20 条） */
  log?: string[];
  /** 最近更新时间 */
  updatedAt: number;
}

export interface UpdateFactionInput {
  /** 势力 id、名称或别名（新建临场势力时作为 id） */
  id?: string;
  /** 势力名称（也可作为查询键；新建临场势力时必填） */
  name?: string;
  /** 势力别名 */
  aliases?: string[];
  /** DM 视角简述 */
  summary?: string;
  /** 势力目标/动机 */
  goal?: string;
  /** 直接设置数值好感（与 delta 二选一，按 minStanding..maxStanding 夹紧） */
  standing?: number;
  /** 相对增减好感（正负均可，按 minStanding..maxStanding 夹紧） */
  delta?: number;
  /** 好感下限 */
  minStanding?: number;
  /** 好感上限 */
  maxStanding?: number;
  /** 分档说明 */
  tiers?: Record<string, string>;
  /** 离散态势（FACTION_STATUSES 8 档） */
  status?: FactionStatus;
  /** DM 备注 */
  notes?: string;
  /** true 时把 notes 追加到原备注后；默认 false 覆盖 */
  appendNotes?: boolean;
  /** 变更原因，写入势力 log 与团档日志 */
  reason?: string;
  /** 找不到已有势力时是否允许新建临场势力 */
  create?: boolean;
}

export interface FactionUpdateResult {
  faction: FactionState;
  created: boolean;
  lines: string[];
}

const DEFAULT_MIN_STANDING = -10;
const DEFAULT_MAX_STANDING = 10;
const MAX_FACTION_LOG = 20;
const MAX_NOTES = 600;
const MAX_NAME = 80;

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function signedStanding(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

function recordCampaignLog(c: Campaign, text: string): void {
  c.log.push(text);
  if (c.log.length > 30) c.log.splice(0, c.log.length - 30);
}

function pushFactionLog(f: FactionState, text: string): void {
  f.log ??= [];
  f.log.push(text);
  if (f.log.length > MAX_FACTION_LOG) f.log.splice(0, f.log.length - MAX_FACTION_LOG);
}

function dedupeAliases(values: readonly string[] | undefined): string[] | undefined {
  if (values === undefined || values.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

function cloneTiers(tiers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (tiers === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tiers)) {
    const trimmed = v.trim();
    if (trimmed.length > 0) out[k.trim()] = trimmed;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function factionFromDef(def: AdventureFactionDef, now: number): FactionState {
  const minStanding = def.minStanding ?? DEFAULT_MIN_STANDING;
  const maxStanding = def.maxStanding ?? DEFAULT_MAX_STANDING;
  const standing = clamp(def.standing ?? 0, minStanding, maxStanding);
  const status: FactionStatus = def.status ?? 'neutral';
  const aliases = dedupeAliases(def.aliases);
  const tiers = cloneTiers(def.tiers);
  return {
    id: def.id,
    name: def.name.trim().slice(0, MAX_NAME),
    ...(aliases !== undefined ? { aliases } : {}),
    ...(def.summary?.trim() ? { summary: def.summary.trim() } : {}),
    ...(def.goal?.trim() ? { goal: def.goal.trim() } : {}),
    standing,
    minStanding,
    maxStanding,
    ...(tiers !== undefined ? { tiers } : {}),
    status,
    ...(def.notes?.trim() ? { notes: def.notes.trim().slice(0, MAX_NOTES) } : {}),
    updatedAt: now,
  };
}

/**
 * 解析当前好感对应的分档说明：
 * - 命中精确阈值优先返回；
 * - 正向好感取 `0 < t <= standing` 的最高阈值；
 * - 负向好感取 `standing <= t < 0` 的最低（最负）阈值；
 * - 落在中间区间时若存在 `0` 阈值则返回之，否则返回 undefined。
 */
export function factionTierLabel(f: Pick<FactionState, 'standing' | 'tiers'>): string | undefined {
  if (f.tiers === undefined) return undefined;
  const entries: Array<{ threshold: number; label: string }> = [];
  for (const [rawKey, rawLabel] of Object.entries(f.tiers)) {
    const threshold = Number(rawKey);
    const label = rawLabel.trim();
    if (!Number.isFinite(threshold) || label.length === 0) continue;
    entries.push({ threshold, label });
  }
  if (entries.length === 0) return undefined;

  const exact = entries.find((e) => e.threshold === f.standing);
  if (exact !== undefined) return exact.label;

  if (f.standing > 0) {
    const positives = entries
      .filter((e) => e.threshold > 0 && e.threshold <= f.standing)
      .sort((a, b) => b.threshold - a.threshold);
    if (positives.length > 0) return positives[0]!.label;
  } else if (f.standing < 0) {
    const negatives = entries
      .filter((e) => e.threshold < 0 && f.standing <= e.threshold)
      .sort((a, b) => a.threshold - b.threshold);
    if (negatives.length > 0) return negatives[0]!.label;
  }

  return entries.find((e) => e.threshold === 0)?.label;
}

/**
 * 幂等将 `adv.factions` 同步到团档 `c.factions`。
 * 已存在的势力绝不覆盖 `standing`、`status`、`notes`、`log` 等进度，仅补齐缺失的静态元数据。
 */
export function syncAdventureFactions(c: Campaign, adv: Adventure, now = Date.now()): FactionState[] {
  const defs = adv.factions;
  if (defs === undefined || defs.length === 0) return [];
  c.factions ??= {};
  const added: FactionState[] = [];

  for (const def of defs) {
    const existing = c.factions[def.id];
    if (existing !== undefined) {
      if ((existing.aliases === undefined || existing.aliases.length === 0) && def.aliases !== undefined && def.aliases.length > 0) {
        existing.aliases = dedupeAliases(def.aliases);
      }
      if (existing.summary === undefined && def.summary?.trim()) existing.summary = def.summary.trim();
      if (existing.goal === undefined && def.goal?.trim()) existing.goal = def.goal.trim();
      if (existing.tiers === undefined && def.tiers !== undefined) existing.tiers = cloneTiers(def.tiers);
      continue;
    }
    const created = factionFromDef(def, now);
    c.factions[created.id] = created;
    added.push(created);
  }
  return added;
}

function matchesFactionQuery(
  item: { id: string; name: string; aliases?: string[] },
  qLower: string,
): boolean {
  if (item.id.toLowerCase() === qLower) return true;
  if (item.name.toLowerCase() === qLower) return true;
  return item.aliases?.some((a) => a.toLowerCase() === qLower) === true;
}

/**
 * 按 `id` / `name` / `aliases`（大小写不敏感）查找势力，并联动 `resolveEntityAlias(adv, query, 'faction')`。
 * 若团档尚未同步但模组已声明，返回模组默认视图（不修改团档）。
 */
export function findFaction(
  c: Campaign,
  adv: Adventure | undefined,
  query: string,
): FactionState | undefined {
  const trimmed = query.trim();
  if (trimmed.length === 0) return undefined;
  const qLower = trimmed.toLowerCase();
  const map = c.factions ?? {};
  const values = Object.values(map);

  const direct = map[trimmed]
    ?? values.find((f) => f.id.toLowerCase() === qLower)
    ?? values.find((f) => f.name.toLowerCase() === qLower)
    ?? values.find((f) => f.aliases?.some((a) => a.toLowerCase() === qLower) === true);
  if (direct !== undefined) return direct;

  if (adv !== undefined) {
    const aliased = resolveEntityAlias(adv, trimmed, 'faction');
    if (aliased !== undefined) {
      const byCanonical = map[aliased.canonicalId]
        ?? values.find((f) => f.id.toLowerCase() === aliased.canonicalId.toLowerCase());
      if (byCanonical !== undefined) return byCanonical;
      const defByCanonical = adv.factions?.find((d) => d.id.toLowerCase() === aliased.canonicalId.toLowerCase());
      if (defByCanonical !== undefined) return factionFromDef(defByCanonical, 0);
    }

    const defMatch = adv.factions?.find((d) => matchesFactionQuery(d, qLower));
    if (defMatch !== undefined) {
      return map[defMatch.id] ?? factionFromDef(defMatch, 0);
    }
  }

  return undefined;
}

function validateStatus(status: FactionStatus): void {
  if (!FACTION_STATUSES.includes(status)) {
    throw new Error(`无效势力态势 status: ${String(status)}（可用：${FACTION_STATUSES.join('/')}）`);
  }
}

export function updateFaction(
  c: Campaign,
  adv: Adventure | undefined,
  input: UpdateFactionInput,
  now = Date.now(),
): FactionUpdateResult {
  if (adv !== undefined) syncAdventureFactions(c, adv, now);

  if (input.standing !== undefined && input.delta !== undefined) {
    throw new Error('standing（直接设值）与 delta（增减）不能同时传入，请二选一');
  }
  if (input.standing !== undefined && (typeof input.standing !== 'number' || !Number.isFinite(input.standing))) {
    throw new Error(`standing 必须是有效数字（收到 ${String(input.standing)}）`);
  }
  if (input.delta !== undefined && (typeof input.delta !== 'number' || !Number.isFinite(input.delta))) {
    throw new Error(`delta 必须是有效数字（收到 ${String(input.delta)}）`);
  }
  if (input.minStanding !== undefined && (typeof input.minStanding !== 'number' || !Number.isFinite(input.minStanding))) {
    throw new Error(`minStanding 必须是有效数字`);
  }
  if (input.maxStanding !== undefined && (typeof input.maxStanding !== 'number' || !Number.isFinite(input.maxStanding))) {
    throw new Error(`maxStanding 必须是有效数字`);
  }
  if (input.status !== undefined) validateStatus(input.status);

  const query = (input.id ?? input.name ?? '').trim();
  if (query.length === 0) throw new Error('必须提供势力 id 或 name');

  let existing = findFaction(c, adv, query);
  let created = false;

  if (existing !== undefined) {
    c.factions ??= {};
    if (c.factions[existing.id] === undefined) {
      existing = { ...existing, updatedAt: now };
      c.factions[existing.id] = existing;
    } else {
      existing = c.factions[existing.id]!;
    }
  } else {
    const canCreate = input.create === true || (Boolean(input.id?.trim()) && Boolean(input.name?.trim()));
    if (!canCreate) {
      const known = Object.values(c.factions ?? {}).map((f) => `${f.name}(${f.id})`).join('、') || '（无）';
      throw new Error(`找不到势力「${query}」。已有势力：${known}（如需新建临场势力，请同时提供 id 与 name 或传 create=true）`);
    }
    const id = (input.id ?? input.name)!.trim();
    const name = (input.name ?? input.id)!.trim().slice(0, MAX_NAME);
    const minStanding = input.minStanding ?? DEFAULT_MIN_STANDING;
    const maxStanding = input.maxStanding ?? DEFAULT_MAX_STANDING;
    if (minStanding > maxStanding) throw new Error(`势力 ${id} 的 minStanding 不能大于 maxStanding`);
    const initStanding = clamp(input.standing ?? input.delta ?? 0, minStanding, maxStanding);
    const aliases = dedupeAliases(input.aliases);
    const tiers = cloneTiers(input.tiers);
    existing = {
      id,
      name,
      ...(aliases !== undefined ? { aliases } : {}),
      ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
      ...(input.goal?.trim() ? { goal: input.goal.trim() } : {}),
      standing: initStanding,
      minStanding,
      maxStanding,
      ...(tiers !== undefined ? { tiers } : {}),
      status: input.status ?? 'neutral',
      ...(input.notes?.trim() ? { notes: input.notes.trim().slice(0, MAX_NOTES) } : {}),
      updatedAt: now,
    };
    c.factions ??= {};
    c.factions[existing.id] = existing;
    created = true;
    const reasonSuffix = input.reason?.trim() ? `（${input.reason.trim()}）` : '';
    const createMsg = `新建势力「${existing.name}」(${existing.id})：${FACTION_STATUS_NAMES[existing.status]}，好感 ${signedStanding(existing.standing)}${reasonSuffix}`;
    pushFactionLog(existing, createMsg);
    recordCampaignLog(c, createMsg);
    return { faction: existing, created: true, lines: [createMsg] };
  }

  const changes: string[] = [];
  if (input.name !== undefined && input.name.trim().length > 0 && input.name.trim() !== existing.name) {
    const nextName = input.name.trim().slice(0, MAX_NAME);
    changes.push(`更名 ${existing.name} → ${nextName}`);
    existing.name = nextName;
  }
  if (input.aliases !== undefined) {
    const nextAliases = dedupeAliases(input.aliases);
    if (nextAliases !== undefined) existing.aliases = nextAliases;
    else delete existing.aliases;
  }
  if (input.summary !== undefined) {
    const trimmed = input.summary.trim();
    if (trimmed.length > 0) existing.summary = trimmed;
    else delete existing.summary;
  }
  if (input.goal !== undefined) {
    const trimmed = input.goal.trim();
    if (trimmed.length > 0) existing.goal = trimmed;
    else delete existing.goal;
  }
  if (input.tiers !== undefined) {
    const nextTiers = cloneTiers(input.tiers);
    if (nextTiers !== undefined) existing.tiers = nextTiers;
    else delete existing.tiers;
  }

  const nextMin = input.minStanding ?? existing.minStanding;
  const nextMax = input.maxStanding ?? existing.maxStanding;
  if (nextMin > nextMax) throw new Error(`势力 ${existing.id} 的 minStanding 不能大于 maxStanding`);
  existing.minStanding = nextMin;
  existing.maxStanding = nextMax;

  if (input.standing !== undefined || input.delta !== undefined) {
    const before = existing.standing;
    const rawTarget = input.standing !== undefined ? input.standing : before + input.delta!;
    const after = clamp(rawTarget, existing.minStanding, existing.maxStanding);
    existing.standing = after;
    const clampedNote = after !== rawTarget ? `（已夹紧至 ${existing.minStanding}..${existing.maxStanding}）` : '';
    const tier = factionTierLabel(existing);
    const tierNote = tier !== undefined ? `［${tier}］` : '';
    if (input.delta !== undefined) {
      changes.push(`好感 ${signedStanding(before)} → ${signedStanding(after)}（${input.delta >= 0 ? `+${input.delta}` : input.delta}${clampedNote}）${tierNote}`);
    } else {
      changes.push(`好感 ${signedStanding(before)} → ${signedStanding(after)}${clampedNote}${tierNote}`);
    }
  } else {
    existing.standing = clamp(existing.standing, existing.minStanding, existing.maxStanding);
  }

  if (input.status !== undefined && input.status !== existing.status) {
    const beforeStatus = existing.status;
    existing.status = input.status;
    changes.push(`态势 ${FACTION_STATUS_NAMES[beforeStatus]} → ${FACTION_STATUS_NAMES[input.status]}`);
  }

  if (input.notes !== undefined) {
    const incoming = input.notes.trim();
    if (input.appendNotes === true) {
      if (incoming.length > 0) {
        existing.notes = (existing.notes ? `${existing.notes}；${incoming}` : incoming).slice(0, MAX_NOTES);
        changes.push(`追加备注：${incoming}`);
      }
    } else if (incoming.length === 0) {
      delete existing.notes;
      changes.push('清空备注');
    } else {
      existing.notes = incoming.slice(0, MAX_NOTES);
      changes.push(`更新备注：${existing.notes}`);
    }
  }

  existing.updatedAt = now;
  const reasonSuffix = input.reason?.trim() ? `（原因：${input.reason.trim()}）` : '';
  const summary = changes.length > 0
    ? `势力「${existing.name}」：${changes.join('；')}${reasonSuffix}`
    : `势力「${existing.name}」无变化${reasonSuffix}`;
  if (changes.length > 0 || reasonSuffix.length > 0) {
    pushFactionLog(existing, `${changes.join('；') || '备注确认'}${reasonSuffix}`);
    recordCampaignLog(c, summary);
  }

  return { faction: existing, created, lines: [summary] };
}

export function formatFaction(f: FactionState, verbose = false): string {
  const tier = factionTierLabel(f);
  const standingStr = `${signedStanding(f.standing)}（${f.minStanding}~${f.maxStanding}${tier !== undefined ? ` · ${tier}` : ''}）`;
  const statusStr = `${FACTION_STATUS_NAMES[f.status]}(${f.status})`;

  if (!verbose) {
    return `${f.name}(${f.id})｜${FACTION_STATUS_NAMES[f.status]}｜好感 ${standingStr}${f.notes ? `｜${f.notes}` : ''}`;
  }

  const lines: string[] = [
    `${f.name}${f.aliases?.length ? `（${f.aliases.join('、')}）` : ''}｜${f.id}｜${statusStr}｜好感 ${standingStr}`,
  ];
  if (f.summary) lines.push(`概述：${f.summary}`);
  if (f.goal) lines.push(`目标：${f.goal}`);
  if (f.tiers !== undefined && Object.keys(f.tiers).length > 0) {
    const tierPairs = Object.entries(f.tiers)
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([k, v]) => `${Number(k) > 0 ? `+${k}` : k}=${v}`)
      .join('；');
    lines.push(`分档：${tierPairs}`);
  }
  if (f.notes) lines.push(`备注：${f.notes}`);
  if (f.log !== undefined && f.log.length > 0) {
    lines.push(`近期变动：${f.log.slice(-5).join('；')}`);
  }
  return lines.join('\n');
}

/** 供 summarize() / dnd_prepare 使用的 DM 私有势力摘录（绝不进入 playerStatus） */
export function factionSummaryLines(c: Campaign, verbose = false): string[] {
  const list = Object.values(c.factions ?? {});
  if (list.length === 0) return [];
  if (verbose) {
    return ['【DM · 势力表（dnd_faction）】', ...list.map((f) => `- ${formatFaction(f, false)}`)];
  }
  return [
    `势力态势（DM私有，dnd_faction）：${list.map((f) => {
      const tier = factionTierLabel(f);
      return `${f.name}(${f.id}，${FACTION_STATUS_NAMES[f.status]}，好感${signedStanding(f.standing)}${tier !== undefined ? `·${tier}` : ''})`;
    }).join('；')}`,
  ];
}
