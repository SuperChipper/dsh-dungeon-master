/**
 * 世界 / 派系战略时钟（Campaign Clocks）：支持倒计时（countdown）与正向进度（progress）双模式、
 * 多阶段里程碑区间跨越触发与防重触持久化、正负步推进/回退，以及短/长休自动结算。
 *
 * 设计原因：机关次日黎明重置、敌方派系趁休息换防/推进、长线战略危机进度，若只写在 dnd_prepare 文本里，
 * 团况变化或上下文压缩后极易遗漏；放在团档中并随 dnd_rest 自动推进，在工具返回值直接提醒 DM，
 * 且天然随 dnd_undo 原子回滚，永不泄露给玩家视角（playerStatus）。
 */
import type { Adventure, AdventureClockDef, ClockMilestone } from './adventure.ts';
import type { Campaign } from './campaign.ts';

function recordClockLog(c: Campaign, text: string): void {
  c.log.push(text);
  if (c.log.length > 30) c.log.splice(0, c.log.length - 30);
}

export const CLOCK_MODES = ['countdown', 'progress'] as const;
export type ClockMode = (typeof CLOCK_MODES)[number];

export const CLOCK_MODE_NAMES: Record<ClockMode, string> = {
  countdown: '倒计时',
  progress: '进度条',
};

export const CLOCK_CADENCES = ['long_rest', 'short_rest', 'any_rest', 'manual'] as const;
export type ClockCadence = (typeof CLOCK_CADENCES)[number];

export const CADENCE_NAMES: Record<ClockCadence, string> = {
  long_rest: '长休推进',
  short_rest: '短休推进',
  any_rest: '短/长休均推进',
  manual: '手动推进',
};

export interface CampaignClock {
  /** 团档内唯一编号，从 1 开始 */
  id: number;
  /** 可选模组时钟唯一键（对应 AdventureClockDef.id，供条件求值与幂等同步匹配） */
  key?: string;
  /** 时钟名称，如「矿坑巡逻换防」「风道机关修复」 */
  name: string;
  /** 到期/满格触发的效果/后果（仅 DM 可见） */
  effect: string;
  /** 计时模式：countdown（缺省，倒计时 remaining→0）或 progress（正向进度 current 0→total） */
  mode?: ClockMode;
  /** 哪种休息/操作推进刻度 */
  cadence: ClockCadence;
  /** 剩余刻度（countdown 为剩余格数；progress 为 total - current，兼容旧存档与读取方） */
  remaining: number;
  /** 当前正向进度（progress 模式下为 0..total；旧倒计时存档缺省） */
  current?: number;
  /** 初始总刻度（循环时钟重置与进度条上限用） */
  total: number;
  /** 到期后自动重置；默认 false（一次性，触发后关闭） */
  repeat?: boolean;
  /** 多阶段里程碑（复用 adventure.ts 的 ClockMilestone） */
  milestones?: ClockMilestone[];
  /** 已触发过的里程碑刻度集合（随团档被 dnd_undo 原子回滚，防负步回退后再跨过重复触发） */
  reachedMilestones?: number[];
  /** 到期/满格时自动设置的模组 flag 列表 */
  setFlags?: string[];
  /** 可选 DM 备注 */
  notes?: string;
  /** 已完成/关闭 */
  closed?: boolean;
  /** 创建或最近触发时间 */
  at: number;
  /** 已触发次数 */
  triggeredCount?: number;
}

const MAX_ACTIVE_CLOCKS = 50;
const MAX_NAME = 80;
const MAX_EFFECT = 300;
const MAX_NOTES = 400;
const MAX_TICKS = 999;

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function dedupeFlags(flags: readonly string[] | undefined): string[] {
  if (flags === undefined || flags.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of flags) {
    const id = raw.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function normalizeMilestones(milestones: readonly ClockMilestone[] | undefined, total: number): ClockMilestone[] | undefined {
  if (milestones === undefined || milestones.length === 0) return undefined;
  const out: ClockMilestone[] = [];
  for (const ms of milestones) {
    const at = Math.trunc(ms.at);
    if (!Number.isFinite(at) || at < 1 || at > total) {
      throw new Error(`里程碑刻度 at 必须为 1-${total} 的整数（收到 ${String(ms.at)}）`);
    }
    const text = ms.text.trim().slice(0, MAX_EFFECT);
    if (text.length === 0) throw new Error(`里程碑 @${at} 缺少说明 text`);
    const setFlags = dedupeFlags(ms.setFlags);
    out.push({
      at,
      text,
      ...(setFlags.length > 0 ? { setFlags } : {}),
    });
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}

function clocksOf(c: Campaign): CampaignClock[] {
  c.clocks ??= [];
  return c.clocks;
}

export function clockMode(ck: CampaignClock): ClockMode {
  return ck.mode === 'progress' ? 'progress' : 'countdown';
}

export function clockCurrent(ck: CampaignClock): number {
  if (clockMode(ck) === 'progress') {
    const raw = ck.current ?? (ck.total - ck.remaining);
    return clamp(Math.trunc(raw), 0, ck.total);
  }
  return clamp(Math.trunc(ck.total - ck.remaining), 0, ck.total);
}

export function activeClocks(c: Campaign): CampaignClock[] {
  return (c.clocks ?? []).filter((ck) => ck.closed !== true);
}

export function findClock(c: Campaign, query: number | string): CampaignClock | undefined {
  const list = c.clocks ?? [];
  if (typeof query === 'number') return list.find((ck) => ck.id === query);
  const trimmed = query.trim();
  if (trimmed.length === 0) return undefined;
  const numMatch = /^#?(\d+)$/.exec(trimmed);
  if (numMatch !== null) {
    const byId = list.find((ck) => ck.id === Number(numMatch[1]));
    if (byId !== undefined) return byId;
  }
  const lower = trimmed.toLowerCase();
  return list.find((ck) => ck.key !== undefined && ck.key.toLowerCase() === lower && ck.closed !== true)
    ?? list.find((ck) => ck.key !== undefined && ck.key.toLowerCase() === lower)
    ?? list.find((ck) => ck.name.toLowerCase() === lower && ck.closed !== true)
    ?? list.find((ck) => ck.name.toLowerCase() === lower);
}

export interface AddClockInput {
  key?: string;
  name: string;
  effect: string;
  ticks?: number;
  mode?: ClockMode;
  initial?: number;
  cadence?: ClockCadence;
  repeat?: boolean;
  milestones?: ClockMilestone[];
  setFlags?: string[];
  notes?: string;
}

export function addClock(c: Campaign, input: AddClockInput, now = Date.now()): CampaignClock {
  const key = input.key?.trim();
  const name = input.name.trim().slice(0, MAX_NAME);
  if (name.length === 0) throw new Error('时钟名称（name）不能为空');
  const effect = input.effect.trim().slice(0, MAX_EFFECT);
  if (effect.length === 0) throw new Error('时钟到期效果（effect）不能为空');
  const mode: ClockMode = input.mode ?? 'countdown';
  if (!CLOCK_MODES.includes(mode)) {
    throw new Error(`未知时钟模式 mode: ${String(mode)}（可用：${CLOCK_MODES.join('/')}）`);
  }
  const cadence = input.cadence ?? (mode === 'progress' ? 'manual' : 'long_rest');
  if (!CLOCK_CADENCES.includes(cadence)) {
    throw new Error(`未知时钟节奏 cadence: ${String(cadence)}（可用：${CLOCK_CADENCES.join('/')}）`);
  }
  const total = input.ticks === undefined ? 1 : Math.trunc(input.ticks);
  if (!Number.isFinite(total) || total < 1 || total > MAX_TICKS) {
    throw new Error(`时钟刻度 ticks 必须为 1-${MAX_TICKS} 的整数`);
  }
  if (input.initial !== undefined) {
    const initVal = Math.trunc(input.initial);
    if (!Number.isFinite(initVal) || initVal < 0 || initVal > total) {
      throw new Error(`时钟初始值 initial 必须为 0-${total} 的整数`);
    }
  }
  const milestones = normalizeMilestones(input.milestones, total);
  const setFlags = dedupeFlags(input.setFlags);
  const notes = input.notes?.trim().slice(0, MAX_NOTES);

  const active = activeClocks(c);
  const existingByKey = key
    ? active.find((ck) => ck.key !== undefined && ck.key.toLowerCase() === key.toLowerCase())
    : undefined;
  const existing = existingByKey ?? active.find((ck) => ck.name.toLowerCase() === name.toLowerCase());
  if (existing !== undefined) {
    const progressText = clockMode(existing) === 'progress'
      ? `进度 ${clockCurrent(existing)}/${existing.total}`
      : `剩 ${existing.remaining}/${existing.total}`;
    throw new Error(`已有同名/同键进行中时钟 #${existing.id}「${existing.name}」（${progressText}）；如需替换请先 remove 再 add`);
  }
  if (active.length >= MAX_ACTIVE_CLOCKS) {
    throw new Error(`进行中的世界时钟已达上限 ${MAX_ACTIVE_CLOCKS} 条，请先清理已不需要的时钟`);
  }

  const list = clocksOf(c);
  const initialProgress = mode === 'progress' ? clamp(Math.trunc(input.initial ?? 0), 0, total) : undefined;
  const remaining = mode === 'progress'
    ? total - initialProgress!
    : clamp(Math.trunc(input.initial ?? total), 0, total);

  const clock: CampaignClock = {
    id: (list.at(-1)?.id ?? 0) + 1,
    ...(key ? { key } : {}),
    name,
    effect,
    ...(mode === 'progress' ? { mode: 'progress' } : {}),
    cadence,
    remaining,
    ...(mode === 'progress' ? { current: initialProgress } : {}),
    total,
    ...(input.repeat === true ? { repeat: true } : {}),
    ...(milestones !== undefined ? { milestones } : {}),
    ...(setFlags.length > 0 ? { setFlags } : {}),
    ...(notes ? { notes } : {}),
    at: now,
  };
  list.push(clock);
  if (key && c.removedClockKeys !== undefined) {
    const lowerKey = key.toLowerCase();
    c.removedClockKeys = c.removedClockKeys.filter((k) => k.toLowerCase() !== lowerKey);
    if (c.removedClockKeys.length === 0) delete c.removedClockKeys;
  }
  const posText = mode === 'progress' ? `进度 ${clockCurrent(clock)}/${clock.total}` : `${clock.remaining}/${clock.total}`;
  recordClockLog(c, `登记世界时钟 #${clock.id}「${clock.name}」（${posText}，${CADENCE_NAMES[clock.cadence]}${clock.repeat === true ? '·循环' : ''}）`);
  return clock;
}

/**
 * 幂等将模组/改编层声明的 `adv.clocks` 同步进团档 `c.clocks`。
 * 已存在同 `key` 或同名时钟时绝不覆盖进度与触发记录，仅补齐缺失的 `key`/`milestones`/`setFlags`/`notes`。
 */
export function syncAdventureClocks(c: Campaign, adv: Adventure, now = Date.now()): CampaignClock[] {
  const defs: readonly AdventureClockDef[] | undefined = adv.clocks;
  if (defs === undefined || defs.length === 0) return [];
  const list = clocksOf(c);
  const removedKeys = new Set((c.removedClockKeys ?? []).map((k) => k.trim().toLowerCase()));
  const added: CampaignClock[] = [];

  for (const def of defs) {
    const idLower = def.id.trim().toLowerCase();
    if (removedKeys.has(idLower)) continue;
    const nameLower = def.name.trim().toLowerCase();
    const existing = list.find((ck) => ck.key !== undefined && ck.key.toLowerCase() === idLower)
      ?? list.find((ck) => ck.name.toLowerCase() === nameLower);

    if (existing !== undefined) {
      if (existing.key === undefined) existing.key = def.id;
      if ((existing.milestones === undefined || existing.milestones.length === 0) && def.milestones !== undefined && def.milestones.length > 0) {
        existing.milestones = def.milestones.map((m) => ({
          at: m.at,
          text: m.text,
          ...(m.setFlags !== undefined && m.setFlags.length > 0 ? { setFlags: [...m.setFlags] } : {}),
        }));
      }
      if ((existing.setFlags === undefined || existing.setFlags.length === 0) && def.setFlags !== undefined && def.setFlags.length > 0) {
        existing.setFlags = dedupeFlags(def.setFlags);
      }
      if (existing.notes === undefined && def.notes !== undefined && def.notes.trim().length > 0) {
        existing.notes = def.notes.trim().slice(0, MAX_NOTES);
      }
      continue;
    }

    const mode: ClockMode = def.mode ?? 'countdown';
    const cadence: ClockCadence = def.cadence ?? (mode === 'progress' ? 'manual' : 'long_rest');
    const total = Math.max(1, Math.trunc(def.total));
    const initialProgress = mode === 'progress' ? clamp(Math.trunc(def.initial ?? 0), 0, total) : undefined;
    const remaining = mode === 'progress'
      ? total - initialProgress!
      : clamp(Math.trunc(def.initial ?? total), 0, total);
    const milestones = def.milestones !== undefined && def.milestones.length > 0
      ? normalizeMilestones(def.milestones, total)
      : undefined;
    const setFlags = dedupeFlags(def.setFlags);
    const notes = def.notes?.trim().slice(0, MAX_NOTES);

    const created: CampaignClock = {
      id: (list.at(-1)?.id ?? 0) + 1,
      key: def.id,
      name: def.name.trim().slice(0, MAX_NAME),
      effect: def.effect.trim().slice(0, MAX_EFFECT),
      ...(mode === 'progress' ? { mode: 'progress' } : {}),
      cadence,
      remaining,
      ...(mode === 'progress' ? { current: initialProgress } : {}),
      total,
      ...(def.repeat === true ? { repeat: true } : {}),
      ...(milestones !== undefined ? { milestones } : {}),
      ...(setFlags.length > 0 ? { setFlags } : {}),
      ...(notes ? { notes } : {}),
      at: now,
    };
    list.push(created);
    added.push(created);
  }

  return added;
}

export function formatClock(ck: CampaignClock): string {
  const mode = clockMode(ck);
  const flags = [
    mode === 'progress' ? CLOCK_MODE_NAMES.progress : '',
    CADENCE_NAMES[ck.cadence],
    ck.repeat === true ? '循环' : '一次性',
    ck.triggeredCount !== undefined && ck.triggeredCount > 0 ? `已触发${ck.triggeredCount}次` : '',
    ck.closed === true ? '已结束' : '',
  ].filter(Boolean).join('·');

  const keyTag = ck.key ? `[${ck.key}]` : '';
  const stateText = mode === 'progress'
    ? (ck.closed === true ? `已满 ${clockCurrent(ck)}/${ck.total}` : `进度 ${clockCurrent(ck)}/${ck.total}`)
    : (ck.closed === true ? '已结束' : `剩 ${ck.remaining}/${ck.total}`);

  let milestoneHint = '';
  if (mode === 'progress' && ck.milestones !== undefined && ck.milestones.length > 0 && ck.closed !== true) {
    const cur = clockCurrent(ck);
    const reached = new Set(ck.reachedMilestones ?? []);
    const nextMs = ck.milestones.find((m) => m.at > cur && !reached.has(m.at));
    if (nextMs !== undefined) milestoneHint = `［下一里程碑 @${nextMs.at}：${nextMs.text}］`;
  }
  const notesHint = ck.notes ? `（备注：${ck.notes}）` : '';

  return `#${ck.id}${keyTag}「${ck.name}」${stateText}（${flags}）→ ${ck.effect}${milestoneHint}${notesHint}`;
}

export interface ClockTickResult {
  clock: CampaignClock;
  triggers: number;
  milestones: ClockMilestone[];
  setFlags: string[];
  lines: string[];
}

function collectCrossedMilestones(
  ck: CampaignClock,
  prev: number,
  next: number,
): { fresh: ClockMilestone[]; skipped: ClockMilestone[] } {
  if (ck.milestones === undefined || ck.milestones.length === 0 || next <= prev) {
    return { fresh: [], skipped: [] };
  }
  const reached = new Set(ck.reachedMilestones ?? []);
  const fresh: ClockMilestone[] = [];
  const skipped: ClockMilestone[] = [];
  const sorted = [...ck.milestones].sort((a, b) => a.at - b.at);

  for (const ms of sorted) {
    if (prev < ms.at && ms.at <= next) {
      if (reached.has(ms.at)) {
        skipped.push(ms);
      } else {
        reached.add(ms.at);
        fresh.push(ms);
      }
    }
  }
  if (fresh.length > 0) {
    ck.reachedMilestones = [...reached].sort((a, b) => a - b);
  }
  return { fresh, skipped };
}

function appendUniqueFlags(target: string[], incoming: readonly string[] | undefined): void {
  if (incoming === undefined) return;
  for (const f of incoming) {
    const id = f.trim();
    if (id.length > 0 && !target.includes(id)) target.push(id);
  }
}

export function tickClock(c: Campaign, idOrName: number | string, steps = 1, now = Date.now()): ClockTickResult {
  const ck = findClock(c, idOrName);
  if (ck === undefined) {
    const names = activeClocks(c).map((x) => `#${x.id}「${x.name}」`).join('、') || '（无）';
    throw new Error(`找不到世界时钟「${String(idOrName)}」。进行中：${names}`);
  }
  const n = Math.trunc(steps);
  if (!Number.isFinite(n) || n === 0 || Math.abs(n) > MAX_TICKS) {
    throw new Error(`推进/回退步数 steps 必须为非零整数（范围 -${MAX_TICKS}..${MAX_TICKS}）`);
  }
  if (ck.closed === true && n > 0) {
    throw new Error(`时钟 #${ck.id}「${ck.name}」已经结束`);
  }

  const mode = clockMode(ck);
  const freshMilestones: ClockMilestone[] = [];
  const skippedMilestones: ClockMilestone[] = [];
  const setFlags: string[] = [];
  const lines: string[] = [];
  let triggers = 0;

  if (mode === 'progress') {
    let cur = clockCurrent(ck);
    if (n < 0) {
      const next = clamp(cur + n, 0, ck.total);
      const delta = cur - next;
      ck.current = next;
      ck.remaining = ck.total - next;
      if (ck.closed === true && next < ck.total) delete ck.closed;
      const reachedNote = (ck.reachedMilestones?.length ?? 0) > 0 ? '（已触发里程碑记录保留，不重复结算）' : '';
      lines.push(`#${ck.id}「${ck.name}」回退 ${delta} 格，当前进度 ${next}/${ck.total}${reachedNote}。`);
      if (delta > 0) recordClockLog(c, `世界时钟回退：#${ck.id}「${ck.name}」${cur}→${next}/${ck.total}`);
      return { clock: ck, triggers: 0, milestones: [], setFlags: [], lines };
    }

    const startCur = cur;
    let left = n;
    while (left > 0 && ck.closed !== true) {
      const needed = ck.total - cur;
      if (left >= needed) {
        const prev = cur;
        const next = ck.total;
        const crossed = collectCrossedMilestones(ck, prev, next);
        freshMilestones.push(...crossed.fresh);
        skippedMilestones.push(...crossed.skipped);
        for (const ms of crossed.fresh) appendUniqueFlags(setFlags, ms.setFlags);
        appendUniqueFlags(setFlags, ck.setFlags);

        left -= needed;
        triggers++;
        ck.triggeredCount = (ck.triggeredCount ?? 0) + 1;
        ck.at = now;
        if (ck.repeat === true) {
          cur = 0;
          ck.current = 0;
          ck.remaining = ck.total;
          delete ck.reachedMilestones;
        } else {
          cur = ck.total;
          ck.current = ck.total;
          ck.remaining = 0;
          ck.closed = true;
        }
      } else {
        const prev = cur;
        const next = cur + left;
        const crossed = collectCrossedMilestones(ck, prev, next);
        freshMilestones.push(...crossed.fresh);
        skippedMilestones.push(...crossed.skipped);
        for (const ms of crossed.fresh) appendUniqueFlags(setFlags, ms.setFlags);
        cur = next;
        ck.current = cur;
        ck.remaining = ck.total - cur;
        left = 0;
      }
    }

    if (triggers > 0) {
      const repeatNote = ck.repeat === true ? `（自动重置 ${clockCurrent(ck)}/${ck.total}）` : '（一次性时钟已关闭）';
      const timesNote = triggers > 1 ? ` ×${triggers}` : '';
      lines.push(`#${ck.id}「${ck.name}」进度满格触发${timesNote}${repeatNote}：${ck.effect}`);
      recordClockLog(c, `世界时钟触发：#${ck.id}「${ck.name}」`);
    } else {
      lines.push(`#${ck.id}「${ck.name}」推进 ${n} 格，当前进度 ${startCur} → ${clockCurrent(ck)}/${ck.total}。`);
    }
    for (const ms of freshMilestones) {
      const flagSuffix = ms.setFlags?.length ? `（设置 flag：${ms.setFlags.join('、')}）` : '';
      lines.push(`  ↳ 里程碑 @${ms.at}/${ck.total}：${ms.text}${flagSuffix}`);
    }
    if (skippedMilestones.length > 0) {
      lines.push(`  ↳ 注：刻度 ${skippedMilestones.map((m) => m.at).join('、')} 里程碑此前已触发过，未重复触发。`);
    }
    return { clock: ck, triggers, milestones: freshMilestones, setFlags, lines };
  }

  // countdown 模式（100% 向下兼容旧行为 + 支持负 steps 推回）
  if (n < 0) {
    const prev = ck.remaining;
    const next = clamp(prev + Math.abs(n), 0, ck.total);
    const delta = next - prev;
    ck.remaining = next;
    if (ck.closed === true && next > 0) delete ck.closed;
    lines.push(`#${ck.id}「${ck.name}」推回 ${delta} 格，剩余 ${ck.remaining}/${ck.total}。`);
    if (delta > 0) recordClockLog(c, `世界时钟推回：#${ck.id}「${ck.name}」剩 ${prev}→${next}/${ck.total}`);
    return { clock: ck, triggers: 0, milestones: [], setFlags: [], lines };
  }

  let left = n;
  while (left > 0 && ck.closed !== true) {
    if (left >= ck.remaining) {
      const prevElapsed = ck.total - ck.remaining;
      const crossed = collectCrossedMilestones(ck, prevElapsed, ck.total);
      freshMilestones.push(...crossed.fresh);
      skippedMilestones.push(...crossed.skipped);
      for (const ms of crossed.fresh) appendUniqueFlags(setFlags, ms.setFlags);
      appendUniqueFlags(setFlags, ck.setFlags);

      left -= ck.remaining;
      triggers++;
      ck.triggeredCount = (ck.triggeredCount ?? 0) + 1;
      ck.at = now;
      if (ck.repeat === true) {
        ck.remaining = ck.total;
        delete ck.reachedMilestones;
      } else {
        ck.remaining = 0;
        ck.closed = true;
      }
    } else {
      const prevElapsed = ck.total - ck.remaining;
      ck.remaining -= left;
      const nextElapsed = ck.total - ck.remaining;
      const crossed = collectCrossedMilestones(ck, prevElapsed, nextElapsed);
      freshMilestones.push(...crossed.fresh);
      skippedMilestones.push(...crossed.skipped);
      for (const ms of crossed.fresh) appendUniqueFlags(setFlags, ms.setFlags);
      left = 0;
    }
  }

  if (triggers > 0) {
    const repeatNote = ck.repeat === true ? `（自动重置 ${ck.remaining}/${ck.total}）` : '（一次性时钟已关闭）';
    const timesNote = triggers > 1 ? ` ×${triggers}` : '';
    const line = `#${ck.id}「${ck.name}」到期触发${timesNote}${repeatNote}：${ck.effect}`;
    lines.push(line);
    recordClockLog(c, `世界时钟触发：#${ck.id}「${ck.name}」`);
  } else {
    lines.push(`#${ck.id}「${ck.name}」推进 ${n} 格，剩余 ${ck.remaining}/${ck.total}。`);
  }
  for (const ms of freshMilestones) {
    const flagSuffix = ms.setFlags?.length ? `（设置 flag：${ms.setFlags.join('、')}）` : '';
    lines.push(`  ↳ 里程碑 @${ms.at}/${ck.total}：${ms.text}${flagSuffix}`);
  }
  if (skippedMilestones.length > 0) {
    lines.push(`  ↳ 注：刻度 ${skippedMilestones.map((m) => m.at).join('、')} 里程碑此前已触发过，未重复触发。`);
  }
  return { clock: ck, triggers, milestones: freshMilestones, setFlags, lines };
}

/**
 * 直接将时钟刻度设为指定数值（安全夹紧在 `[0, total]`）：
 * - progress 模式：设置 `current`（向前跨越自动按区间判定里程碑并触发，向后回退保留已触发记录）；
 * - countdown 模式：设置 `remaining`（减少时按前进结算，增加时按推回结算）。
 */
export function setClockValue(c: Campaign, idOrName: number | string, value: number, now = Date.now()): ClockTickResult {
  const ck = findClock(c, idOrName);
  if (ck === undefined) {
    const names = activeClocks(c).map((x) => `#${x.id}「${x.name}」`).join('、') || '（无）';
    throw new Error(`找不到世界时钟「${String(idOrName)}」。进行中：${names}`);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`目标刻度 value 必须是数字（收到 ${String(value)}）`);
  }
  const target = clamp(Math.trunc(value), 0, ck.total);
  const mode = clockMode(ck);

  if (mode === 'progress') {
    const cur = clockCurrent(ck);
    const delta = target - cur;
    if (delta === 0) {
      return {
        clock: ck,
        triggers: 0,
        milestones: [],
        setFlags: [],
        lines: [`#${ck.id}「${ck.name}」当前进度已是 ${cur}/${ck.total}。`],
      };
    }
    return tickClock(c, ck.id, delta, now);
  }

  const delta = ck.remaining - target;
  if (delta === 0) {
    return {
      clock: ck,
      triggers: 0,
      milestones: [],
      setFlags: [],
      lines: [`#${ck.id}「${ck.name}」当前剩余已是 ${ck.remaining}/${ck.total}。`],
    };
  }
  return tickClock(c, ck.id, delta, now);
}

export function removeClock(c: Campaign, idOrName: number | string): CampaignClock {
  const ck = findClock(c, idOrName);
  if (ck === undefined) throw new Error(`找不到世界时钟「${String(idOrName)}」`);
  c.clocks = (c.clocks ?? []).filter((x) => x.id !== ck.id);
  if (c.clocks.length === 0) delete c.clocks;
  if (ck.key !== undefined && ck.key.trim().length > 0) {
    const key = ck.key.trim();
    const list = (c.removedClockKeys ??= []);
    if (!list.some((k) => k.toLowerCase() === key.toLowerCase())) {
      list.push(key);
    }
  }
  recordClockLog(c, `移除世界时钟 #${ck.id}「${ck.name}」`);
  return ck;
}

export interface RestClockResult {
  triggered: Array<{ clock: CampaignClock; triggerNumber: number }>;
  milestones: Array<{ clock: CampaignClock; milestone: ClockMilestone }>;
  setFlags: string[];
  remaining: CampaignClock[];
  lines: string[];
}

/** 在短休/长休结算时自动推进匹配节奏的时钟，返回 DM 私有提醒行、里程碑与待落盘 flag */
export function advanceClocksOnRest(c: Campaign, kind: 'short' | 'long', now = Date.now()): RestClockResult {
  const active = activeClocks(c);
  if (active.length === 0) return { triggered: [], milestones: [], setFlags: [], remaining: [], lines: [] };

  const triggered: Array<{ clock: CampaignClock; triggerNumber: number }> = [];
  const milestones: Array<{ clock: CampaignClock; milestone: ClockMilestone }> = [];
  const setFlags: string[] = [];

  for (const ck of active) {
    const matches = kind === 'long'
      ? (ck.cadence === 'long_rest' || ck.cadence === 'any_rest')
      : (ck.cadence === 'short_rest' || ck.cadence === 'any_rest');
    if (!matches) continue;

    if (clockMode(ck) === 'progress') {
      const prev = clockCurrent(ck);
      const next = Math.min(ck.total, prev + 1);
      const crossed = collectCrossedMilestones(ck, prev, next);
      for (const ms of crossed.fresh) {
        milestones.push({ clock: ck, milestone: ms });
        appendUniqueFlags(setFlags, ms.setFlags);
      }
      if (next >= ck.total) {
        appendUniqueFlags(setFlags, ck.setFlags);
        ck.triggeredCount = (ck.triggeredCount ?? 0) + 1;
        ck.at = now;
        if (ck.repeat === true) {
          ck.current = 0;
          ck.remaining = ck.total;
          delete ck.reachedMilestones;
        } else {
          ck.current = ck.total;
          ck.remaining = 0;
          ck.closed = true;
        }
        triggered.push({ clock: ck, triggerNumber: ck.triggeredCount });
        recordClockLog(c, `世界时钟触发：#${ck.id}「${ck.name}」`);
      } else {
        ck.current = next;
        ck.remaining = ck.total - next;
      }
      continue;
    }

    const prevElapsed = ck.total - ck.remaining;
    ck.remaining -= 1;
    const nextElapsed = ck.total - Math.max(0, ck.remaining);
    const crossed = collectCrossedMilestones(ck, prevElapsed, nextElapsed);
    for (const ms of crossed.fresh) {
      milestones.push({ clock: ck, milestone: ms });
      appendUniqueFlags(setFlags, ms.setFlags);
    }
    if (ck.remaining <= 0) {
      appendUniqueFlags(setFlags, ck.setFlags);
      ck.triggeredCount = (ck.triggeredCount ?? 0) + 1;
      ck.at = now;
      if (ck.repeat === true) {
        ck.remaining = ck.total;
        delete ck.reachedMilestones;
      } else {
        ck.remaining = 0;
        ck.closed = true;
      }
      triggered.push({ clock: ck, triggerNumber: ck.triggeredCount });
      recordClockLog(c, `世界时钟触发：#${ck.id}「${ck.name}」`);
    }
  }

  const remaining = activeClocks(c);
  const lines: string[] = [];
  if (milestones.length > 0) {
    lines.push('【DM · 战略时钟里程碑触发（仅 DM 可见，勿剧透未见部分）】');
    for (const { clock, milestone } of milestones) {
      lines.push(`- #${clock.id}「${clock.name}」[@${milestone.at}/${clock.total}]：${milestone.text}`);
    }
  }
  if (triggered.length > 0) {
    lines.push('【DM · 世界时钟到期（仅 DM 可见，勿剧透未见部分；按场上可察征兆与实际规则结算）】');
    for (const { clock, triggerNumber } of triggered) {
      const resetState = clockMode(clock) === 'progress'
        ? `${clockCurrent(clock)}/${clock.total}`
        : `${clock.remaining}/${clock.total}`;
      const resetNote = clock.repeat === true ? `，循环重置 ${resetState}` : '，一次性已结';
      lines.push(`- #${clock.id}「${clock.name}」（第 ${triggerNumber} 次触发${resetNote}）：${clock.effect}`);
    }
  }
  if (remaining.length > 0) {
    const summary = remaining.map((ck) => (
      clockMode(ck) === 'progress'
        ? `#${ck.id}「${ck.name}」进度 ${clockCurrent(ck)}/${ck.total}(${CADENCE_NAMES[ck.cadence]})`
        : `#${ck.id}「${ck.name}」剩 ${ck.remaining}/${ck.total}(${CADENCE_NAMES[ck.cadence]})`
    )).join('；');
    lines.push(`【DM · 进行中的世界时钟】${summary}`);
  }
  return { triggered, milestones, setFlags, remaining, lines };
}

/** 供 summarize() / dnd_prepare 使用的紧凑时钟摘录（绝不进入 playerStatus） */
export function clockSummaryLines(c: Campaign, verbose = false): string[] {
  const active = activeClocks(c);
  if (active.length === 0) return [];
  if (verbose) {
    return ['【DM · 世界/派系时钟（dnd_clock）】', ...active.map((ck) => `- ${formatClock(ck)}`)];
  }
  return [
    `世界时钟（DM私有，休息自动结算）：${active.map((ck) => (
      clockMode(ck) === 'progress'
        ? `#${ck.id}「${ck.name}」进度${clockCurrent(ck)}/${ck.total}(${CADENCE_NAMES[ck.cadence]})`
        : `#${ck.id}「${ck.name}」${ck.remaining}/${ck.total}(${CADENCE_NAMES[ck.cadence]})`
    )).join('；')}`,
  ];
}
