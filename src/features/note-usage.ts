/** 主人私聊近 30 个自然日的观测，和旧的全局评分、静音完全分开。 */
import { createHash } from 'node:crypto';
import type { NoteChunk } from '../notes/notes-store.ts';

export const SEARCH_PURPOSES = ['catalog', 'task', 'user', 'maintenance', 'unknown'] as const;
export type SearchPurpose = typeof SEARCH_PURPOSES[number];
const purposeLabels: Record<SearchPurpose, string> = {
  catalog: '目录查阅', task: '任务检索', user: '用户点查', maintenance: '维护查重', unknown: '未标明',
};
const kinds = ['方法论', '观察日记', '偏好约定', '历史素材', '事实及其他'] as const;
type Kind = typeof kinds[number];
type Target = Pick<NoteChunk, 'file' | 'heading' | 'meta'>;
type Counts = Partial<Record<SearchPurpose | 'auto', number>>;
interface DailyUsage {
  turns: number;
  withNotes: number;
  empty: number;
  calls: Counts;
  hits: Record<string, { kind: Kind; counts: Counts }>;
}
export type UsageDays = Record<string, Record<string, DailyUsage>>;
export type UsageEvent = { type: 'turn'; hits: readonly Target[] }
  | { type: 'search'; hits: readonly Target[]; purpose?: SearchPurpose };

// 分类按当时的小节属性和标题归组，不能把目录里的提炼版算成日记原文。
function noteKind(note: Target): Kind {
  if (note.meta?.inject === 'index') return '方法论';
  if (/(?:^|\/)(?:人类)?观察日记\.md$/u.test(note.file)) return '观察日记';
  if (note.meta?.inject === 'search-only' || /字幕摘录|存档路径|历史记录|新素材|逐集笔记/.test(note.heading)) return '历史素材';
  if (/偏好|约定|说话原则/.test(note.heading)) return '偏好约定';
  return '事实及其他';
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}
function noteId(note: Target): string { return digest(JSON.stringify([note.file, note.heading])); }
function cutoff(day: string): string {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - 29);
  return d.toISOString().slice(0, 10);
}
function add(counts: Counts, key: keyof Counts, n = 1): void { counts[key] = (counts[key] ?? 0) + n; }

export function recordUsage(days: UsageDays, day: string, owner: string, event: UsageEvent): void {
  if (!owner) return;
  const from = cutoff(day);
  for (const key of Object.keys(days)) if (key < from) delete days[key];
  const bucket = days[day] ??= {};
  const stats: DailyUsage = bucket[digest(owner)] ??= { turns: 0, withNotes: 0, empty: 0, calls: {}, hits: {} };
  let key: keyof Counts = 'auto';
  if (event.type === 'turn') {
    stats.turns++;
    if (event.hits.length) stats.withNotes++;
  } else {
    key = event.purpose && SEARCH_PURPOSES.includes(event.purpose) ? event.purpose : 'unknown';
    add(stats.calls, key);
    if (!event.hits.length) stats.empty++;
  }
  const seen = new Set<string>();
  for (const hit of event.hits) {
    const id = noteId(hit);
    if (seen.has(id)) continue;
    seen.add(id);
    const kind = noteKind(hit);
    const row = stats.hits[kind + ':' + id] ??= { kind, counts: {} };
    add(row.counts, key);
  }
}

function total(c: Counts): number { return SEARCH_PURPOSES.reduce((n, k) => n + (c[k] ?? 0), 0); }
function summary(c: Counts): string {
  return '注入 ' + (c.auto ?? 0) + ' · 目录 ' + (c.catalog ?? 0) + ' · 任务 ' + (c.task ?? 0)
    + ' · 点查 ' + (c.user ?? 0) + ' · 维护 ' + (c.maintenance ?? 0) + ' · 未标 ' + (c.unknown ?? 0);
}

export function renderUsage(days: UsageDays, day: string, owner: string, view: 'search' | 'types',
  visible: readonly Target[], limit: number): string {
  if (!owner) return '未设置主人，未启用私聊统计。';
  const names = new Map(visible.map(note => [noteId(note), note.heading]));
  const byNote = new Map<string, Counts>();
  const byKind = new Map<Kind, Counts>();
  const calls: Counts = {};
  let turns = 0, withNotes = 0, empty = 0;
  const from = cutoff(day), scope = digest(owner);
  for (const [date, bucket] of Object.entries(days)) {
    const stats = bucket[scope];
    if (date < from || date > day || !stats) continue;
    turns += stats.turns;
    withNotes += stats.withNotes;
    empty += stats.empty;
    for (const k of SEARCH_PURPOSES) add(calls, k, stats.calls[k] ?? 0);
    for (const [key, hit] of Object.entries(stats.hits)) {
      const id = key.split(':')[1]!;
      const row = byNote.get(id) ?? {};
      const group = byKind.get(hit.kind) ?? {};
      for (const k of ['auto', ...SEARCH_PURPOSES] as const) {
        add(row, k, hit.counts[k] ?? 0);
        add(group, k, hit.counts[k] ?? 0);
      }
      byNote.set(id, row);
      byKind.set(hit.kind, group);
    }
  }
  const lines = ['主人私聊 · 近30天（仅统计启用后）',
    '正常回合 ' + turns + ' · 有注入 ' + withNotes + ' · 无注入 ' + (turns - withNotes),
    '搜索 ' + total(calls) + ' 次 · 空查 ' + empty + ' 次',
    SEARCH_PURPOSES.map(k => purposeLabels[k] + ' ' + (calls[k] ?? 0)).join(' · ')];
  if (view === 'types') {
    lines.push('按类型粗分（按小节计）');
    for (const kind of kinds) lines.push(kind + '：' + summary(byKind.get(kind) ?? {}));
  }
  const count = (c: Counts) => view === 'types' ? (c.auto ?? 0) : total(c);
  const rows = [...byNote].filter(([id, c]) => names.has(id) && count(c) > 0)
    .sort((a, b) => count(b[1]) - count(a[1])).slice(0, limit);
  if (rows.length) lines.push((view === 'types' ? '自动注入' : '搜索返回') + '的小节（仅列当前可见）');
  for (const [id, c] of rows) lines.push(names.get(id)! + '：' + summary(c));
  lines.push('用途由调用方标注；每次搜索同节只计一次，返回不代表采纳。');
  return lines.join('\n');
}
