import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatScheduleMigrationHint,
  listAllActiveScheduleTasks,
  loadPendingScheduleMigrations,
  migrationTaskToRRule,
  readAllActiveScheduleTasks,
  readScheduleMigrations,
  retargetMigratedSchedules,
  retargetScheduleTask,
  savePendingScheduleMigrations,
  type ScheduleServiceLike,
} from './schedule-migration.ts';
import { createSessionManagerHarness, sessionSignal } from '../../tests/session-manager-harness.ts';
import { DEFAULT_PERSONA_ID } from '../features/persona-store.ts';
import type { ChatScope } from '../types.ts';

const dirs: string[] = [];
function homeWith(tasks: Record<string, unknown>): string {
  const home = mkdtempSync(join(tmpdir(), 'dsh-schedule-'));
  dirs.push(home);
  mkdirSync(join(home, 'storages'));
  writeFileSync(join(home, 'storages', 'schedule.json'), JSON.stringify({ tables: { tasks } }), 'utf8');
  return home;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const oldSession = 'old-session';

describe('schedule migration', () => {
  it('只迁移旧 session 的 active daily/weekly/cron/every 任务', () => {
    const home = homeWith({
      a: {
        sessionId: oldSession,
        status: 'active',
        record: { kind: 'daily', title: '早报', prompt: '读 RSS 写简报', time: '11:00:00.000', timeZone: 'Asia/Shanghai' },
      },
      b: {
        sessionId: oldSession,
        status: 'active',
        record: { kind: 'every', title: '新图', prompt: '查新图', everySeconds: 7200 },
      },
      c: {
        sessionId: oldSession,
        status: 'active',
        record: { kind: 'weekly', prompt: '周报', time: '20:00:00', timeZone: 'Asia/Shanghai', weekdays: [7] },
      },
      g: {
        sessionId: oldSession,
        status: 'active',
        record: { kind: 'cron', title: '同人图', prompt: '取一张', expression: '0 8,12-13 * * *', timeZone: 'Asia/Shanghai' },
      },
      h: { sessionId: oldSession, status: 'active', record: { kind: 'cron', title: '坏表达式', prompt: 'x', expression: '0 8 *' } },
      d: { sessionId: 'other', status: 'active', record: { kind: 'daily', prompt: 'x', time: '10:00:00' } },
      e: { sessionId: oldSession, status: 'inactive', record: { kind: 'daily', prompt: 'x', time: '10:00:00' } },
      f: { sessionId: oldSession, status: 'active', record: { kind: 'after', prompt: '一次性', afterSeconds: 60 } },
    });

    const tasks = readScheduleMigrations(home, oldSession);
    expect(tasks).toHaveLength(4);
    expect(tasks[0]).toMatchObject({ title: '早报', prompt: '读 RSS 写简报', daily: { time: '11:00:00.000', time_zone: 'Asia/Shanghai' } });
    expect(tasks[1]).toMatchObject({ every_seconds: 7200 });
    expect(tasks[2]).toMatchObject({ weekly: { time: '20:00:00', weekdays: [7] } });
    // cron 不迁移的话，/new 之后这类任务会一直留在旧 session 里跑，永远拿不到新 prompt
    expect(tasks[3]).toMatchObject({ cron: { expression: '0 8,12-13 * * *', time_zone: 'Asia/Shanghai' } });
  });

  it('缺失/损坏存储返回空数组，hint 为空', () => {
    expect(readScheduleMigrations(join(tmpdir(), 'no-such-dsh-home'), oldSession)).toEqual([]);
    expect(formatScheduleMigrationHint([])).toBeUndefined();
  });

  it('生成包含 schedule_create 指令和 rrule JSON 的 hint，且提醒清理旧任务防双跑', () => {
    const hint = formatScheduleMigrationHint([
      { title: '早报', prompt: '读 RSS', daily: { time: '11:00:00', time_zone: 'Asia/Shanghai' } },
    ]);
    expect(hint).toContain('schedule_list');
    expect(hint).toContain('schedule_create');
    expect(hint).toContain('/new 或人设切换');
    expect(hint).toContain('"rrule": "DTSTART;TZID=Asia/Shanghai:20260101T110000\\nRRULE:FREQ=DAILY"');
    expect(hint).toContain('"prompt": "读 RSS"');
    expect(hint).toContain('action="delete"');
  });

  it('兼容 DSH v2 target.sessionId、缺省 status 与 rrule，且 every 下限放宽至 60s', () => {
    const rrule = 'DTSTART;TZID=Asia/Shanghai:20260901T080000\nRRULE:FREQ=DAILY';
    const home = homeWith({
      v2rrule: {
        target: { kind: 'session', sessionId: oldSession },
        // v2 落盘省略 status 默认表示 active
        record: {
          id: 'schedule-v2-rrule',
          kind: 'rrule',
          title: '每日推送',
          prompt: '发日报',
          rrule,
          scheduledAt: '2026-12-05T00:00:00.000Z',
        },
        lastDelivery: {
          scheduledAt: '2026-12-04T00:00:00.000Z',
          deliveredAt: '2026-12-04T00:00:02.000Z',
          messageId: 'm1',
          targetSessionId: oldSession,
        },
      },
      v2every60: {
        target: { kind: 'session', sessionId: oldSession },
        status: 'active',
        record: { id: 'schedule-60s', kind: 'every', title: '每分钟', prompt: '心跳', everySeconds: 60 },
      },
      v2every30: {
        target: { kind: 'session', sessionId: oldSession },
        status: 'active',
        record: { id: 'schedule-30s', kind: 'every', title: '过快', prompt: '非法', everySeconds: 30 },
      },
      v2paused: {
        target: { kind: 'session', sessionId: oldSession },
        status: 'paused',
        record: { id: 'schedule-paused', kind: 'rrule', title: '已暂停', prompt: '不迁', rrule },
      },
      v2ended: {
        target: { kind: 'session', sessionId: oldSession },
        status: 'ended',
        record: { id: 'schedule-ended', kind: 'rrule', title: '已结束', prompt: '不迁', rrule },
      },
    });

    const tasks = readScheduleMigrations(home, oldSession);
    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toMatchObject({
      sourceId: 'schedule-v2-rrule',
      title: '每日推送',
      prompt: '发日报',
      rrule,
      target: 'this_session',
    });
    expect(tasks[1]).toMatchObject({
      sourceId: 'schedule-60s',
      every_seconds: 60,
      target: 'this_session',
    });

    const hint = formatScheduleMigrationHint(tasks) ?? '';
    expect(hint).toContain('"rrule": "DTSTART;TZID=Asia/Shanghai:20260901T080000\\nRRULE:FREQ=DAILY"');
    expect(hint).toContain('"rrule": "DTSTART:20260101T000000Z\\nRRULE:FREQ=MINUTELY"');
    expect(migrationTaskToRRule({ title: '周报', prompt: 'p', weekly: { time: '20:00:00', time_zone: 'Asia/Shanghai', weekdays: [1, 5] } }))
      .toBe('DTSTART;TZID=Asia/Shanghai:20260101T200000\nRRULE:FREQ=WEEKLY;BYDAY=MO,FR');
    // 非整分钟 every_seconds（如 90s）不做有损四舍五入，保留原字段交由 hint 提示模型决策
    expect(migrationTaskToRRule({ title: '90秒', prompt: 'p', every_seconds: 90 })).toBeUndefined();
    const lossyHint = formatScheduleMigrationHint([{ title: '90秒', prompt: 'p', every_seconds: 90 }]) ?? '';
    expect(lossyHint).toContain('"every_seconds": 90');
    expect(lossyHint).not.toContain('INTERVAL=2');

    // 全量归一化审计视图：含 v2 活跃任务、排除 paused/ended
    const allActive = readAllActiveScheduleTasks(home);
    expect(allActive.map((t) => t.id)).toEqual(['schedule-v2-rrule', 'schedule-60s', 'schedule-30s']);
    expect(allActive[0]).toMatchObject({
      id: 'schedule-v2-rrule',
      status: 'active',
      targetKind: 'session',
      sessionId: oldSession,
      timingKind: 'rrule',
      rrule,
      lastDeliveryAt: '2026-12-04T00:00:02.000Z',
      isLegacyV1: false,
    });
  });

  it('listAllActiveScheduleTasks 优先读取宿主 catalog() 扁平条目，失败时回退磁盘', async () => {
    const rrule = 'DTSTART;TZID=Asia/Shanghai:20260901T090000\nRRULE:FREQ=DAILY';
    const home = homeWith({
      disk: {
        sessionId: oldSession,
        record: { id: 'disk-1', kind: 'daily', title: '磁盘任务', prompt: 'p', time: '09:00:00', timeZone: 'Asia/Shanghai' },
      },
    });
    const catalog = vi.fn(async () => [
      {
        id: 'cat-1',
        kind: 'rrule',
        title: '宿主内存任务',
        prompt: 'p',
        rrule,
        scheduledAt: '2026-12-05T01:00:00.000Z',
        target: { kind: 'session', sessionId: oldSession },
        status: 'active',
        executionActive: true,
      },
      {
        id: 'cat-ended',
        kind: 'rrule',
        title: '已结束',
        prompt: 'p',
        rrule,
        scheduledAt: '2026-12-01T01:00:00.000Z',
        target: { kind: 'session', sessionId: oldSession },
        status: 'ended',
      },
    ]);

    const fromCatalog = await listAllActiveScheduleTasks({ edit: vi.fn(), catalog }, home);
    expect(fromCatalog).toHaveLength(1);
    expect(fromCatalog[0]).toMatchObject({
      id: 'cat-1',
      targetKind: 'session',
      sessionId: oldSession,
      timingKind: 'rrule',
      rrule,
      unacknowledged: true,
      isLegacyV1: false,
    });

    const failingCatalog = vi.fn(async () => { throw new Error('catalog failed'); });
    const fallback = await listAllActiveScheduleTasks({ edit: vi.fn(), catalog: failingCatalog }, home);
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toMatchObject({ id: 'disk-1', isLegacyV1: true, targetKind: 'session', sessionId: oldSession });
  });

  it('hint 每条任务都显式带上 target，并提醒重建后核对发送会话', () => {
    const home = homeWith({
      a: {
        sessionId: oldSession,
        status: 'active',
        record: { kind: 'daily', title: '早报', prompt: '读 RSS', time: '11:00:00', timeZone: 'Asia/Shanghai' },
      },
    });
    const tasks = readScheduleMigrations(home, oldSession);
    // 旧任务绑在旧会话上，重建时必须落回当前会话
    expect(tasks[0]?.target).toBe('this_session');
    const hint = formatScheduleMigrationHint(tasks) ?? '';
    // 模型照抄这个值，才不会把任务塞进一个独立新会话
    expect(hint).toContain('"target": "this_session"');
    expect(hint).toContain('schedule_edit');
    expect(hint).toContain('target.sessionId');
    expect(hint).toMatch(/不要省略/);
  });

  it('显式 new / new_once 的旧任务保留原投递方式', () => {
    const home = homeWith({
      once: {
        sessionId: oldSession,
        status: 'active',
        target: { kind: 'new_once', sessionId: oldSession, create: {} },
        record: { kind: 'cron', title: '固定会话', prompt: 'p', expression: '0 9 * * *', timeZone: 'Asia/Shanghai' },
      },
      spawn: {
        sessionId: oldSession,
        status: 'active',
        target: { kind: 'new', create: {} },
        record: { kind: 'cron', title: '独立跑', prompt: 'p', expression: '0 8 * * *', timeZone: 'Asia/Shanghai' },
      },
    });
    const byTitle = new Map(readScheduleMigrations(home, oldSession).map((t) => [t.title, t.target]));
    // 不能把「每次开新会话跑」的任务强行改成交回旧群
    expect(byTitle.get('固定会话')).toBe('new_once');
    expect(byTitle.get('独立跑')).toBe('new');
  });

  it('hint 里带上「搜图用工具、别每轮搓临时脚本」的提醒', () => {
    const hint = formatScheduleMigrationHint([
      { title: '同人图', prompt: '取一张', cron: { expression: '0 8 * * *', time_zone: 'Asia/Shanghai' } },
    ]);
    expect(hint).toContain('qqbot_fanart');
    expect(hint).toContain('tmp/');
  });

  it('记录旧任务 id，但 hint 里不暴露', () => {
    const home = homeWith({
      'schedule-a': {
        sessionId: oldSession,
        status: 'active',
        record: { id: 'schedule-a', kind: 'daily', title: '早报', prompt: '读 RSS', time: '11:00:00', timeZone: 'Asia/Shanghai' },
      },
    });
    const tasks = readScheduleMigrations(home, oldSession);
    expect(tasks[0]?.sourceId).toBe('schedule-a');
    expect(formatScheduleMigrationHint(tasks)).not.toContain('schedule-a');
  });

  it('原地改绑会话目标，新建会话类任务留给兜底', async () => {
    const edit = vi.fn(async () => ({ id: 'ok' }));
    const { retargeted, remaining } = await retargetMigratedSchedules({ edit }, [
      { title: '早报', prompt: 'x', every_seconds: 600, sourceId: 'schedule-a' },
      { title: '独立跑', prompt: 'y', every_seconds: 600, sourceId: 'schedule-b', target: 'new' },
      { title: '无 id', prompt: 'z', every_seconds: 600 },
    ], 'new-session');
    expect(retargeted).toBe(1);
    expect(remaining.map((task) => task.title)).toEqual(['独立跑', '无 id']);
    expect(edit).toHaveBeenCalledExactlyOnceWith({
      id: 'schedule-a',
      action: 'update',
      patch: { target: { kind: 'session', sessionId: 'new-session' } },
    });
  });

  it('改绑失败（含抛出异常及宿主返回非抛错错误码）不计成功并记录失败原因', async () => {
    const edit = vi.fn(async ({ id }: { id: string }) => {
      if (id === 'schedule-bad') throw new Error('target Session is archived');
      if (id === 'schedule-missing') return { id, code: 'schedule_not_found' };
      if (id === 'schedule-conflict') return { id, code: 'schedule_conflict' };
      return { id, target: { kind: 'session', sessionId: 'new-session' } };
    });
    const { retargeted, remaining, failures } = await retargetMigratedSchedules({ edit }, [
      { title: '好任务', prompt: 'x', every_seconds: 600, sourceId: 'schedule-ok' },
      { title: '坏任务', prompt: 'y', every_seconds: 600, sourceId: 'schedule-bad' },
      { title: '缺失任务', prompt: 'z', every_seconds: 600, sourceId: 'schedule-missing' },
      { title: '冲突任务', prompt: 'w', every_seconds: 600, sourceId: 'schedule-conflict' },
    ], 'new-session');
    expect(retargeted).toBe(1);
    expect(remaining.map((task) => task.title)).toEqual(['坏任务', '缺失任务', '冲突任务']);
    expect(failures).toEqual([
      { taskId: 'schedule-bad', title: '坏任务', reason: 'target Session is archived' },
      { taskId: 'schedule-missing', title: '缺失任务', reason: 'schedule_not_found' },
      { taskId: 'schedule-conflict', title: '冲突任务', reason: 'schedule_conflict' },
    ]);
    expect(formatScheduleMigrationHint(remaining)).toContain('坏任务');
    expect(formatScheduleMigrationHint(remaining)).toContain('冲突任务');

    expect(await retargetScheduleTask({ edit }, 'schedule-conflict', 'new-session')).toEqual({
      ok: false,
      reason: 'schedule_conflict',
    });
    expect(await retargetScheduleTask({ edit }, 'schedule-ok', 'new-session')).toEqual({ ok: true });
  });

  it('待迁移队列轻量持久化落盘与重启加载', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-pending-sched-'));
    dirs.push(dir);
    const file = join(dir, 'pending-schedule-migrations.json');
    const pending = new Map([
      ['qqbot:app:group:g1', [{ oldSessionId: 'old-1', tasks: [{ sourceId: 's1', title: '早报', prompt: 'p', rrule: 'DTSTART:20260101T000000Z\nRRULE:FREQ=DAILY' }] }]],
    ]);
    savePendingScheduleMigrations(file, pending);
    const loaded = loadPendingScheduleMigrations(file);
    expect(loaded.get('qqbot:app:group:g1')).toEqual(pending.get('qqbot:app:group:g1'));
    expect(loadPendingScheduleMigrations(join(dir, 'missing.json')).size).toBe(0);
  });
});

describe('人设切换复用真实会话重建与定时任务迁移', () => {
  const key = 'qqbot:app:group:g1';
  const hash = createHash('sha256').update(key).digest('hex');
  const derivedSession = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
  const cronTask = (id: string, sessionId: string) => ({
    sessionId,
    status: 'active',
    record: { id, kind: 'cron', title: id, prompt: '取一张', expression: '0 8 * * *', timeZone: 'Asia/Shanghai' },
  });

  function harness(options: { live?: boolean; stored?: boolean; targetSession?: string; scope?: ChatScope } = {}) {
    const key = `qqbot:app:${options.scope ?? 'group'}:g1`;
    let current = DEFAULT_PERSONA_ID;
    const personaSessions = new Map<string, string>();
    if (options.targetSession !== undefined) personaSessions.set('maid', options.targetSession);
    const ids = new Map(options.stored ? [[key, oldSession]] : []);
    const editTask = vi.fn(async () => ({ id: 'ok' }));
    const cancel = vi.fn();
    const dispose = vi.fn(async () => {});
    const record = { sessionId: oldSession, agent: { session: { id: oldSession }, status: 'idle', cancel }, handle: { dispose } };
    const manager = createSessionManagerHarness({
      config: { appId: 'app' },
      sessions: new Map(options.live ? [[key, record]] : []),
      retiredSessionIds: new Map(),
      personaStore: {
        currentId: () => current,
        rememberSession: (_group: string, persona: string, session: string) => { personaSessions.set(persona, session); },
        select: (_group: string, persona: string) => { current = persona; },
        sessionFor: (_group: string, persona: string) => personaSessions.get(persona),
      },
      modelResolver: {
        getOverride: vi.fn(),
        getSessionId: (sessionKey: string) => ids.get(sessionKey),
        setSessionId: (sessionKey: string, id: string) => { ids.set(sessionKey, id); },
      },
      ctx: { get: (name: string) => name === 'schedule' ? { edit: editTask } : undefined },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    return { manager, editTask, cancel, dispose, personaSessions };
  }

  it.each([
    { live: true, stored: false, source: oldSession },
    { live: false, stored: true, source: oldSession },
    { live: false, stored: false, source: derivedSession },
  ])('切换新人人设捕获 cron，改绑到新会话且只处理一次：%j', async ({ live, stored, source }) => {
    vi.stubEnv('DSH_HOME', homeWith({ 'source-cron': cronTask('source-cron', source) }));
    const { manager, editTask, personaSessions } = harness({ live, stored });
    expect(await manager.switchPersona('g1', 'maid')).toBe('ok');
    expect(personaSessions.get(DEFAULT_PERSONA_ID)).toBe(source);
    const newSession = manager.sessionIdFor('group', 'g1');
    expect(newSession).not.toBe(source);
    // 切换本身不改绑：新会话还没说话，旧任务继续在新会话可用
    expect(editTask).not.toHaveBeenCalled();
    // 全部改绑成功，就不再让模型重建
    expect(await manager.takeScheduleMigration('group', 'g1')).toBeUndefined();
    expect(editTask).toHaveBeenCalledExactlyOnceWith({
      id: 'source-cron',
      action: 'update',
      patch: { target: { kind: 'session', sessionId: newSession } },
    });
    expect(await manager.takeScheduleMigration('group', 'g1')).toBeUndefined();
    expect(editTask).toHaveBeenCalledTimes(1);
  });

  it('切回旧人设会话也改绑离开会话的任务，不动目标会话已有任务', async () => {
    vi.stubEnv('DSH_HOME', homeWith({
      'source-cron': cronTask('source-cron', oldSession),
      'target-cron': cronTask('target-cron', 'maid-session'),
    }));
    const { manager, editTask } = harness({ live: true, targetSession: 'maid-session' });
    expect(await manager.switchPersona('g1', 'maid')).toBe('ok');
    expect(manager.sessionIdFor('group', 'g1')).toBe('maid-session');
    expect(await manager.takeScheduleMigration('group', 'g1')).toBeUndefined();
    expect(editTask).toHaveBeenCalledExactlyOnceWith({
      id: 'source-cron',
      action: 'update',
      patch: { target: { kind: 'session', sessionId: 'maid-session' } },
    });
  });

  it('私聊切换复用目标会话并迁移定时任务，不切走同 openid 的群聊会话', async () => {
    vi.stubEnv('DSH_HOME', homeWith({
      'source-cron': cronTask('source-cron', oldSession),
      'target-cron': cronTask('target-cron', 'maid-session'),
    }));
    const { manager, editTask, cancel, dispose } = harness({ live: true, targetSession: 'maid-session', scope: 'c2c' });
    expect(await manager.switchPersona('g1', 'maid', 'c2c')).toBe('ok');
    expect(manager.sessionIdFor('c2c', 'g1')).toBe('maid-session');
    expect(manager.sessionIdFor('group', 'g1')).toBe(derivedSession);
    expect(cancel).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(await manager.takeScheduleMigration('group', 'g1')).toBeUndefined();
    expect(await manager.takeScheduleMigration('c2c', 'g1')).toBeUndefined();
    expect(editTask).toHaveBeenCalledExactlyOnceWith({
      id: 'source-cron',
      action: 'update',
      patch: { target: { kind: 'session', sessionId: 'maid-session' } },
    });
  });

  it('未注入前 A→B→A 时保留 A 自己的 cron，只迁移 B 的任务', async () => {
    vi.stubEnv('DSH_HOME', homeWith({
      'source-cron': cronTask('source-cron', oldSession),
      'target-cron': cronTask('target-cron', 'maid-session'),
    }));
    const { manager, editTask } = harness({ live: true, targetSession: 'maid-session' });
    await manager.switchPersona('g1', 'maid');
    await manager.switchPersona('g1', DEFAULT_PERSONA_ID);
    expect(manager.sessionIdFor('group', 'g1')).toBe(oldSession);
    expect(await manager.takeScheduleMigration('group', 'g1')).toBeUndefined();
    // 只改绑从 maid 会话离开的那条，A 自己的 cron 不动
    expect(editTask).toHaveBeenCalledExactlyOnceWith({
      id: 'target-cron',
      action: 'update',
      patch: { target: { kind: 'session', sessionId: oldSession } },
    });
  });

  it('连续往返后再次切走，同一个 cron 只注入一次', async () => {
    vi.stubEnv('DSH_HOME', homeWith({ 'source-cron': cronTask('source-cron', oldSession) }));
    const { manager, editTask } = harness({ live: true, targetSession: 'maid-session' });
    await manager.switchPersona('g1', 'maid');
    await manager.switchPersona('g1', DEFAULT_PERSONA_ID);
    await manager.switchPersona('g1', 'maid');
    expect(await manager.takeScheduleMigration('group', 'g1')).toBeUndefined();
    expect(editTask).toHaveBeenCalledTimes(1);
    expect(editTask).toHaveBeenCalledWith({
      id: 'source-cron',
      action: 'update',
      patch: { target: { kind: 'session', sessionId: 'maid-session' } },
    });
  });

  it('/new 在默认派生会话不在内存时同样捕获 cron，并同步更新 persona-state 当前人设 sessionId', async () => {
    vi.stubEnv('DSH_HOME', homeWith({ 'source-cron': cronTask('source-cron', derivedSession) }));
    const { manager, editTask, personaSessions } = harness();
    await manager.remove('group', 'g1', 'new-session');
    expect(personaSessions.get(DEFAULT_PERSONA_ID)).toBe('new-session');
    expect(await manager.takeScheduleMigration('group', 'g1')).toBeUndefined();
    expect(editTask).toHaveBeenCalledExactlyOnceWith({
      id: 'source-cron',
      action: 'update',
      patch: { target: { kind: 'session', sessionId: manager.sessionIdFor('group', 'g1') } },
    });
  });

  it('切回磁盘上已存在的人设会话时，在 remove() 阶段即可直接原地改绑且不再留待下一条消息', async () => {
    vi.stubEnv('DSH_HOME', homeWith({
      'source-v2': {
        target: { kind: 'session', sessionId: oldSession },
        record: {
          id: 'source-v2',
          kind: 'rrule',
          title: '每日推送',
          prompt: '推一条',
          rrule: 'DTSTART;TZID=Asia/Shanghai:20260901T080000\nRRULE:FREQ=DAILY',
        },
      },
    }));
    const { manager, editTask } = harness({ live: true, targetSession: 'maid-session' });
    // 模拟宿主 sessionPersistence.stat 证实目标人设会话 maid-session 已落盘存在
    const baseGet = (manager as unknown as { ctx: { get(name: string): unknown } }).ctx.get;
    (manager as unknown as { ctx: { get(name: string): unknown } }).ctx = {
      get: (name: string) => name === 'sessionPersistence'
        ? { stat: vi.fn(async (id: string) => (id === 'maid-session' ? { header: { id } } : undefined)) }
        : baseGet(name),
    };
    expect(await manager.switchPersona('g1', 'maid')).toBe('ok');
    expect(editTask).toHaveBeenCalledExactlyOnceWith({
      id: 'source-v2',
      action: 'update',
      patch: { target: { kind: 'session', sessionId: 'maid-session' } },
    });
    // 已完成改绑，后续消息不再重复调 edit
    expect(await manager.takeScheduleMigration('group', 'g1')).toBeUndefined();
    expect(editTask).toHaveBeenCalledTimes(1);
  });
});

describe('SessionManager schedule migration', () => {
  const newSession = 'new-session';
  function harness(schedule: ScheduleServiceLike | undefined) {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const manager = createSessionManagerHarness({
      logger,
      ctx: { get: (name: string) => name === 'schedule' ? schedule : undefined },
      sessionKey: (scope: string, peerId: string) => `${scope}:${peerId}`,
      sessionIdFor: () => newSession,
    });
    return {
      capture: (oldSessionId: string) => manager['schedules'].capture('group:g1', oldSessionId),
      take: () => manager.takeScheduleMigration('group', 'g1'),
      logger,
    };
  }

  const dailyTask = (id: string, sessionId: string) => ({
    sessionId,
    status: 'active',
    record: { id, kind: 'daily', title: `早报-${id}`, prompt: '读 RSS', time: '11:00:00', timeZone: 'Asia/Shanghai' },
  });

  it('/new 后把旧会话的任务原地改绑到新会话，不用模型重建', async () => {
    vi.stubEnv('DSH_HOME', homeWith({
      'schedule-a': dailyTask('schedule-a', oldSession),
      'schedule-cron': { sessionId: oldSession, status: 'active', record: { id: 'schedule-cron', kind: 'cron', prompt: 'c' } },
      'schedule-other': dailyTask('schedule-other', 'other'),
    }));
    const edit = vi.fn(async () => ({ id: 'ok' }));
    const { capture, take } = harness({ edit });

    capture(oldSession);
    // 捕获阶段不动任务：新会话还没接手，旧任务继续生效
    expect(edit).not.toHaveBeenCalled();

    expect(await take()).toBeUndefined();
    // cron 表达式不合法的那条不参与迁移，other 会话的任务不动
    expect(edit).toHaveBeenCalledExactlyOnceWith({
      id: 'schedule-a',
      action: 'update',
      patch: { target: { kind: 'session', sessionId: newSession } },
    });

    // 只处理一次
    expect(await take()).toBeUndefined();
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it('改绑失败的任务才交给模型重建', async () => {
    vi.stubEnv('DSH_HOME', homeWith({
      'schedule-a': dailyTask('schedule-a', oldSession),
      'schedule-b': dailyTask('schedule-b', oldSession),
    }));
    const edit = vi.fn(async ({ id }: { id: string }) => {
      if (id === 'schedule-b') throw new Error('target Session is archived');
      return { id };
    });
    const { capture, take } = harness({ edit });
    capture(oldSession);
    const hint = await take();
    expect(hint).toContain('早报-schedule-b');
    expect(hint).not.toContain('早报-schedule-a');
    expect(edit).toHaveBeenCalledTimes(2);
  });

  it('立即改绑等待宿主时再次 /new，保留新增批次，首次入站等待迁移锁', async () => {
    vi.stubEnv('DSH_HOME', homeWith({
      'schedule-a': dailyTask('schedule-a', oldSession),
      'schedule-b': dailyTask('schedule-b', 'middle'),
    }));
    const { promise: wait, resolve: finish } = sessionSignal();
    const edit = vi.fn(async ({ id }: { id: string }) => {
      if (id === 'schedule-a') await wait;
      return { id };
    });
    const manager = createSessionManagerHarness({
      sessionKey: () => 'k',
      sessionIdFor: () => 'latest',
      ctx: { get: () => ({ edit }) },
    });
    const queue = manager['schedules'];
    queue.capture('k', oldSession);
    const moving = queue.immediate('k', oldSession, 'middle', {
      service: () => ({ edit }), currentId: () => 'middle', healthy: async () => true,
    });
    await vi.waitFor(() => expect(edit).toHaveBeenCalledOnce());
    queue.capture('k', 'middle');
    const taking = manager.takeScheduleMigration('group', 'g1');
    await Promise.resolve();
    expect(edit).toHaveBeenCalledOnce();
    finish();
    await moving;
    expect(await taking).toBeUndefined();
    expect(edit).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenLastCalledWith({
      id: 'schedule-b', action: 'update', patch: { target: { kind: 'session', sessionId: 'latest' } },
    });
  });

  it('改绑期间重新捕获同一来源时只清掉成功的任务，保留失败项、同名新任务和新来源', async () => {
    const queue = createSessionManagerHarness({})['schedules'];
    const original = { sourceId: 'a', title: '早报', prompt: '已改绑' };
    const failed = { sourceId: 'b', title: '早报', prompt: '重试' };
    queue.capture('k', oldSession, [original, failed]);
    const edit = vi.fn(async ({ id }: { id: string }) => {
      if (id === 'b') throw new Error('schedule_conflict');
      queue.capture('k', oldSession, [
        { ...original, title: '已改名' }, { ...failed }, { ...original, sourceId: 'c' },
        { title: '早报', prompt: '缺少 ID' },
      ]);
      queue.capture('k', 'middle', [{ ...original }]);
      return { id };
    });
    await queue.immediate('k', oldSession, 'middle', {
      service: () => ({ edit }), currentId: () => 'middle', healthy: async () => true,
    });
    const retry = vi.fn(async ({ id }: { id: string }) => ({ id }));
    const hint = await queue.take('k', () => ({ edit: retry }), () => newSession);
    expect(retry.mock.calls.map(([task]) => task.id)).toEqual(['b', 'c', 'a']);
    expect(hint).toContain('缺少 ID');
  });

  it('连续 /new 时不丢前一批', async () => {
    vi.stubEnv('DSH_HOME', homeWith({ 'schedule-a': dailyTask('schedule-a', oldSession) }));
    const edit = vi.fn(async () => ({ id: 'ok' }));
    const { capture, take } = harness({ edit });

    capture(oldSession);
    capture('middle-session-without-tasks');
    expect(await take()).toBeUndefined();
    expect(edit).toHaveBeenCalledWith({
      id: 'schedule-a',
      action: 'update',
      patch: { target: { kind: 'session', sessionId: newSession } },
    });
  });

  it('同一来源被反复捕获时只保留一批任务', async () => {
    vi.stubEnv('DSH_HOME', homeWith({ 'schedule-a': dailyTask('schedule-a', oldSession) }));
    const { capture, take } = harness(undefined);
    capture(oldSession);
    capture(oldSession);
    expect((await take())?.match(/"title": "早报-schedule-a"/g)).toHaveLength(1);
  });

  it('重复捕获刷新来源快照，不复活已经删掉的任务', async () => {
    const home = homeWith({ 'schedule-a': dailyTask('schedule-a', oldSession) });
    vi.stubEnv('DSH_HOME', home);
    const { capture, take } = harness(undefined);
    capture(oldSession);
    writeFileSync(join(home, 'storages', 'schedule.json'), JSON.stringify({ tables: { tasks: {} } }), 'utf8');
    capture(oldSession);
    expect(await take()).toBeUndefined();
  });

  it('没有 schedule 服务时仍给出 hint 并告警', async () => {
    vi.stubEnv('DSH_HOME', homeWith({ 'schedule-a': dailyTask('schedule-a', oldSession) }));
    const { capture, take, logger } = harness(undefined);
    capture(oldSession);
    expect(await take()).toContain('早报-schedule-a');
    expect(logger.warn).toHaveBeenCalled();
  });
});
