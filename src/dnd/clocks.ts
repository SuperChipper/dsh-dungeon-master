/**
 * 世界 / 派系时钟（Campaign Clocks）：绑定短休、长休或手动推进的倒计时/循环事件。
 *
 * 设计原因：机关次日黎明重置、敌方派系趁休息换防/推进、按天计时的诅咒，若只写在 dnd_prepare 文本里，
 * 团况变化或上下文压缩后极易遗漏；放在团档中并随 dnd_rest 自动推进，在工具返回值直接提醒 DM，
 * 且天然随 dnd_undo 原子回滚，永不泄露给玩家视角（playerStatus）。
 */
import type { Campaign } from './campaign.ts';

function recordClockLog(c: Campaign, text: string): void {
  c.log.push(text);
  if (c.log.length > 30) c.log.splice(0, c.log.length - 30);
}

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
  /** 时钟名称，如「矿坑巡逻换防」「风道机关修复」 */
  name: string;
  /** 到期触发的效果/后果（仅 DM 可见） */
  effect: string;
  /** 哪种休息/操作推进刻度 */
  cadence: ClockCadence;
  /** 剩余刻度（>= 1；减至 0 触发） */
  remaining: number;
  /** 初始总刻度（循环时钟重置用） */
  total: number;
  /** 到期后自动重置 remaining = total；默认 false（一次性，触发后关闭） */
  repeat?: boolean;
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
const MAX_TICKS = 999;

function clocksOf(c: Campaign): CampaignClock[] {
  c.clocks ??= [];
  return c.clocks;
}

export function activeClocks(c: Campaign): CampaignClock[] {
  return (c.clocks ?? []).filter((ck) => ck.closed !== true);
}

export function findClock(c: Campaign, query: number | string): CampaignClock | undefined {
  const list = c.clocks ?? [];
  if (typeof query === 'number') return list.find((ck) => ck.id === query);
  const trimmed = query.trim();
  const numMatch = /^#?(\d+)$/.exec(trimmed);
  if (numMatch !== null) {
    const byId = list.find((ck) => ck.id === Number(numMatch[1]));
    if (byId !== undefined) return byId;
  }
  const lower = trimmed.toLowerCase();
  return list.find((ck) => ck.name.toLowerCase() === lower && ck.closed !== true)
    ?? list.find((ck) => ck.name.toLowerCase() === lower);
}

export interface AddClockInput {
  name: string;
  effect: string;
  ticks?: number;
  cadence?: ClockCadence;
  repeat?: boolean;
}

export function addClock(c: Campaign, input: AddClockInput, now = Date.now()): CampaignClock {
  const name = input.name.trim().slice(0, MAX_NAME);
  if (name.length === 0) throw new Error('时钟名称（name）不能为空');
  const effect = input.effect.trim().slice(0, MAX_EFFECT);
  if (effect.length === 0) throw new Error('时钟到期效果（effect）不能为空');
  const cadence = input.cadence ?? 'long_rest';
  if (!CLOCK_CADENCES.includes(cadence)) {
    throw new Error(`未知时钟节奏 cadence: ${String(cadence)}（可用：${CLOCK_CADENCES.join('/')}）`);
  }
  const total = input.ticks === undefined ? 1 : Math.trunc(input.ticks);
  if (!Number.isFinite(total) || total < 1 || total > MAX_TICKS) {
    throw new Error(`时钟刻度 ticks 必须为 1-${MAX_TICKS} 的整数`);
  }
  const existing = activeClocks(c).find((ck) => ck.name.toLowerCase() === name.toLowerCase());
  if (existing !== undefined) {
    throw new Error(`已有同名进行中时钟 #${existing.id}「${existing.name}」（剩 ${existing.remaining}/${existing.total}）；如需替换请先 remove 再 add`);
  }
  if (activeClocks(c).length >= MAX_ACTIVE_CLOCKS) {
    throw new Error(`进行中的世界时钟已达上限 ${MAX_ACTIVE_CLOCKS} 条，请先清理已不需要的时钟`);
  }
  const list = clocksOf(c);
  const clock: CampaignClock = {
    id: (list.at(-1)?.id ?? 0) + 1,
    name,
    effect,
    cadence,
    remaining: total,
    total,
    ...(input.repeat === true ? { repeat: true } : {}),
    at: now,
  };
  list.push(clock);
  recordClockLog(c, `登记世界时钟 #${clock.id}「${clock.name}」（${clock.remaining}/${clock.total}，${CADENCE_NAMES[clock.cadence]}${clock.repeat === true ? '·循环' : ''}）`);
  return clock;
}

export function formatClock(ck: CampaignClock): string {
  const flags = [
    CADENCE_NAMES[ck.cadence],
    ck.repeat === true ? '循环' : '一次性',
    ck.triggeredCount !== undefined && ck.triggeredCount > 0 ? `已触发${ck.triggeredCount}次` : '',
    ck.closed === true ? '已结束' : '',
  ].filter(Boolean).join('·');
  return `#${ck.id}「${ck.name}」${ck.closed === true ? '已结束' : `剩 ${ck.remaining}/${ck.total}`}（${flags}）→ ${ck.effect}`;
}

export interface ClockTickResult {
  clock: CampaignClock;
  triggers: number;
  lines: string[];
}

export function tickClock(c: Campaign, idOrName: number | string, steps = 1, now = Date.now()): ClockTickResult {
  const ck = findClock(c, idOrName);
  if (ck === undefined) {
    const names = activeClocks(c).map((x) => `#${x.id}「${x.name}」`).join('、') || '（无）';
    throw new Error(`找不到世界时钟「${String(idOrName)}」。进行中：${names}`);
  }
  if (ck.closed === true) throw new Error(`时钟 #${ck.id}「${ck.name}」已经结束`);
  const n = Math.trunc(steps);
  if (!Number.isFinite(n) || n < 1 || n > MAX_TICKS) throw new Error(`推进步数 steps 必须为 1-${MAX_TICKS} 的整数`);

  let triggers = 0;
  let left = n;
  while (left > 0 && ck.closed !== true) {
    if (left >= ck.remaining) {
      left -= ck.remaining;
      triggers++;
      ck.triggeredCount = (ck.triggeredCount ?? 0) + 1;
      ck.at = now;
      if (ck.repeat === true) {
        ck.remaining = ck.total;
      } else {
        ck.remaining = 0;
        ck.closed = true;
      }
    } else {
      ck.remaining -= left;
      left = 0;
    }
  }

  const lines: string[] = [];
  if (triggers > 0) {
    const repeatNote = ck.repeat === true ? `（自动重置 ${ck.remaining}/${ck.total}）` : '（一次性时钟已关闭）';
    const timesNote = triggers > 1 ? ` ×${triggers}` : '';
    const line = `#${ck.id}「${ck.name}」到期触发${timesNote}${repeatNote}：${ck.effect}`;
    lines.push(line);
    recordClockLog(c, `世界时钟触发：#${ck.id}「${ck.name}」`);
  } else {
    lines.push(`#${ck.id}「${ck.name}」推进 ${n} 格，剩余 ${ck.remaining}/${ck.total}。`);
  }
  return { clock: ck, triggers, lines };
}

export function removeClock(c: Campaign, idOrName: number | string): CampaignClock {
  const ck = findClock(c, idOrName);
  if (ck === undefined) throw new Error(`找不到世界时钟「${String(idOrName)}」`);
  c.clocks = (c.clocks ?? []).filter((x) => x.id !== ck.id);
  if (c.clocks.length === 0) delete c.clocks;
  recordClockLog(c, `移除世界时钟 #${ck.id}「${ck.name}」`);
  return ck;
}

export interface RestClockResult {
  triggered: Array<{ clock: CampaignClock; triggerNumber: number }>;
  remaining: CampaignClock[];
  lines: string[];
}

/** 在短休/长休结算时自动推进匹配节奏的时钟，返回 DM 私有提醒行 */
export function advanceClocksOnRest(c: Campaign, kind: 'short' | 'long', now = Date.now()): RestClockResult {
  const active = activeClocks(c);
  if (active.length === 0) return { triggered: [], remaining: [], lines: [] };

  const triggered: Array<{ clock: CampaignClock; triggerNumber: number }> = [];
  for (const ck of active) {
    const matches = kind === 'long'
      ? (ck.cadence === 'long_rest' || ck.cadence === 'any_rest')
      : (ck.cadence === 'short_rest' || ck.cadence === 'any_rest');
    if (!matches) continue;
    ck.remaining -= 1;
    if (ck.remaining <= 0) {
      ck.triggeredCount = (ck.triggeredCount ?? 0) + 1;
      ck.at = now;
      if (ck.repeat === true) {
        ck.remaining = ck.total;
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
  if (triggered.length > 0) {
    lines.push('【DM · 世界时钟到期（仅 DM 可见，勿剧透未见部分；按场上可察征兆与实际规则结算）】');
    for (const { clock, triggerNumber } of triggered) {
      const resetNote = clock.repeat === true ? `，循环重置 ${clock.remaining}/${clock.total}` : '，一次性已结';
      lines.push(`- #${clock.id}「${clock.name}」（第 ${triggerNumber} 次触发${resetNote}）：${clock.effect}`);
    }
  }
  if (remaining.length > 0) {
    lines.push(`【DM · 进行中的世界时钟】${remaining.map((ck) => `#${ck.id}「${ck.name}」剩 ${ck.remaining}/${ck.total}(${CADENCE_NAMES[ck.cadence]})`).join('；')}`);
  }
  return { triggered, remaining, lines };
}

/** 供 summarize() / dnd_prepare 使用的紧凑时钟摘录（绝不进入 playerStatus） */
export function clockSummaryLines(c: Campaign, verbose = false): string[] {
  const active = activeClocks(c);
  if (active.length === 0) return [];
  if (verbose) {
    return ['【DM · 世界/派系时钟（dnd_clock）】', ...active.map((ck) => `- ${formatClock(ck)}`)];
  }
  return [
    `世界时钟（DM私有，休息自动结算）：${active.map((ck) => `#${ck.id}「${ck.name}」${ck.remaining}/${ck.total}(${CADENCE_NAMES[ck.cadence]})`).join('；')}`,
  ];
}
