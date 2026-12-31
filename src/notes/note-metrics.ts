/** 笔记注入、评分与静音账本。内存聚合，每分钟和插件卸载时写盘。 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { NoteJudgeConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { writeJsonAtomic } from '../shared/atomic-fs.ts';
import { qqbotNotesMetricsPath } from '../shared/paths.ts';
import { shouldMute } from '../features/note-judge.ts';
import { recordUsage, renderUsage, type UsageDays, type UsageEvent } from '../features/note-usage.ts';

interface EntryStats {
  file: string;
  heading: string;
  injected: number;
  strengthSum: number;
  firstAt: number;
  lastAt: number;
  via: Record<string, number>;
  /** 被模型评过相关性的次数；没评过时缺省（旧账本没有这三个字段） */
  judged?: number;
  /** 相关分累计，每次 0-1 */
  relevanceSum?: number;
  /** 被静音的时刻：之后不再自动注入，主动检索不受影响 */
  mutedAt?: number;
  /** 主人手动静音的：不受打分开关和阈值影响，只能手动解除 */
  mutedManually?: boolean;
}

export type NoteStatRow = EntryStats & { avgStrength: number; avgRelevance?: number };

/** 只读判断。手动静音只由主人解除，自动静音在文件修订后失效。 */
export function noteMuteStatus(
  metrics: Pick<NoteMetricsStore, 'mutedManually' | 'mutedAt'> | undefined,
  judge: Pick<NoteJudgeConfig, 'enabled' | 'muteBelow'> | undefined,
  root: string, file: string, heading: string,
): 'active' | 'muted' | 'expired' {
  if (!metrics) return 'active';
  if (metrics.mutedManually(file, heading)) return 'muted';
  if (judge?.enabled !== true || judge.muteBelow <= 0) return 'active';
  const mutedAt = metrics.mutedAt(file, heading);
  if (mutedAt === undefined) return 'active';
  try {
    if (statSync(join(root, file)).mtimeMs > mutedAt) return 'expired';
  } catch {
    // 索引可能滞后于文件删除。无法确认修订时继续静音。
  }
  return 'muted';
}

export interface MetricsFile {
  version: 1;
  updatedAt: number;
  /** 按天汇总，看总量趋势用；明细在 entries */
  days: Record<string, { injections: number; distinct: number }>;
  entries: Record<string, EntryStats>;
  /** 仅主人私聊，独立于旧的全局注入榜和评分。 */
  usage?: UsageDays;
}

const FLUSH_INTERVAL_MS = 60_000;

export function metricsPath(): string {
  return qqbotNotesMetricsPath();
}

function dayKey(now: number): string {
  const d = new Date(now);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 命中来源：显式触发词优先，其余两个以上同时成立时按优先级记 */
function viaOf(hit: { triggeredBy?: readonly string[]; exact?: unknown; similarity?: unknown; operationMatches?: readonly string[] }): string {
  if (hit.operationMatches?.length) return 'operation';
  if (hit.triggeredBy !== undefined && hit.triggeredBy.length > 0) return 'trigger';
  if (hit.exact !== undefined) return 'exact';
  if (hit.similarity !== undefined) return 'semantic';
  return 'bm25';
}

export class NoteMetricsStore {
  private readonly path: string;
  private readonly logger: Logger | undefined;
  private data: MetricsFile;
  private dirty = false;
  private timer: NodeJS.Timeout | undefined;

  public constructor(path = metricsPath(), logger?: Logger) {
    this.path = path;
    this.logger = logger;
    this.data = this.load();
    this.timer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
    // 后台账本不该拖住宿主退出
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  private load(): MetricsFile {
    try {
      if (existsSync(this.path)) {
        const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<MetricsFile>;
        if (parsed.version === 1 && parsed.entries !== undefined) {
          return { version: 1, updatedAt: parsed.updatedAt ?? 0, days: parsed.days ?? {}, entries: parsed.entries,
            ...(parsed.usage ? { usage: parsed.usage } : {}) };
        }
      }
    } catch (err) {
      this.logger?.warn(`im-qqbot: 笔记账本读取失败，从空账本开始: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { version: 1, updatedAt: 0, days: {}, entries: {} };
  }

  recordOwnerUsage(owner: string, event: UsageEvent, now = Date.now()): void {
    try {
      recordUsage(this.data.usage ??= {}, dayKey(now), owner, event);
      this.data.updatedAt = now;
      this.dirty = true;
    } catch {
      this.logger?.warn('im-qqbot: 笔记观测失败，跳过本次统计');
    }
  }

  usageReport(owner: string, view: 'search' | 'types', visible: UsageEvent['hits'], limit: number, now = Date.now()): string {
    return renderUsage(this.data.usage ?? {}, dayKey(now), owner, view, visible, limit);
  }

  /** 一轮注入结束后调用；hits 是按最终顺序排好的、真正进了提示词的那几段 */
  public recordInjection(hits: readonly {
    file: string;
    heading: string;
    score: number;
    triggeredBy?: readonly string[];
    exact?: unknown;
    similarity?: unknown;
  }[]): void {
    if (hits.length === 0) return;
    const now = Date.now();
    const top = Math.max(...hits.map((hit) => hit.score), 1e-9);
    const day = dayKey(now);
    const bucket = this.data.days[day] ?? { injections: 0, distinct: 0 };
    const seenToday = new Set<string>();

    for (const hit of hits) {
      const key = `${hit.file}::${hit.heading}`;
      const stat = this.data.entries[key] ?? {
        file: hit.file,
        heading: hit.heading,
        injected: 0,
        strengthSum: 0,
        firstAt: now,
        lastAt: now,
        via: {},
      };
      const via = viaOf(hit);
      stat.injected += 1;
      stat.strengthSum += hit.score / top;
      stat.lastAt = now;
      stat.via[via] = (stat.via[via] ?? 0) + 1;
      this.data.entries[key] = stat;
      bucket.injections += 1;
      seenToday.add(key);
    }
    // distinct 是当天出现过多少不同的段，用它比 injections 更能看出"是不是同一段反复霸榜"
    bucket.distinct = Math.max(bucket.distinct, uniqueCountForDay(this.data, day, seenToday));
    this.data.days[day] = bucket;
    this.data.updatedAt = now;
    this.dirty = true;
  }

  /**
   * 记下一轮打分。scores 与 items 一一对应（0-1）；返回这次新被静音的键。
   * 只更新已有注入记录的段：没注入过却有分数说明两边对不上，不该凭空建条目。
   */
  public recordJudgement(
    items: readonly { file: string; heading: string }[],
    scores: readonly number[],
    policy: { minSamples: number; muteBelow: number },
    now = Date.now(),
  ): string[] {
    const muted: string[] = [];
    items.forEach((item, index) => {
      const score = scores[index];
      const key = `${item.file}::${item.heading}`;
      const stat = this.data.entries[key];
      if (stat === undefined || score === undefined) return;
      stat.judged = (stat.judged ?? 0) + 1;
      stat.relevanceSum = (stat.relevanceSum ?? 0) + score;
      if (stat.mutedAt === undefined && shouldMute({ judged: stat.judged, relevanceSum: stat.relevanceSum }, policy)) {
        stat.mutedAt = now;
        muted.push(key);
      }
      this.dirty = true;
    });
    if (this.dirty) this.data.updatedAt = now;
    return muted;
  }

  /** 这段被静音的时刻；没静音返回 undefined */
  public mutedAt(file: string, heading: string): number | undefined {
    return this.data.entries[`${file}::${heading}`]?.mutedAt;
  }

  /** 是不是主人手动静音的 */
  public mutedManually(file: string, heading: string): boolean {
    return this.data.entries[`${file}::${heading}`]?.mutedManually === true;
  }

  /** 手动静音。没注入过的段也能静音，所以这里会建条目 */
  public mute(file: string, heading: string, now = Date.now()): void {
    const key = `${file}::${heading}`;
    const stat = this.data.entries[key] ?? { file, heading, injected: 0, strengthSum: 0, firstAt: now, lastAt: now, via: {} };
    stat.mutedAt = now;
    stat.mutedManually = true;
    this.data.entries[key] = stat;
    this.data.updatedAt = now;
    this.dirty = true;
  }

  /** 解除静音并清零分数：笔记内容改过了，旧分数评的不是现在这段 */
  public unmute(file: string, heading: string): void {
    const stat = this.data.entries[`${file}::${heading}`];
    if (stat === undefined || stat.mutedAt === undefined) return;
    delete stat.mutedAt;
    delete stat.mutedManually;
    delete stat.judged;
    delete stat.relevanceSum;
    this.dirty = true;
  }

  public flush(): void {
    if (!this.dirty) return;
    try {
      writeJsonAtomic(this.path, this.data, { indent: 2 });
      this.dirty = false;
    } catch (err) {
      this.logger?.warn(`im-qqbot: 笔记账本写入失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 汇总：给「哪些段注入最多、强度最高」这类问题一个现成入口 */
  public summary(limit = 20): NoteStatRow[] {
    return Object.values(this.data.entries)
      .map((stat) => ({
        ...stat,
        avgStrength: stat.injected === 0 ? 0 : stat.strengthSum / stat.injected,
        ...((stat.judged ?? 0) > 0 ? { avgRelevance: (stat.relevanceSum ?? 0) / stat.judged! } : {}),
      }))
      .sort((a, b) => b.injected - a.injected)
      .slice(0, limit);
  }

  public dispose(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.flush();
  }
}

/**
 * 当天不同段数：账本只存累计值，这里用「今天最后写入过的段」近似。
 *
 * 精确统计要按天存 key 集合，文件会膨胀；而这条指标只用来判断「同一段是不是霸榜」，
 * 用累计 entries 里 lastAt 落在今天的个数就够了。
 */
function uniqueCountForDay(data: MetricsFile, day: string, extra: ReadonlySet<string>): number {
  let count = 0;
  for (const [key, stat] of Object.entries(data.entries)) {
    if (dayKey(stat.lastAt) === day || extra.has(key)) count += 1;
  }
  return count;
}
