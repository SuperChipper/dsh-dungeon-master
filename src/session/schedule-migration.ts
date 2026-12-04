/**
 * /new 与人设切换的定时任务迁移、v2/v1 存储归一化读取、原地改绑与轻量持久化队列。
 *
 * 优先走宿主的「原地改绑」：`schedule.edit({ id, action:'update', patch:{ target } })`
 * 直接把任务的投递目标换成当前会话——记录、时间规则和下一次触发时间都不动，
 * 不丢任务、不产生新旧两份，也不需要模型参与。
 *
 * 只有在拿不到 schedule 服务，或某条任务改绑失败（例如目标会话尚未落盘或非会话目标）时，
 * 才退回「交出重建指令让模型重新 schedule_create（rrule schema）」的兜底路径。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatScope } from '../types.ts';
import type { HostScheduleServiceLike } from '../host-adapter/index.ts';
import { writeJsonAtomic } from '../shared/atomic-fs.ts';
import { dshHomeDir, qqbotLegacyHomeDir } from '../shared/paths.ts';

/** DSH 宿主允许的固定间隔下限（秒），对齐 `@deepseek-ai/dsh-schedule` `MIN_EVERY_INTERVAL_SECONDS` */
const MIN_EVERY_INTERVAL_SECONDS = 60;

/** 当前 DSH 家目录（schedule 存储所在处） */
export function scheduleStorageHome(): string {
  return dshHomeDir();
}

/** 待迁移定时任务轻量持久化文件路径（默认 `~/.dsh-qqbot/pending-schedule-migrations.json`） */
export function pendingScheduleMigrationsPath(homeDir?: string): string {
  return join(qqbotLegacyHomeDir(homeDir), 'pending-schedule-migrations.json');
}

/** schedule_create 的投递目标：旧任务都绑在旧会话上，重建时必须显式写回当前会话 */
export type ScheduleMigrationTarget = 'this_session' | 'new_once' | 'new';

/** 归一化定时任务的规则类型 */
export type NormalizedScheduleTimingKind = 'rrule' | 'daily' | 'weekly' | 'cron' | 'every' | 'after' | 'at' | 'unknown';

/** 跨模块共享的归一化定时任务视图（同时兼容 DSH v2 `target.sessionId` / `rrule` / 缺省 `status` 与 v1 顶层 `sessionId`） */
export interface NormalizedScheduleTask {
  id: string;
  title: string;
  prompt: string;
  status: 'active' | 'paused' | 'ended';
  targetKind: 'session' | 'new' | 'new_once';
  sessionId?: string;
  timingKind: NormalizedScheduleTimingKind;
  rrule?: string;
  legacyRule?: string;
  lastDeliveryAt?: string;
  unacknowledged?: boolean;
  isLegacyV1: boolean;
}

/** 单个 QQ peer 的活跃/历史人设会话绑定关系（供审计与宿主唤醒反查共享） */
export interface PeerScheduleBinding {
  scope: ChatScope;
  peerId: string;
  activeSessionId: string;
  activePersonaId: string;
  otherPersonaSessions: Array<{ personaId: string; sessionId: string }>;
}

export interface ScheduleMigrationTask {
  prompt: string;
  title: string;
  /** 重建时要传给 schedule_create 的 target（省略时按 this_session 处理） */
  target?: ScheduleMigrationTarget;
  /** DSH v2 原生 RFC 5545 两行规则（DTSTART + RRULE） */
  rrule?: string;
  daily?: { time: string; time_zone: string };
  weekly?: { time: string; time_zone: string; weekdays: number[] };
  cron?: { expression: string; time_zone: string };
  every_seconds?: number;
  /** 旧 session 中原任务的 id（只用于原地改绑，不进重建 JSON 参数） */
  sourceId?: string;
}

/** 宿主 `schedule` 服务中迁移与审计需要的最小接口 */
export type ScheduleServiceLike = HostScheduleServiceLike;

/** 单条任务原地改绑失败明细（供日志与诊断） */
export interface ScheduleRetargetFailure {
  taskId?: string;
  title: string;
  reason: string;
}

export interface ScheduleRetargetResult {
  /** 已原地改绑到新会话的任务数 */
  retargeted: number;
  /** 改不动、需要模型按 hint 重建的任务 */
  remaining: ScheduleMigrationTask[];
  /** 每条改绑失败的原因明细 */
  failures: ScheduleRetargetFailure[];
}

/** 轻量持久化队列中的单个旧会话迁移批次 */
export interface PendingScheduleMigrationBatch {
  oldSessionId: string;
  tasks: ScheduleMigrationTask[];
}

interface PendingScheduleMigrationsFile {
  schemaVersion: 1;
  pending: Record<string, PendingScheduleMigrationBatch[]>;
}

interface RawRecordFields {
  id?: unknown;
  kind?: unknown;
  title?: unknown;
  prompt?: unknown;
  rrule?: unknown;
  time?: unknown;
  timeZone?: unknown;
  weekdays?: unknown;
  expression?: unknown;
  everySeconds?: unknown;
  afterSeconds?: unknown;
  scheduledAt?: unknown;
}

interface RawStoredTask {
  id?: unknown;
  sessionId?: unknown;
  status?: unknown;
  /** v2 行把投递目标写在顶层 target；v1 行没有这个字段，用 sessionId 兜底 */
  target?: unknown;
  record?: RawRecordFields;
  lastDelivery?: unknown;
  pendingDelivery?: unknown;
  executionActive?: unknown;
  unacknowledged?: unknown;
  // catalog() 返回的是扁平化的 ScheduleCatalogEntry（record 字段平铺在顶层）
  kind?: unknown;
  title?: unknown;
  prompt?: unknown;
  rrule?: unknown;
  time?: unknown;
  timeZone?: unknown;
  weekdays?: unknown;
  expression?: unknown;
  everySeconds?: unknown;
  afterSeconds?: unknown;
  scheduledAt?: unknown;
}

const ISO_WEEKDAYS: readonly string[] = ['', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const CRON_WEEKDAYS: readonly string[] = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeStatus(raw: unknown): 'active' | 'paused' | 'ended' | undefined {
  if (raw === undefined || raw === 'active') return 'active';
  if (raw === 'paused') return 'paused';
  if (raw === 'ended' || raw === 'inactive') return 'ended';
  return undefined;
}

function extractRecordFields(raw: RawStoredTask): RawRecordFields | undefined {
  if (isRecord(raw.record)) return raw.record as RawRecordFields;
  if (typeof raw.kind === 'string' && typeof raw.prompt === 'string') return raw;
  return undefined;
}

function extractTarget(raw: RawStoredTask): {
  targetKind: 'session' | 'new' | 'new_once';
  sessionId?: string;
  isLegacyV1: boolean;
} | undefined {
  const topSessionId = nonEmptyString(raw.sessionId);
  if (isRecord(raw.target)) {
    const kind = raw.target.kind;
    if (kind === 'session') {
      const sid = nonEmptyString(raw.target.sessionId);
      return { targetKind: 'session', ...(sid !== undefined ? { sessionId: sid } : {}), isLegacyV1: false };
    }
    if (kind === 'new_once') {
      const sid = nonEmptyString(raw.target.sessionId) ?? topSessionId;
      return { targetKind: 'new_once', ...(sid !== undefined ? { sessionId: sid } : {}), isLegacyV1: false };
    }
    if (kind === 'new') {
      return { targetKind: 'new', isLegacyV1: false };
    }
    return undefined;
  }
  if (topSessionId !== undefined) {
    return { targetKind: 'session', sessionId: topSessionId, isLegacyV1: true };
  }
  return { targetKind: 'new_once', isLegacyV1: true };
}

function formatLegacyRule(record: RawRecordFields): { timingKind: NormalizedScheduleTimingKind; rrule?: string; legacyRule?: string } {
  const kind = record.kind;
  if (kind === 'rrule') {
    const rrule = nonEmptyString(record.rrule);
    return { timingKind: 'rrule', ...(rrule !== undefined ? { rrule } : {}) };
  }
  if (kind === 'daily') {
    const time = nonEmptyString(record.time) ?? '?';
    const tz = nonEmptyString(record.timeZone) ?? 'Asia/Shanghai';
    return { timingKind: 'daily', legacyRule: `daily ${time} (${tz})` };
  }
  if (kind === 'weekly') {
    const time = nonEmptyString(record.time) ?? '?';
    const tz = nonEmptyString(record.timeZone) ?? 'Asia/Shanghai';
    const days = Array.isArray(record.weekdays) ? record.weekdays.join(',') : '?';
    return { timingKind: 'weekly', legacyRule: `weekly [${days}] ${time} (${tz})` };
  }
  if (kind === 'cron') {
    const expr = nonEmptyString(record.expression) ?? '?';
    const tz = nonEmptyString(record.timeZone) ?? 'Asia/Shanghai';
    return { timingKind: 'cron', legacyRule: `cron ${expr} (${tz})` };
  }
  if (kind === 'every') {
    const sec = typeof record.everySeconds === 'number' ? record.everySeconds : '?';
    return { timingKind: 'every', legacyRule: `every ${sec}s` };
  }
  if (kind === 'after') {
    const sec = typeof record.afterSeconds === 'number' ? record.afterSeconds : '?';
    const at = nonEmptyString(record.scheduledAt);
    return { timingKind: 'after', legacyRule: at ? `after ${sec}s (${at})` : `after ${sec}s` };
  }
  if (kind === 'at') {
    const at = nonEmptyString(record.scheduledAt) ?? '?';
    return { timingKind: 'at', legacyRule: `at ${at}` };
  }
  return { timingKind: 'unknown' };
}

function normalizeRawTask(rawKey: string | undefined, raw: unknown): NormalizedScheduleTask | undefined {
  if (!isRecord(raw)) return undefined;
  const stored = raw as RawStoredTask;
  const status = normalizeStatus(stored.status);
  if (status === undefined) return undefined;
  const record = extractRecordFields(stored);
  if (record === undefined) return undefined;
  const prompt = nonEmptyString(record.prompt);
  if (prompt === undefined) return undefined;
  const id = nonEmptyString(record.id) ?? nonEmptyString(stored.id) ?? nonEmptyString(rawKey);
  if (id === undefined) return undefined;
  const target = extractTarget(stored);
  if (target === undefined) return undefined;

  const title = (nonEmptyString(record.title) ?? prompt).slice(0, 120);
  const timing = formatLegacyRule(record);
  const lastDelivery = isRecord(stored.lastDelivery) ? stored.lastDelivery : undefined;
  const lastDeliveryAt = nonEmptyString(lastDelivery?.deliveredAt);
  const unacknowledged = stored.unacknowledged === true
    || isRecord(stored.pendingDelivery)
    || stored.executionActive === true
    ? true
    : undefined;

  return {
    id,
    title,
    prompt,
    status,
    targetKind: target.targetKind,
    ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
    timingKind: timing.timingKind,
    ...(timing.rrule !== undefined ? { rrule: timing.rrule } : {}),
    ...(timing.legacyRule !== undefined ? { legacyRule: timing.legacyRule } : {}),
    ...(lastDeliveryAt !== undefined ? { lastDeliveryAt } : {}),
    ...(unacknowledged !== undefined ? { unacknowledged } : {}),
    isLegacyV1: target.isLegacyV1,
  };
}

function readRawStoredTasksFromDisk(dshHome: string): Array<[string, RawStoredTask]> {
  const path = join(dshHome, 'storages', 'schedule.json');
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      tables?: { tasks?: Record<string, unknown> };
    };
    const tasks = parsed.tables?.tasks;
    if (!isRecord(tasks)) return [];
    const out: Array<[string, RawStoredTask]> = [];
    for (const [key, value] of Object.entries(tasks)) {
      if (isRecord(value)) out.push([key, value as RawStoredTask]);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 读取本地 `storages/schedule.json` 中的全部 active 定时任务（归一化视图）。
 * 兼容 DSH v2（`target.sessionId` + 缺省 `status` 默认 active + `rrule`）与 v1（顶层 `sessionId`）。
 */
export function readAllActiveScheduleTasks(dshHome: string): NormalizedScheduleTask[] {
  const out: NormalizedScheduleTask[] = [];
  for (const [key, raw] of readRawStoredTasksFromDisk(dshHome)) {
    const normalized = normalizeRawTask(key, raw);
    if (normalized !== undefined && normalized.status === 'active') {
      out.push(normalized);
    }
  }
  return out;
}

/**
 * 列出全量 active 定时任务：优先使用宿主 `ctx.schedule.catalog()`，服务不可用或报错时回退本地 `schedule.json`。
 */
export async function listAllActiveScheduleTasks(
  service: ScheduleServiceLike | undefined,
  dshHome: string,
): Promise<NormalizedScheduleTask[]> {
  if (typeof service?.catalog === 'function') {
    try {
      const entries = await service.catalog();
      if (Array.isArray(entries)) {
        const out: NormalizedScheduleTask[] = [];
        for (const entry of entries) {
          const normalized = normalizeRawTask(undefined, entry);
          if (normalized !== undefined && normalized.status === 'active') {
            out.push(normalized);
          }
        }
        return out;
      }
    } catch {
      // catalog() 不可用或出错时回退磁盘读取
    }
  }
  return readAllActiveScheduleTasks(dshHome);
}

/**
 * 旧任务原本的投递目标。任务绑在旧会话上（无论 v1 的 sessionId 还是 v2 的 target.sessionId），
 * 重建时一律落回「当前会话」，所以默认就是 this_session；只有显式 new/new_once 才照原样保留。
 */
function migrationTargetOf(task: RawStoredTask): ScheduleMigrationTarget {
  if (isRecord(task.target)) {
    const kind = task.target.kind;
    if (kind === 'new') return 'new';
    if (kind === 'new_once') return 'new_once';
  }
  return 'this_session';
}

function taskOf(record: RawRecordFields): ScheduleMigrationTask | undefined {
  const prompt = nonEmptyString(record.prompt);
  if (prompt === undefined) return undefined;
  const title = nonEmptyString(record.title)?.slice(0, 120) ?? prompt.slice(0, 40);
  const kind = record.kind;
  if (kind === 'rrule') {
    const rrule = nonEmptyString(record.rrule);
    if (rrule === undefined) return undefined;
    return { title, prompt, rrule };
  }
  if (kind === 'daily') {
    if (typeof record.time !== 'string' || record.time.trim() === '') return undefined;
    return {
      title,
      prompt,
      daily: {
        time: record.time.trim(),
        time_zone: nonEmptyString(record.timeZone) ?? 'Asia/Shanghai',
      },
    };
  }
  if (kind === 'weekly') {
    if (typeof record.time !== 'string' || record.time.trim() === '' || !Array.isArray(record.weekdays)) return undefined;
    const weekdays = [...new Set(
      record.weekdays.filter((day): day is number => typeof day === 'number' && Number.isInteger(day) && day >= 1 && day <= 7),
    )].sort((a, b) => a - b);
    if (weekdays.length === 0) return undefined;
    return {
      title,
      prompt,
      weekly: {
        time: record.time.trim(),
        time_zone: nonEmptyString(record.timeZone) ?? 'Asia/Shanghai',
        weekdays,
      },
    };
  }
  if (kind === 'cron') {
    if (typeof record.expression !== 'string' || record.expression.trim().split(/\s+/).length !== 5) return undefined;
    return {
      title,
      prompt,
      cron: {
        expression: record.expression.trim(),
        time_zone: nonEmptyString(record.timeZone) ?? 'Asia/Shanghai',
      },
    };
  }
  if (kind === 'every') {
    if (typeof record.everySeconds !== 'number' || !Number.isSafeInteger(record.everySeconds) || record.everySeconds < MIN_EVERY_INTERVAL_SECONDS) {
      return undefined;
    }
    return {
      title,
      prompt,
      every_seconds: record.everySeconds,
    };
  }
  // 一次性 after/at 不自动迁移（过期语义不明确），避免把旧的一次性提醒误重建。
  return undefined;
}

function matchesSessionForMigration(raw: RawStoredTask, sessionId: string): boolean {
  const target = extractTarget(raw);
  if (target === undefined) return false;
  if (target.targetKind === 'session') return target.sessionId === sessionId;
  if (target.targetKind === 'new_once') return target.sessionId === sessionId || nonEmptyString(raw.sessionId) === sessionId;
  // 历史混合测试/v1 迁移行可能在 target.kind==='new' 的同时保留了顶层 sessionId
  return nonEmptyString(raw.sessionId) === sessionId;
}

function rawToMigrationTask(rawKey: string | undefined, raw: RawStoredTask, sessionId: string): ScheduleMigrationTask | undefined {
  if (normalizeStatus(raw.status) !== 'active') return undefined;
  if (!matchesSessionForMigration(raw, sessionId)) return undefined;
  const record = extractRecordFields(raw);
  if (record === undefined) return undefined;
  const migrated = taskOf(record);
  if (migrated === undefined) return undefined;
  const sourceId = nonEmptyString(record.id) ?? nonEmptyString(raw.id) ?? nonEmptyString(rawKey);
  if (sourceId !== undefined) migrated.sourceId = sourceId;
  migrated.target = migrationTargetOf(raw);
  return migrated;
}

/** 读取旧 session 的 active 周期性定时任务（兼容 v2 target.sessionId / rrule / 缺省 status 与 v1；缺失/损坏返回空数组） */
export function readScheduleMigrations(dshHome: string, sessionId: string): ScheduleMigrationTask[] {
  const out: ScheduleMigrationTask[] = [];
  for (const [key, raw] of readRawStoredTasksFromDisk(dshHome)) {
    const task = rawToMigrationTask(key, raw, sessionId);
    if (task !== undefined) out.push(task);
  }
  return out;
}

/** 列出旧 session 的 active 周期性定时任务：优先使用宿主 `catalog()`，失败或缺失时回退本地 `schedule.json` */
export async function listScheduleMigrations(
  service: ScheduleServiceLike | undefined,
  dshHome: string,
  sessionId: string,
): Promise<ScheduleMigrationTask[]> {
  if (typeof service?.catalog === 'function') {
    try {
      const entries = await service.catalog();
      if (Array.isArray(entries)) {
        const out: ScheduleMigrationTask[] = [];
        for (const entry of entries) {
          if (!isRecord(entry)) continue;
          const task = rawToMigrationTask(undefined, entry as RawStoredTask, sessionId);
          if (task !== undefined) out.push(task);
        }
        return out;
      }
    } catch {
      // 回退磁盘读取
    }
  }
  return readScheduleMigrations(dshHome, sessionId);
}

function formatDtStart(time: string, timeZone: string): string | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?:\.\d{1,3})?$/.exec(time.trim());
  if (match === null) return undefined;
  const hhmmss = `${match[1]}${match[2]}${match[3] ?? '00'}`;
  const tz = timeZone.trim() || 'Asia/Shanghai';
  return tz === 'UTC' ? `DTSTART:20260101T${hhmmss}Z` : `DTSTART;TZID=${tz}:20260101T${hhmmss}`;
}

function parseCronNumberList(field: string, min: number, max: number): number[] | undefined {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (/^\d+$/.test(trimmed)) {
      const val = Number(trimmed);
      if (val < min || val > max) return undefined;
      out.add(val);
    } else if (/^(\d+)-(\d+)$/.test(trimmed)) {
      const [, aStr, bStr] = /^(\d+)-(\d+)$/.exec(trimmed)!;
      const a = Number(aStr);
      const b = Number(bStr);
      if (a < min || b > max || a > b) return undefined;
      for (let v = a; v <= b; v += 1) out.add(v);
    } else {
      return undefined;
    }
  }
  return out.size > 0 ? [...out].sort((a, b) => a - b) : undefined;
}

function tryCronToRRule(expression: string, timeZone: string): string | undefined {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return undefined;
  const [minField, hourField, domField, monthField, dowField] = fields as [string, string, string, string, string];
  if (domField !== '*' || monthField !== '*') return undefined;
  const minutes = parseCronNumberList(minField, 0, 59);
  const hours = parseCronNumberList(hourField, 0, 23);
  if (minutes === undefined || hours === undefined) return undefined;
  const dtStart = formatDtStart('00:00:00', timeZone);
  if (dtStart === undefined) return undefined;
  if (dowField === '*') {
    return `${dtStart}\nRRULE:FREQ=DAILY;BYHOUR=${hours.join(',')};BYMINUTE=${minutes.join(',')};BYSECOND=0`;
  }
  const dowNums = parseCronNumberList(dowField, 0, 7);
  if (dowNums === undefined) return undefined;
  const byDay = [...new Set(dowNums.map((d) => CRON_WEEKDAYS[d]).filter((d): d is string => Boolean(d)))];
  if (byDay.length === 0) return undefined;
  return `${dtStart}\nRRULE:FREQ=WEEKLY;BYDAY=${byDay.join(',')};BYHOUR=${hours.join(',')};BYMINUTE=${minutes.join(',')};BYSECOND=0`;
}

/** 把待迁移任务的时间规则转换为 DSH `schedule_create` 接收的两行 RFC 5545 `rrule`；无法无损转换的复杂 cron 返回 undefined */
export function migrationTaskToRRule(task: ScheduleMigrationTask): string | undefined {
  if (typeof task.rrule === 'string' && task.rrule.trim() !== '') return task.rrule.trim();
  if (task.daily !== undefined) {
    const dtStart = formatDtStart(task.daily.time, task.daily.time_zone);
    return dtStart === undefined ? undefined : `${dtStart}\nRRULE:FREQ=DAILY`;
  }
  if (task.weekly !== undefined) {
    const dtStart = formatDtStart(task.weekly.time, task.weekly.time_zone);
    const byDay = task.weekly.weekdays.map((d) => ISO_WEEKDAYS[d]).filter((d): d is string => Boolean(d));
    if (dtStart === undefined || byDay.length === 0) return undefined;
    return `${dtStart}\nRRULE:FREQ=WEEKLY;BYDAY=${byDay.join(',')}`;
  }
  if (typeof task.every_seconds === 'number' && task.every_seconds >= MIN_EVERY_INTERVAL_SECONDS) {
    if (task.every_seconds % 3600 === 0) {
      const hours = task.every_seconds / 3600;
      return `DTSTART:20260101T000000Z\nRRULE:FREQ=HOURLY${hours > 1 ? `;INTERVAL=${hours}` : ''}`;
    }
    if (task.every_seconds % 60 === 0) {
      const minutes = task.every_seconds / 60;
      return `DTSTART:20260101T000000Z\nRRULE:FREQ=MINUTELY${minutes > 1 ? `;INTERVAL=${minutes}` : ''}`;
    }
    // 非整分钟间隔（如 90s）无法无损表示为 RFC 5545（DSH 不支持 SECONDLY），退回原字段避免静默四舍五入
    return undefined;
  }
  if (task.cron !== undefined) {
    return tryCronToRRule(task.cron.expression, task.cron.time_zone);
  }
  return undefined;
}

/** 给模型的兜底重建指令（对齐当前 `schedule_create` 的 `{ title, prompt, rrule, target }` schema）；没有任务时返回 undefined */
export function formatScheduleMigrationHint(tasks: readonly ScheduleMigrationTask[]): string | undefined {
  if (tasks.length === 0) return undefined;
  const payload = tasks.map((task) => {
    const rrule = migrationTaskToRRule(task);
    const target = task.target ?? 'this_session';
    if (rrule !== undefined) {
      return {
        title: task.title,
        prompt: task.prompt,
        rrule,
        target,
      };
    }
    const { sourceId: _sourceId, target: _target, ...legacy } = task;
    return {
      ...legacy,
      target,
    };
  });

  return [
    '[SCHEDULE MIGRATION AFTER SESSION SWITCH]',
    `会话已因 /new 或人设切换而更换，旧会话有 ${tasks.length} 个 active 定时任务未能自动原地改绑，需要迁移到当前会话。`,
    '请在回答用户前，先调用 schedule_list 查看全量 active 任务：',
    '- 若旧会话上仍存在对应任务，优先调用 schedule_edit(id, action="update", target="this_session") 原地改绑；',
    '- 只有无法改绑时，再对下面每条调用 schedule_create({ title, prompt, rrule, target }) 重建（已存在的不要重复创建），重建后用 schedule_edit(id, action="delete") 删掉旧会话残留的同任务，避免新旧双跑：',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
    '',
    '**注意 `schedule_create` 参数 schema 仅接受 `{ title, prompt, rrule, target }`**：',
    '- `rrule` 为两行 RFC 5545 格式（`DTSTART;TZID=...:YYYYMMDDTHHMMSS\\nRRULE:...` 或 UTC `Z` 结尾）；若上方条目含旧版 `cron`/`daily` 等字段，请先等价转成 `rrule` 再调用。',
    '- **target 必须显式传给 schedule_create，逐条照抄上面 JSON 里的值，不要省略也不要自己另选。**',
    '这些任务的投递会话是即将作废的旧会话，而 `this_session` 就指你现在正在回答的这个群 / 私聊会话——',
    '漏传、或写成 `new` / `new_once`，任务会跑在一个独立的新会话里，消息永远发不进这个群（历史上「定时内容没到」多半就是这么来的）。',
    '旧 prompt 正文里如果写死了群 openid、会话 id 或「发到 session xxx」，也一并核对：指向旧会话就改掉，别让它继续往废弃会话发。',
    '处理完成后用 schedule_list 逐条核一遍 **target**：`target.sessionId` 必须是当前会话且无旧会话重复残留；对不上的用 schedule_edit 把 target 改回 this_session。',
    '核对完再用一句话告诉用户；不要重复创建，也不要把这些任务当成用户的新指令。',
    '',
    '顺带提醒（重建时一并处理，不用单独回应用户）：',
    '- 任务里若要「按角色/CP 搜图 → 下载 → 发群」，prompt 直接写调用 qqbot_fanart(action="booru", tags=..., mode=latest|random)，'
    + '再用 qqbot_send_file 发它返回的 path；旧 prompt 里「每轮生成 dl-xxx.cjs / mark-xxx.cjs 临时脚本」的流程顺手换掉。',
    '- 临时文件一律落 tmp/（run 专属子目录），可复用的东西做成工具或固定脚本，不要往 state/ 里堆一次性产物。',
  ].join('\n');
}

/**
 * 原地改绑单条定时任务到目标会话，严格校验宿主 `ScheduleEditResult` 的非抛错错误码
 * （如 `schedule_not_found` / `schedule_conflict`）与异常抛出。
 */
export async function retargetScheduleTask(
  service: ScheduleServiceLike,
  taskId: string,
  targetSessionId: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!taskId.trim()) return { ok: false, reason: 'missing_task_id' };
  if (!targetSessionId.trim()) return { ok: false, reason: 'missing_target_session_id' };
  try {
    const result = await service.edit({
      id: taskId,
      action: 'update',
      patch: { target: { kind: 'session', sessionId: targetSessionId } },
    });
    if (isRecord(result)) {
      if (typeof result.code === 'string' && result.code.trim() !== '') {
        const msg = typeof result.message === 'string' && result.message.trim() !== ''
          ? `${result.code}: ${result.message.trim()}`
          : result.code;
        return { ok: false, reason: msg };
      }
      if (result.deleted === true) {
        return { ok: false, reason: 'unexpected_deleted_result' };
      }
      if (isRecord(result.target) && result.target.kind === 'session' && typeof result.target.sessionId === 'string'
        && result.target.sessionId !== targetSessionId) {
        return { ok: false, reason: `target_mismatch:${result.target.sessionId}` };
      }
      return { ok: true };
    }
    return { ok: false, reason: 'empty_edit_result' };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 把旧会话的定时任务原地改绑到新会话。
 * 只有「投递到会话」的任务需要改绑；每次新建会话 / 复用会话的任务与旧会话无关，原样留给兜底路径。
 * 严格检查宿主 `edit()` 的非抛错错误码（`schedule_not_found` / `schedule_conflict` 等），记录失败原因。
 */
export async function retargetMigratedSchedules(
  service: ScheduleServiceLike,
  tasks: readonly ScheduleMigrationTask[],
  targetSessionId: string,
): Promise<ScheduleRetargetResult> {
  let retargeted = 0;
  const remaining: ScheduleMigrationTask[] = [];
  const failures: ScheduleRetargetFailure[] = [];
  for (const task of tasks) {
    if (task.sourceId === undefined) {
      remaining.push(task);
      failures.push({ title: task.title, reason: 'missing_source_id' });
      continue;
    }
    if ((task.target ?? 'this_session') !== 'this_session') {
      remaining.push(task);
      continue;
    }
    const res = await retargetScheduleTask(service, task.sourceId, targetSessionId);
    if (res.ok) {
      retargeted += 1;
    } else {
      remaining.push(task);
      failures.push({ taskId: task.sourceId, title: task.title, reason: res.reason });
    }
  }
  return { retargeted, remaining, failures };
}

/** 从磁盘加载待迁移定时任务队列；文件缺失或损坏时安全返回空 Map */
export function loadPendingScheduleMigrations(filePath: string): Map<string, PendingScheduleMigrationBatch[]> {
  const out = new Map<string, PendingScheduleMigrationBatch[]>();
  if (!existsSync(filePath)) return out;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PendingScheduleMigrationsFile>;
    if (parsed.schemaVersion !== 1 || !isRecord(parsed.pending)) return out;
    for (const [sessionKey, rawBatches] of Object.entries(parsed.pending)) {
      if (!sessionKey || !Array.isArray(rawBatches)) continue;
      const batches: PendingScheduleMigrationBatch[] = [];
      for (const batch of rawBatches) {
        if (!isRecord(batch) || typeof batch.oldSessionId !== 'string' || !Array.isArray(batch.tasks)) continue;
        const tasks = batch.tasks.filter((t): t is ScheduleMigrationTask =>
          isRecord(t) && typeof t.title === 'string' && typeof t.prompt === 'string',
        );
        if (tasks.length > 0) batches.push({ oldSessionId: batch.oldSessionId, tasks });
      }
      if (batches.length > 0) out.set(sessionKey, batches);
    }
  } catch {
    // 损坏时安全忽略，不阻塞启动
  }
  return out;
}

/** 原子落盘待迁移定时任务队列 */
export function savePendingScheduleMigrations(
  filePath: string,
  pending: ReadonlyMap<string, PendingScheduleMigrationBatch[]>,
): void {
  const obj: Record<string, PendingScheduleMigrationBatch[]> = {};
  for (const [key, batches] of pending.entries()) {
    if (batches.length > 0) obj[key] = batches;
  }
  const payload: PendingScheduleMigrationsFile = { schemaVersion: 1, pending: obj };
  writeJsonAtomic(filePath, payload, { indent: 2 });
}
