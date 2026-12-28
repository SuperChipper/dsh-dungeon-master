/** Private, evidence-linked material only. No transcript scan, model call, message or note write. */
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// QQ uses opaque IDs containing '!'. These are JSON evidence, never file names or host IDs.
export const QQ_MESSAGE_REF = /^[\p{L}\p{N}_.:@/+=!-]{1,200}$/u;
export interface LearnEvidence {
  sessionId: string;
  messageId?: string;
  agentMessageId?: string;
  toolCallIds?: string[];
}
export const categories = ['correction', 'method', 'preference'] as const;
export interface Suggestion {
  category: typeof categories[number];
  summary: string;
  basis: string;
  target: string;
  /** Opt-in grouping across completed turns, never across projects. */
  project?: string;
  topic?: string;
}
export interface DailySeed extends Suggestion { evidence: LearnEvidence; trial?: boolean; review?: boolean }
export interface DailyDraft extends DailySeed {
  kind: 'daily'; id: string; createdAt: string; day: string;
  occurrences?: number;
  related?: Pick<DailySeed, 'summary' | 'basis' | 'evidence'>[];
}

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** The same atomic, replay-safe publication for ordinary drafts, seeds and a sealed day. */
export function publishOnce(dir: string, file: string, data: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, '.' + randomUUID() + '.tmp');
  const target = join(dir, file);
  const payload = JSON.stringify(data);
  try {
    writeFileSync(temp, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    try { linkSync(temp, target); }
    catch (error) {
      if (!['EPERM', 'EACCES', 'ENOTSUP', 'EXDEV'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      writeFileSync(target, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally { try { unlinkSync(temp); } catch { /* already removed */ } }
}

export const DAY = 86_400_000;
// China Standard Time 23:50 = UTC 15:50. An observation at the boundary belongs to the next batch.
const CUTOFF = (15 * 60 + 50) * 60_000;
export function lastCut(now: number): number { return Math.floor((now - CUTOFF) / DAY) * DAY + CUTOFF; }
export function dateOf(ms: number): string { return new Date(ms).toISOString().slice(0, 10); }

export function startDailyReview(run: (signal: AbortSignal) => void | Promise<void>, warn: () => void): () => void {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    const started = Date.now();
    let retry = false;
    try {
      const pending = run(controller.signal);
      if (pending) await pending;
    } catch {
      if (controller.signal.aborted) return;
      warn(); retry = true;
    }
    if (controller.signal.aborted) return;
    const now = Date.now();
    const next = Math.max(0, lastCut(started) + DAY - now);
    timer = setTimeout(tick, retry ? Math.min(next, 30 * 60_000) : next);
    timer.unref();
  };
  void tick(); // Recover an interrupted or missed cutoff after a reload.
  return () => { controller.abort(); clearTimeout(timer); };
}

export function normalized(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');
}

const unsafe = /[\x00-\x1f<>\x60「」『』“”"\\/@]|\b(?:bearer|cookie|password|api[_ -]?key|secret|access[_ -]?token)\b|密码|密钥|验证码|住址|身份证|手机号|\d{8}|[A-Za-z0-9_=-]{24}/iu;
export function safeField(text: unknown, min: number, max: number): text is string {
  return typeof text === 'string' && normalized(text).length >= min && text.length <= max && !unsafe.test(text);
}

export function validSuggestion(data: Partial<Suggestion>): data is Suggestion {
  return !!data && categories.some(c => c === data.category) && safeField(data.summary, 8, 180)
    && safeField(data.basis, 4, 120) && safeField(data.target, 2, 60)
    && (data.project === undefined || safeField(data.project, 1, 48))
    && (data.topic === undefined || (data.project !== undefined && safeField(data.topic, 4, 68)));
}

/** Only a successful owner-turn save of an anonymized, numbered diary entry is a source. */
export function diarySuggestion(input: Record<string, unknown>): Suggestion | undefined {
  if (input.action !== 'save' || input.file !== '人类观察日记.md' || input.scope === 'chat'
      || input.inject !== 'search-only' || typeof input.content !== 'string' || typeof input.title !== 'string') return;
  const number = /^(\d{3,})\s/u.exec(input.title)?.[1];
  const lesson = /差在哪[：:]\s*([^\r\n]+)/u.exec(input.content.replace(/\*/gu, ''))?.[1]?.trim();
  if (!number || !lesson || !/预测[：:]/u.test(input.content) || !/实际[：:]/u.test(input.content)) return;
  const summary = lesson.match(/(?:下次|以后|今后|遇到).+$/u)?.[0] ?? lesson;
  const candidate: Suggestion = { category: 'correction', summary, basis: '人类观察日记 ' + number + '，核对该轮纠正与适用范围', target: '人类观察日记 · 方法论目录' };
  return validSuggestion(candidate) ? candidate : undefined;
}

function files(dir: string): string[] {
  try { return readdirSync(dir); } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; throw err; }
}
function read(dir: string, file: string): unknown {
  try {
    const text = readFileSync(join(dir, file), 'utf8');
    return text.length <= 24000 ? JSON.parse(text) : undefined;
  } catch (err) { if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === 'ENOENT') return; throw err; }
}
function seedId(seed: DailySeed): string {
  const key = [seed.category, normalized(seed.summary)];
  if (seed.project) key.push(seed.project.toLowerCase(), normalized(seed.topic ?? ''), seed.review ? 'review' : seed.trial ? 'trial' : 'candidate');
  return digest(key);
}
function validDraft(row: DailyDraft): boolean {
  return validSuggestion(row) && row.kind === 'daily' && typeof row.createdAt === 'string'
    && typeof row.evidence?.sessionId === 'string' && row.id === seedId(row)
    && (row.related === undefined || (Array.isArray(row.related) && row.related.length <= 3 && row.related.every(item =>
      typeof item?.evidence?.sessionId === 'string' && safeField(item.summary, 8, 180) && safeField(item.basis, 4, 120))));
}
function pendingName(row: DailyDraft): string {
  // Separate evidence per turn for a named issue. Delivery replay shares the same message id.
  const ref = row.topic ? digest([row.id, row.evidence.messageId ?? row.evidence]) : row.id;
  return row.day + '-' + ref + '.json';
}

export function queueDaily(dir: string, seed: DailySeed, now = Date.now()): void {
  if (!validSuggestion(seed)) return;
  const id = seedId(seed);
  const day = dateOf(lastCut(now) + DAY);
  const draft: DailyDraft = { ...seed, id, day, kind: 'daily', createdAt: new Date(now).toISOString() };
  publishOnce(join(dir, 'pending'), pendingName(draft), draft);
}

export function dailyDrafts(dir: string): DailyDraft[] {
  const folder = join(dir, 'daily');
  const result: DailyDraft[] = [];
  for (const file of files(folder)) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/u.test(file)) continue;
    const batch = read(folder, file);
    if (Array.isArray(batch)) result.push(...batch.filter(validDraft).slice(0, 5));
  }
  return result;
}

/** Publish at most one batch per cutoff. A restart cannot refill a sealed day. */
export function collectDaily(dir: string, covered: (seed: DailySeed) => boolean, now = Date.now()): void {
  const pending = join(dir, 'pending');
  const day = dateOf(lastCut(now));
  const due = files(pending).filter(f => /^\d{4}-\d{2}-\d{2}-[a-f0-9]{64}\.json$/u.test(f) && f.slice(0, 10) <= day);
  if (!due.length) return;
  const published = dailyDrafts(dir);
  if (published.some(row => row.day === day)) return; // One sealed batch per day, even after reload.
  const seen = new Set(published.flatMap(d => [d.id, ...(d.related ?? []).map(item => seedId({ ...d, ...item }))]));
  const groups = new Map<string, DailyDraft[]>();
  const oldest = dateOf(lastCut(now) - 6 * DAY);
  for (const file of due.sort()) {
    const row = read(pending, file) as DailyDraft;
    if (row?.trial && row.day < oldest) continue;
    if (!validDraft(row) || file !== pendingName(row) || seen.has(row.id) || (!row.review && covered(row))) continue;
    const key = row.topic ? digest([row.category, row.project!.toLowerCase(), normalized(row.topic), row.target]) : row.id;
    const rows = groups.get(key) ?? [];
    rows.push(row);
    groups.set(key, rows);
  }
  const ready: DailyDraft[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const head = group[0]!;
    const distinct = new Map<string, DailyDraft>();
    for (const row of group) {
      const key = row.evidence.messageId ?? digest(row.evidence);
      if (!distinct.has(key)) distinct.set(key, row);
    }
    if (head.trial && distinct.size < 2) continue; // A single failed attempt remains searchable only.
    if (distinct.size > 1) {
      head.occurrences = distinct.size;
      head.related = [...distinct.values()].slice(1, 4).map(({ summary, basis, evidence }) => ({ summary, basis, evidence }));
    }
    ready.push(head);
  }
  // Take one from each available category before filling the remaining slots.
  ready.sort((a, b) => Number(!!b.review) - Number(!!a.review) || (b.occurrences ?? 1) - (a.occurrences ?? 1)
    || b.createdAt.localeCompare(a.createdAt));
  const first = categories.flatMap(k => ready.filter(d => d.category === k).slice(0, 1));
  const selected = [...new Set([...first, ...ready])].slice(0, 5);
  if (selected.length) publishOnce(join(dir, 'daily'), day + '.json', selected.map(row => ({
    ...row, createdAt: new Date(lastCut(now)).toISOString(), day,
  })));
  // Keep named, unselected issues for up to seven cutoffs so separate days can supply evidence.
  // This window only bounds pending references, not the original searchable trial records.
  const retain = new Set<string>();
  for (const group of groups.values()) {
    if (!group[0]?.topic || selected.includes(group[0])) continue;
    for (const row of group) if (row.day > oldest) retain.add(pendingName(row));
  }
  for (const file of due) {
    if (retain.has(file)) continue;
    try { unlinkSync(join(pending, file)); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  }
}
