import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImQQBotConfig } from '../config.ts';
import { DEFAULT_PERSONA_ID, PersonaStore } from '../features/persona-store.ts';
import { ARCHIVED_SESSION_NOTICE, SESSION_BUSY_NOTICE } from '../shared/session-notice.ts';
import { handleInbound, sessionFailureReply } from '../transport/inbound.ts';
import { SessionArchivedError, SessionBusyError } from './errors.ts';
import { SessionManager } from './session-manager.ts';
import type { DshAgent, DshAgentRegistry } from './types.ts';

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function derivedIdFor(sessionKey: string): string {
  const hash = createHash('sha256').update(sessionKey).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

function makeFakeAgent(sessionId: string): DshAgent {
  return {
    id: sessionId,
    ctx: { on: vi.fn(() => () => {}), get: vi.fn(() => undefined) } as unknown as Context,
    status: 'idle',
    session: {
      id: sessionId,
      snapshotEvents: () => [],
      requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    },
    cancel: vi.fn(),
    followup: vi.fn(),
    whenIdle: vi.fn(async () => {}),
    runMaintenance: vi.fn(async (task) => task(new AbortController().signal)),
  };
}

function makeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function makeConfig(overrides: Partial<ImQQBotConfig> = {}): ImQQBotConfig {
  return {
    appId: 'app-test',
    appSecret: 'secret',
    provider: 'p',
    model: 'm',
    cwd: process.cwd(),
    sessionIdleTimeout: 3_600_000,
    historyLimit: 10,
    vision: {
      enabled: false,
      native: false,
      provider: '',
      model: '',
      defaultPrompt: '',
      maxBytes: 10_000_000,
      maxTokens: 1000,
      timeoutMs: 10_000,
    },
    access: {
      c2cMode: 'open',
      c2cAllow: [],
      groupMode: 'open',
      groupAllow: [],
    },
    ...overrides,
  } as unknown as ImQQBotConfig;
}

describe('SessionManager 定时任务全链路与宿主 schedule/resolve-agent', () => {
  it('resolveScheduleAgent 接管本 bot 当前活跃 QQ 会话（含 model-prefs / 派生默认 ID），非活跃/旧人设/Web/孤儿会话放行 next()', async () => {
    const dir = makeTempDir('sm-resolve-');
    const prefsPath = join(dir, 'model-prefs.json');
    const groupActiveSid = '11111111-1111-4111-8111-111111111111';
    const groupOldPersonaSid = '22222222-2222-4222-8222-222222222222';
    const otherAppSid = '33333333-3333-4333-8333-333333333333';
    const c2cDerivedSid = derivedIdFor('qqbot:app-test:c2c:owner-1');

    writeFileSync(prefsPath, JSON.stringify({
      overrides: {},
      sessionIds: {
        'qqbot:app-test:group:g1': groupActiveSid,
        'qqbot:other-app:group:g9': otherAppSid,
      },
      presets: {},
    }), 'utf8');

    const personaDir = join(dir, 'personas');
    mkdirSync(personaDir, { recursive: true });
    writeFileSync(join(personaDir, 'maid.md'), '女仆人设正文', 'utf8');
    const statePath = join(dir, 'persona-state.json');
    writeFileSync(statePath, JSON.stringify({
      groups: { g1: 'maid' },
      sessions: { g1: { default: groupOldPersonaSid, maid: groupActiveSid } },
      direct: {},
      directSessions: {},
    }), 'utf8');
    const personaStore = new PersonaStore({ dir: personaDir, statePath });

    const resumedAgents = new Map<string, DshAgent>();
    const agents: DshAgentRegistry = {
      get: vi.fn((sid: string) => resumedAgents.get(sid)),
      resume: vi.fn(async ({ resumeSessionId }) => {
        const agent = makeFakeAgent(resumeSessionId);
        resumedAgents.set(resumeSessionId, agent);
        return { agent, dispose: vi.fn(async () => {}) };
      }),
      create: vi.fn(async ({ sessionId }) => {
        const agent = makeFakeAgent(sessionId);
        return { agent, dispose: vi.fn(async () => {}) };
      }),
    };

    const ctx = {
      on: vi.fn(() => () => {}),
      get: vi.fn(() => undefined),
      inject: vi.fn(),
    } as unknown as Context;

    const config = makeConfig({ ownerOpenid: 'owner-1' });
    const logger = makeLogger();
    const manager = new SessionManager(ctx, agents, config, logger, { prefsPath, memoryDir: join(dir, 'memory') });
    manager.personaStore = personaStore;
    // 同步 modelResolver 内存态（模拟重启前/后已有 groupActiveSid）
    (manager as unknown as { modelResolver: Record<string, unknown> }).modelResolver = {
      setSessionId: vi.fn(),
      getSessionId: (key: string) => (key === 'qqbot:app-test:group:g1' ? groupActiveSid : undefined),
      getResumeRoute: () => undefined,
      getExplicitRoute: () => undefined,
      getPreset: () => undefined,
    };

    // 1. 本 bot 活跃群绑定（来自 model-prefs + persona-state）：恢复并注册进 sessions，不调用 next()
    const nextGroup = vi.fn(async () => makeFakeAgent('web-fallback'));
    const resolvedGroup = await manager.resolveScheduleAgent(groupActiveSid, nextGroup);
    expect(nextGroup).not.toHaveBeenCalled();
    expect(resolvedGroup.session.id).toBe(groupActiveSid);
    const groupRec = manager.getSessionRecord('group', 'g1');
    expect(groupRec?.replyTarget).toEqual({ scope: 'group', targetId: 'g1' });
    expect(groupRec?.agent).toBe(resolvedGroup);

    // 1b. 再次唤醒已在线会话：直接复用并保留已有 replyTarget.msgId
    groupRec!.replyTarget = { scope: 'group', targetId: 'g1', msgId: 'recent-msg-1' };
    const resolvedAgain = await manager.resolveScheduleAgent(groupActiveSid, nextGroup);
    expect(resolvedAgain).toBe(resolvedGroup);
    expect(manager.getSessionRecord('group', 'g1')?.replyTarget.msgId).toBe('recent-msg-1');
    expect(agents.resume).toHaveBeenCalledTimes(1);

    // 2. 本 bot 活跃私聊派生默认 ID（未写过 model-prefs，靠 ownerOpenid 派生反查）：同样接管
    const nextC2c = vi.fn(async () => makeFakeAgent('web-fallback'));
    const resolvedC2c = await manager.resolveScheduleAgent(c2cDerivedSid, nextC2c);
    expect(nextC2c).not.toHaveBeenCalled();
    expect(resolvedC2c.session.id).toBe(c2cDerivedSid);
    expect(manager.getSessionRecord('c2c', 'owner-1')?.replyTarget).toEqual({ scope: 'c2c', targetId: 'owner-1' });

    // 3. 旧人设非活跃 sessionId：必须放行 next()，绝不劫持
    const webAgentOld = makeFakeAgent(groupOldPersonaSid);
    const nextOld = vi.fn(async () => webAgentOld);
    expect(await manager.resolveScheduleAgent(groupOldPersonaSid, nextOld)).toBe(webAgentOld);
    expect(nextOld).toHaveBeenCalledOnce();

    // 4. Web 会话 / 未绑定孤儿 / 其他 appId 会话：全部放行 next()
    for (const nonOwned of ['web-session-001', 'orphan-session-999', otherAppSid]) {
      const fallback = makeFakeAgent(nonOwned);
      const nextFn = vi.fn(async () => fallback);
      expect(await manager.resolveScheduleAgent(nonOwned, nextFn)).toBe(fallback);
      expect(nextFn).toHaveBeenCalledOnce();
    }

    await manager.disposeAll();

    // 5. disposing 后不再接管，直接放行 next()
    const afterDispose = makeFakeAgent(groupActiveSid);
    const nextDisposed = vi.fn(async () => afterDispose);
    expect(await manager.resolveScheduleAgent(groupActiveSid, nextDisposed)).toBe(afterDispose);
    expect(nextDisposed).toHaveBeenCalledOnce();
  });

  it('resolveScheduleAgent 对并发同 sessionId 唤醒做去重，只调用一次 agents.resume', async () => {
    const dir = makeTempDir('sm-concurrent-');
    const c2cDerivedSid = derivedIdFor('qqbot:app-test:c2c:owner-concurrent');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });

    const agents: DshAgentRegistry = {
      get: vi.fn(() => undefined),
      resume: vi.fn(async ({ resumeSessionId }) => {
        await gate;
        const agent = makeFakeAgent(resumeSessionId);
        return { agent, dispose: vi.fn(async () => {}) };
      }),
      create: vi.fn(),
    };
    const ctx = { on: vi.fn(() => () => {}), get: vi.fn(() => undefined), inject: vi.fn() } as unknown as Context;
    const manager = new SessionManager(ctx, agents, makeConfig({ ownerOpenid: 'owner-concurrent' }), makeLogger(), {
      prefsPath: join(dir, 'empty-prefs.json'),
      memoryDir: join(dir, 'memory'),
    });

    const next = vi.fn(async () => makeFakeAgent('fallback'));
    const p1 = manager.resolveScheduleAgent(c2cDerivedSid, next);
    const p2 = manager.resolveScheduleAgent(c2cDerivedSid, next);
    release();
    const [a1, a2] = await Promise.all([p1, p2]);
    expect(a1).toBe(a2);
    expect(agents.resume).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();

    await manager.disposeAll();
  });

  it('重启后从轻量持久化文件恢复待迁移队列，且 inbound 先 getOrCreate 再原地改绑', async () => {
    const dir = makeTempDir('sm-persist-');
    const dshHome = join(dir, 'dsh');
    mkdirSync(join(dshHome, 'storages'), { recursive: true });
    const oldSessionId = derivedIdFor('qqbot:app-test:c2c:u1');
    const newSessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    writeFileSync(join(dshHome, 'storages', 'schedule.json'), JSON.stringify({
      version: 2,
      tables: {
        tasks: {
          'sched-1': {
            target: { kind: 'session', sessionId: oldSessionId },
            record: {
              id: 'sched-1',
              kind: 'rrule',
              title: '每日简报',
              prompt: '整理新闻',
              rrule: 'DTSTART;TZID=Asia/Shanghai:20260901T080000\nRRULE:FREQ=DAILY',
              scheduledAt: '2026-12-05T00:00:00.000Z',
            },
          },
        },
      },
    }), 'utf8');
    vi.stubEnv('DSH_HOME', dshHome);

    const pendingFile = join(dir, 'pending-schedule-migrations.json');
    const prefsPath = join(dir, 'model-prefs.json');
    const createdSessions = new Set<string>();
    const order: string[] = [];

    const edit = vi.fn(async (req: { id: string; patch: { target: { sessionId: string } } }) => {
      order.push(`edit:${req.patch.target.sessionId}`);
      // 模拟真实 DSH validateTarget：目标 session 尚未创建时直接抛错拒绝
      if (!createdSessions.has(req.patch.target.sessionId)) {
        throw new Error(`target Session "${req.patch.target.sessionId}" does not exist.`);
      }
      return { id: req.id, target: req.patch.target };
    });

    const ctx = {
      on: vi.fn(() => () => {}),
      get: vi.fn((name: string) => (name === 'schedule' ? { edit } : undefined)),
      inject: vi.fn(),
    } as unknown as Context;

    const makeAgents = (): DshAgentRegistry => ({
      get: vi.fn(() => undefined),
      resume: vi.fn(async () => { throw new Error('not found'); }),
      create: vi.fn(async ({ sessionId }) => {
        order.push(`create:${sessionId}`);
        createdSessions.add(sessionId);
        const agent = makeFakeAgent(sessionId);
        return { agent, dispose: vi.fn(async () => {}) };
      }),
    });

    const storedIds = new Map<string, string>();
    const wireStubModelResolver = (mgr: SessionManager) => {
      (mgr as unknown as { modelResolver: Record<string, unknown> }).modelResolver = {
        getSessionId: (k: string) => storedIds.get(k),
        setSessionId: (k: string, id: string) => { storedIds.set(k, id); },
        getEffectiveRoute: () => ({ provider: 'p', model: 'm' }),
        getResumeRoute: () => ({ provider: 'p', model: 'm' }),
        getExplicitRoute: () => undefined,
        getPreset: () => undefined,
      };
    };

    // 实例 1：执行 /new（目标 newSessionId 尚未落盘，待迁移批次落盘到 pendingFile）
    const manager1 = new SessionManager(ctx, makeAgents(), makeConfig(), makeLogger(), {
      pendingScheduleMigrationsFile: pendingFile,
      prefsPath,
    });
    wireStubModelResolver(manager1);
    await manager1.remove('c2c', 'u1', newSessionId);
    expect(edit).not.toHaveBeenCalled();
    await manager1.disposeAll();

    // 模拟进程重启：新建实例 2 从 pendingFile 恢复队列
    const agents2 = makeAgents();
    const manager2 = new SessionManager(ctx, agents2, makeConfig(), makeLogger(), {
      pendingScheduleMigrationsFile: pendingFile,
      prefsPath,
    });
    wireStubModelResolver(manager2);

    const mwCtx = {
      signal: new AbortController().signal,
      message: {
        rawEventType: 'C2C_MESSAGE_CREATE',
        kind: 'c2c',
        senderId: 'u1',
        content: '你好',
        messageId: 'msg-1',
        timestamp: new Date().toISOString(),
      },
      state: {},
      bot: { sendMarkdown: vi.fn() },
    } as unknown as MiddlewareContext;

    await handleInbound(mwCtx, manager2, makeConfig(), makeLogger());

    // 严格先 create 新会话，再 edit 改绑，且一次性成功不注入重建 hint
    expect(order).toEqual([`create:${newSessionId}`, `edit:${newSessionId}`]);
    expect(edit).toHaveBeenCalledTimes(1);
    const createdAgent = (await vi.mocked(agents2.create).mock.results[0]!.value).agent as DshAgent;
    const sentMsg = vi.mocked(createdAgent.followup).mock.calls[0]?.[0] as { content: Array<{ text?: string }> };
    const sentText = sentMsg.content.map((c) => c.text ?? '').join('\n');
    expect(sentText).toContain('你好');
    expect(sentText).not.toContain('[SCHEDULE MIGRATION AFTER SESSION SWITCH]');

    await manager2.disposeAll();
  });

  it('inbound 在 getOrCreate 失败时不消费待迁移队列；改绑返回非抛错错误码时把兜底重建 hint 拼进用户消息', async () => {
    const dir = makeTempDir('sm-inbound-fallback-');
    const dshHome = join(dir, 'dsh');
    mkdirSync(join(dshHome, 'storages'), { recursive: true });
    const oldSessionId = derivedIdFor('qqbot:app-test:c2c:u2');
    const newSessionId = 'cccccccc-dddd-4eee-8fff-000000000000';
    writeFileSync(join(dshHome, 'storages', 'schedule.json'), JSON.stringify({
      version: 2,
      tables: {
        tasks: {
          'sched-conflict': {
            target: { kind: 'session', sessionId: oldSessionId },
            record: {
              id: 'sched-conflict',
              kind: 'rrule',
              title: '每日巡检',
              prompt: '检查服务状态',
              rrule: 'DTSTART;TZID=Asia/Shanghai:20260901T090000\nRRULE:FREQ=DAILY',
              scheduledAt: '2026-12-05T01:00:00.000Z',
            },
          },
        },
      },
    }), 'utf8');
    vi.stubEnv('DSH_HOME', dshHome);

    let failCreate = true;
    const edit = vi.fn(async ({ id }: { id: string }) => ({ id, code: 'schedule_conflict' }));
    const ctx = {
      on: vi.fn(() => () => {}),
      get: vi.fn((name: string) => (name === 'schedule' ? { edit } : undefined)),
      inject: vi.fn(),
    } as unknown as Context;
    const agents: DshAgentRegistry = {
      get: vi.fn(() => undefined),
      resume: vi.fn(async () => { throw new Error('not found'); }),
      create: vi.fn(async ({ sessionId }) => {
        if (failCreate) throw new Error('temporary host error');
        return { agent: makeFakeAgent(sessionId), dispose: vi.fn(async () => {}) };
      }),
    };
    const manager = new SessionManager(ctx, agents, makeConfig(), makeLogger(), {
      pendingScheduleMigrationsFile: join(dir, 'pending.json'),
      prefsPath: join(dir, 'prefs.json'),
    });
    const storedIds = new Map<string, string>();
    (manager as unknown as { modelResolver: Record<string, unknown> }).modelResolver = {
      getSessionId: (k: string) => storedIds.get(k),
      setSessionId: (k: string, id: string) => { storedIds.set(k, id); },
      getEffectiveRoute: () => ({ provider: 'p', model: 'm' }),
      getResumeRoute: () => ({ provider: 'p', model: 'm' }),
      getExplicitRoute: () => undefined,
      getPreset: () => undefined,
    };

    await manager.remove('c2c', 'u2', newSessionId);

    const makeMwCtx = () => ({
      signal: new AbortController().signal,
      message: {
        rawEventType: 'C2C_MESSAGE_CREATE',
        kind: 'c2c',
        senderId: 'u2',
        content: '在吗',
        messageId: 'msg-2',
        timestamp: new Date().toISOString(),
      },
      state: {},
      bot: { sendMarkdown: vi.fn(async () => {}) },
    } as unknown as MiddlewareContext);

    // 第一次入站 getOrCreate 失败：不能消费待迁移队列，也不调用 schedule.edit
    await handleInbound(makeMwCtx(), manager, makeConfig(), makeLogger());
    expect(edit).not.toHaveBeenCalled();

    // 第二次入站 getOrCreate 成功：触发 schedule.edit，收到 schedule_conflict 后拼入 rrule 重建 hint
    failCreate = false;
    await handleInbound(makeMwCtx(), manager, makeConfig(), makeLogger());
    expect(edit).toHaveBeenCalledTimes(1);
    const createdAgent = (await vi.mocked(agents.create).mock.results[1]!.value).agent as DshAgent;
    const sentMsg = vi.mocked(createdAgent.followup).mock.calls[0]?.[0] as { content: Array<{ text?: string }> };
    const sentText = sentMsg.content.map((c) => c.text ?? '').join('\n');
    expect(sentText).toContain('[SCHEDULE MIGRATION AFTER SESSION SWITCH]');
    expect(sentText).toContain('每日巡检');
    expect(sentText).toContain('DTSTART;TZID=Asia/Shanghai:20260901T090000\\nRRULE:FREQ=DAILY');
    expect(sentText).toContain('在吗');

    await manager.disposeAll();
  });

  it('probeSessionHealth 正确区分 live/ok、missing、corrupt 三种状态', async () => {
    const dir = makeTempDir('sm-probe-');
    const liveAgent = makeFakeAgent('live-s');
    const agents: DshAgentRegistry = {
      get: vi.fn((sid: string) => (sid === 'live-s' ? liveAgent : undefined)),
      resume: vi.fn(),
      create: vi.fn(),
    };
    const closeOk = vi.fn(async () => {});
    const closeBad = vi.fn(async () => {});
    const persistence = {
      stat: vi.fn(async (sid: string) => {
        if (sid === 'ok-disk') return { header: { id: sid } };
        if (sid === 'corrupt-body') return { header: { id: sid } };
        if (sid === 'corrupt-header') throw new Error('SessionPersistenceCorruptionError: bad json');
        if (sid === 'missing-err') {
          const err = new Error('session not found');
          err.name = 'SessionPersistenceNotFoundError';
          throw err;
        }
        return undefined;
      }),
      open: vi.fn(async (sid: string) => {
        if (sid === 'corrupt-body') {
          return {
            read: vi.fn(async () => { throw new Error('zstd frame corrupt'); }),
            close: closeBad,
          };
        }
        return {
          read: vi.fn(async () => ({ events: [] })),
          close: closeOk,
        };
      }),
    };
    const ctx = {
      on: vi.fn(() => () => {}),
      get: vi.fn((name: string) => (name === 'sessionPersistence' ? persistence : undefined)),
      inject: vi.fn(),
    } as unknown as Context;
    const manager = new SessionManager(ctx, agents, makeConfig(), makeLogger(), {
      prefsPath: join(dir, 'empty.json'),
    });

    expect(await manager.probeSessionHealth('live-s')).toBe('ok');
    expect(await manager.probeSessionHealth('ok-disk')).toBe('ok');
    expect(closeOk).toHaveBeenCalledOnce();
    expect(await manager.probeSessionHealth('corrupt-body')).toBe('corrupt');
    expect(closeBad).toHaveBeenCalledOnce();
    expect(await manager.probeSessionHealth('corrupt-header')).toBe('corrupt');
    expect(await manager.probeSessionHealth('missing-none')).toBe('missing');
    expect(await manager.probeSessionHealth('missing-err')).toBe('missing');
    expect(await manager.probeSessionHealth('')).toBe('missing');

    await manager.disposeAll();
  });

  it('listPeerScheduleBindings 汇总活跃与历史人设会话，包含 pre-/new 派生默认 ID 且排除其他 appId', async () => {
    const dir = makeTempDir('sm-bindings-');
    const prefsPath = join(dir, 'model-prefs.json');
    const activeSid = 'aaaaaaaa-1111-4111-8111-111111111111';
    const staleSid = 'bbbbbbbb-2222-4222-8222-222222222222';
    const derivedG1 = derivedIdFor('qqbot:app-test:group:g1');

    writeFileSync(prefsPath, JSON.stringify({
      overrides: {},
      sessionIds: {
        'qqbot:app-test:group:g1': activeSid,
        'qqbot:foreign-app:group:g2': 'foreign-sid',
      },
      presets: {},
    }), 'utf8');

    const personaDir = join(dir, 'personas');
    mkdirSync(personaDir, { recursive: true });
    writeFileSync(join(personaDir, 'dragon.md'), '肥龙人设正文', 'utf8');
    const statePath = join(dir, 'persona-state.json');
    writeFileSync(statePath, JSON.stringify({
      groups: { g1: 'dragon' },
      sessions: { g1: { dragon: activeSid, cat: staleSid } },
      direct: {},
      directSessions: {},
    }), 'utf8');

    const ctx = { on: vi.fn(() => () => {}), get: vi.fn(() => undefined), inject: vi.fn() } as unknown as Context;
    const agents: DshAgentRegistry = { get: vi.fn(() => undefined), resume: vi.fn(), create: vi.fn() };
    const manager = new SessionManager(ctx, agents, makeConfig({ ownerOpenid: 'u-owner' }), makeLogger(), {
      prefsPath,
      memoryDir: join(dir, 'memory'),
    });
    manager.personaStore = new PersonaStore({ dir: personaDir, statePath });
    (manager as unknown as { modelResolver: { getSessionId(k: string): string | undefined } }).modelResolver = {
      getSessionId: (k: string) => (k === 'qqbot:app-test:group:g1' ? activeSid : undefined),
    };

    const bindings = manager.listPeerScheduleBindings();
    expect(bindings.map((b) => `${b.scope}:${b.peerId}`)).toEqual(['c2c:u-owner', 'group:g1']);

    const g1 = bindings.find((b) => b.peerId === 'g1')!;
    expect(g1.activeSessionId).toBe(activeSid);
    expect(g1.activePersonaId).toBe('dragon');
    expect(g1.otherPersonaSessions).toEqual([
      { personaId: 'cat', sessionId: staleSid },
      { personaId: DEFAULT_PERSONA_ID, sessionId: derivedG1 },
    ]);

    const owner = bindings.find((b) => b.peerId === 'u-owner')!;
    expect(owner.activeSessionId).toBe(derivedIdFor('qqbot:app-test:c2c:u-owner'));
    expect(owner.activePersonaId).toBe(DEFAULT_PERSONA_ID);
    expect(owner.otherPersonaSessions).toEqual([]);

    await manager.disposeAll();
  });

  it('并发竞态：schedule/resolve-agent 恢复期间执行 /new 不回滚新会话，也不覆盖并发写入的不同会话', async () => {
    const dir = makeTempDir('sm-race-remove-');
    const oldSid = derivedIdFor('qqbot:app-test:group:g-race');
    const newSid = '99999999-8888-4777-8666-555555555555';
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((r) => { releaseResume = r; });

    const agents: DshAgentRegistry = {
      get: vi.fn(() => undefined),
      resume: vi.fn(async ({ resumeSessionId }) => {
        if (resumeSessionId === oldSid) await resumeGate;
        else throw new Error('not found');
        return { agent: makeFakeAgent(resumeSessionId), dispose: vi.fn(async () => {}) };
      }),
      create: vi.fn(async ({ sessionId }) => ({
        agent: makeFakeAgent(sessionId),
        dispose: vi.fn(async () => {}),
      })),
    };
    const ctx = { on: vi.fn(() => () => {}), get: vi.fn(() => undefined), inject: vi.fn() } as unknown as Context;
    const manager = new SessionManager(ctx, agents, makeConfig({ access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: ['g-race'] } }), makeLogger(), {
      prefsPath: join(dir, 'empty.json'),
      memoryDir: join(dir, 'memory'),
    });
    const storedIds = new Map<string, string>();
    (manager as unknown as { modelResolver: Record<string, unknown> }).modelResolver = {
      getSessionId: (k: string) => storedIds.get(k),
      setSessionId: (k: string, id: string) => { storedIds.set(k, id); },
      getEffectiveRoute: () => ({ provider: 'p', model: 'm' }),
      getResumeRoute: () => ({ provider: 'p', model: 'm' }),
      getExplicitRoute: () => undefined,
      getPreset: () => undefined,
    };

    const next = vi.fn(async () => makeFakeAgent('fallback'));
    const resolving = manager.resolveScheduleAgent(oldSid, next);
    await vi.waitFor(() => expect(agents.resume).toHaveBeenCalledTimes(1));

    // resume 尚未返回时用户触发 /new
    await manager.remove('group', 'g-race', newSid);
    expect(manager.sessionIdFor('group', 'g-race')).toBe(newSid);

    // resume 返回后：只返回 agent 给本次调度，绝不把旧会话 S 写进 sessions 回滚 /new
    releaseResume();
    const resolvedAgent = await resolving;
    expect(resolvedAgent.session.id).toBe(oldSid);
    expect(manager.getSessionRecord('group', 'g-race')).toBeUndefined();
    expect(manager.sessionIdFor('group', 'g-race')).toBe(newSid);

    // 下一条入站消息应创建新会话 N，而不是复用旧会话 S
    const freshRecord = await manager.getOrCreate('group', 'g-race', 'u1', { scope: 'group', targetId: 'g-race', msgId: 'm1' });
    expect(freshRecord.sessionId).toBe(newSid);
    expect(agents.create).toHaveBeenCalledWith(expect.objectContaining({ sessionId: newSid }));

    await manager.disposeAll();
  });

  it('并发竞态：schedule/resolve-agent 恢复期间收到同 peer 入站 getOrCreate，等待并复用同一会话不触发重复 resume/换新 UUID', async () => {
    const dir = makeTempDir('sm-race-inbound-');
    const activeSid = derivedIdFor('qqbot:app-test:group:g-sync');
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((r) => { releaseResume = r; });

    const agents: DshAgentRegistry = {
      get: vi.fn(() => undefined),
      resume: vi.fn(async ({ resumeSessionId }) => {
        await resumeGate;
        return { agent: makeFakeAgent(resumeSessionId), dispose: vi.fn(async () => {}) };
      }),
      create: vi.fn(async () => { throw new Error('should not create'); }),
    };
    const ctx = { on: vi.fn(() => () => {}), get: vi.fn(() => undefined), inject: vi.fn() } as unknown as Context;
    const manager = new SessionManager(ctx, agents, makeConfig({ access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: ['g-sync'] } }), makeLogger(), {
      prefsPath: join(dir, 'empty.json'),
      memoryDir: join(dir, 'memory'),
    });
    const storedIds = new Map<string, string>();
    (manager as unknown as { modelResolver: Record<string, unknown> }).modelResolver = {
      getSessionId: (k: string) => storedIds.get(k),
      setSessionId: (k: string, id: string) => { storedIds.set(k, id); },
      getEffectiveRoute: () => ({ provider: 'p', model: 'm' }),
      getResumeRoute: () => ({ provider: 'p', model: 'm' }),
      getExplicitRoute: () => undefined,
      getPreset: () => undefined,
    };

    const next = vi.fn(async () => makeFakeAgent('fallback'));
    const pSchedule = manager.resolveScheduleAgent(activeSid, next);
    await vi.waitFor(() => expect(agents.resume).toHaveBeenCalledTimes(1));

    const pInbound = manager.getOrCreate('group', 'g-sync', 'u1', { scope: 'group', targetId: 'g-sync', msgId: 'msg-fresh' });
    releaseResume();

    const [schedAgent, inboundRecord] = await Promise.all([pSchedule, pInbound]);
    expect(agents.resume).toHaveBeenCalledTimes(1);
    expect(agents.create).not.toHaveBeenCalled();
    expect(inboundRecord.agent).toBe(schedAgent);
    expect(inboundRecord.sessionId).toBe(activeSid);
    expect(inboundRecord.replyTarget.msgId).toBe('msg-fresh');

    await manager.disposeAll();
  });

  it('开放模式（空白名单）：openSession 自动落盘派生默认 ID 且历史群记忆文件可被重启后反查接管', async () => {
    const dir = makeTempDir('sm-open-mode-');
    const memDir = join(dir, 'qqbot-memory');
    mkdirSync(memDir, { recursive: true });
    // 升级前已存在的开放模式群：从未写入 prefs/persona-state，仅存在群记忆文件
    writeFileSync(join(memDir, 'app-test-legacy_open_group.jsonl'), '{"messageId":"m1"}\n', 'utf8');
    const legacyGroupSid = derivedIdFor('qqbot:app-test:group:legacy_open_group');
    const openUserSid = derivedIdFor('qqbot:app-test:c2c:open_user_1');

    const agents: DshAgentRegistry = {
      get: vi.fn(() => undefined),
      resume: vi.fn(async ({ resumeSessionId }) => {
        if (resumeSessionId === legacyGroupSid) {
          return { agent: makeFakeAgent(resumeSessionId), dispose: vi.fn(async () => {}) };
        }
        throw new Error('not found');
      }),
      create: vi.fn(async ({ sessionId }) => ({
        agent: makeFakeAgent(sessionId),
        dispose: vi.fn(async () => {}),
      })),
    };
    const ctx = { on: vi.fn(() => () => {}), get: vi.fn(() => undefined), inject: vi.fn() } as unknown as Context;
    const config = makeConfig({ access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [] } });
    const manager = new SessionManager(ctx, agents, config, makeLogger(), {
      prefsPath: join(dir, 'prefs.json'),
      memoryDir: memDir,
    });
    const persisted = new Map<string, string>();
    const setSessionId = vi.fn((k: string, id: string) => { persisted.set(k, id); });
    (manager as unknown as { modelResolver: Record<string, unknown> }).modelResolver = {
      getSessionId: (k: string) => persisted.get(k),
      setSessionId,
      getEffectiveRoute: () => ({ provider: 'p', model: 'm' }),
      getResumeRoute: () => ({ provider: 'p', model: 'm' }),
      getExplicitRoute: () => undefined,
      getPreset: () => undefined,
    };

    // 1. 开放模式首次打开私聊会话：自动把派生默认 ID 写入 prefs，防止重启后失联
    const rec = await manager.getOrCreate('c2c', 'open_user_1', 'open_user_1', { scope: 'c2c', targetId: 'open_user_1', msgId: 'm1' });
    expect(rec.sessionId).toBe(openUserSid);
    expect(setSessionId).toHaveBeenCalledWith('qqbot:app-test:c2c:open_user_1', openUserSid);

    // 2. 升级前仅落盘群记忆文件的开放模式群：重启后也能通过 listPeerScheduleBindings + resolveScheduleAgent 接管
    const bindings = manager.listPeerScheduleBindings();
    expect(bindings.find((b) => b.scope === 'group' && b.peerId === 'legacy_open_group')?.activeSessionId).toBe(legacyGroupSid);
    const next = vi.fn(async () => makeFakeAgent('web'));
    const resumed = await manager.resolveScheduleAgent(legacyGroupSid, next);
    expect(next).not.toHaveBeenCalled();
    expect(resumed.session.id).toBe(legacyGroupSid);
    expect(manager.getSessionRecord('group', 'legacy_open_group')?.replyTarget).toEqual({
      scope: 'group',
      targetId: 'legacy_open_group',
    });

    await manager.disposeAll();
  });
});

describe('SessionManager 写句柄保护、归档检测与入站提示去重', () => {
  it('空闲回收释放句柄期间，新消息先等待释放完成再 resume，绝不撞写句柄或回退 create', async () => {
    const dir = makeTempDir('sm-evict-wait-');
    let finishDispose!: () => void;
    const disposeGate = new Promise<void>((r) => { finishDispose = r; });
    const dispose = vi.fn(() => disposeGate);
    const createdAgent = makeFakeAgent('sess-evict');
    const resumedAgent = makeFakeAgent('sess-evict');

    const agents: DshAgentRegistry = {
      get: vi.fn(() => undefined),
      resume: vi.fn()
        .mockRejectedValueOnce(new Error('not found'))
        .mockResolvedValueOnce({ agent: resumedAgent, dispose: vi.fn(async () => {}) }),
      create: vi.fn(async () => ({ agent: createdAgent, dispose })),
    };
    const ctx = { on: vi.fn(() => () => {}), get: vi.fn(() => undefined), inject: vi.fn() } as unknown as Context;
    const manager = new SessionManager(ctx, agents, makeConfig({ sessionIdleTimeout: 60_000 }), makeLogger(), {
      prefsPath: join(dir, 'prefs.json'),
      memoryDir: join(dir, 'memory'),
    });
    const persisted = new Map<string, string>();
    (manager as unknown as { modelResolver: Record<string, unknown> }).modelResolver = {
      getSessionId: (k: string) => persisted.get(k),
      setSessionId: (k: string, id: string) => { persisted.set(k, id); },
      getEffectiveRoute: () => ({ provider: 'p', model: 'm' }),
      getResumeRoute: () => ({ provider: 'p', model: 'm' }),
      getExplicitRoute: () => undefined,
      getPreset: () => undefined,
    };

    const rec1 = await manager.getOrCreate('c2c', 'u-evict', 'u-evict', { scope: 'c2c', targetId: 'u-evict', msgId: 'm1' });
    rec1.lastActivity = Date.now() - 120_000;
    // 触发空闲回收（dispose 挂起）
    (manager as unknown as { evictor: { check(): void } }).evictor.check();
    expect(dispose).toHaveBeenCalledTimes(1);

    // 回收未完成时到达新消息：必须等待 disposeGate，不提前 resume
    const p2 = manager.getOrCreate('c2c', 'u-evict', 'u-evict', { scope: 'c2c', targetId: 'u-evict', msgId: 'm2' });
    await Promise.resolve();
    await Promise.resolve();
    expect(agents.resume).toHaveBeenCalledTimes(1); // 仍只有首次 create 前的那次

    finishDispose();
    const rec2 = await p2;
    expect(rec2.agent).toBe(resumedAgent);
    expect(agents.resume).toHaveBeenCalledTimes(2);
    expect(agents.create).toHaveBeenCalledTimes(1);

    await manager.disposeAll();
  });

  it('resume 瞬时撞写句柄占用按 [100, 250, 500] 重试并恢复；耗尽后抛 SessionBusyError 且绝不 create 或换 UUID', async () => {
    vi.useFakeTimers();
    try {
      const dir = makeTempDir('sm-owned-retry-');
      const ownedErr = Object.assign(new Error('Session is already owned by an active write handle'), {
        name: 'SessionAlreadyOwnedError',
      });
      const recoveredAgent = makeFakeAgent('sess-transient');
      const resumeTransient = vi.fn()
        .mockRejectedValueOnce(ownedErr)
        .mockRejectedValueOnce(ownedErr)
        .mockResolvedValueOnce({ agent: recoveredAgent, dispose: vi.fn(async () => {}) });
      const createTransient = vi.fn();
      const ctx = { on: vi.fn(() => () => {}), get: vi.fn(() => undefined), inject: vi.fn() } as unknown as Context;
      const mgr1 = new SessionManager(
        ctx,
        { get: vi.fn(() => undefined), resume: resumeTransient, create: createTransient },
        makeConfig(),
        makeLogger(),
        { prefsPath: join(dir, 'prefs1.json'), memoryDir: join(dir, 'mem1') },
      );
      const setSessionId1 = vi.fn();
      (mgr1 as unknown as { modelResolver: Record<string, unknown> }).modelResolver = {
        getSessionId: () => 'sess-transient',
        setSessionId: setSessionId1,
        getEffectiveRoute: () => ({ provider: 'p', model: 'm' }),
        getResumeRoute: () => undefined,
        getExplicitRoute: () => undefined,
        getPreset: () => undefined,
      };

      const pOk = mgr1.getOrCreate('c2c', 'u-ok', 'u-ok', { scope: 'c2c', targetId: 'u-ok', msgId: 'm1' });
      await vi.advanceTimersByTimeAsync(100 + 250);
      const rec = await pOk;
      expect(rec.agent).toBe(recoveredAgent);
      expect(resumeTransient).toHaveBeenCalledTimes(3);
      expect(createTransient).not.toHaveBeenCalled();

      // 持续占用：重试 3 次后抛 SessionBusyError，不 create、不换 UUID
      const resumeBusy = vi.fn(async () => { throw ownedErr; });
      const createBusy = vi.fn();
      const setSessionId2 = vi.fn();
      const mgr2 = new SessionManager(
        ctx,
        { get: vi.fn(() => undefined), resume: resumeBusy, create: createBusy },
        makeConfig(),
        makeLogger(),
        { prefsPath: join(dir, 'prefs2.json'), memoryDir: join(dir, 'mem2') },
      );
      (mgr2 as unknown as { modelResolver: Record<string, unknown> }).modelResolver = {
        getSessionId: () => 'sess-busy-id',
        setSessionId: setSessionId2,
        getEffectiveRoute: () => ({ provider: 'p', model: 'm' }),
        getResumeRoute: () => undefined,
        getExplicitRoute: () => undefined,
        getPreset: () => undefined,
      };

      const pFail = mgr2.getOrCreate('c2c', 'u-busy', 'u-busy', { scope: 'c2c', targetId: 'u-busy', msgId: 'm2' });
      const captured = pFail.catch((err) => err);
      await vi.advanceTimersByTimeAsync(100 + 250 + 500);
      const err = await captured;
      expect(err).toBeInstanceOf(SessionBusyError);
      expect(resumeBusy).toHaveBeenCalledTimes(4);
      expect(createBusy).not.toHaveBeenCalled();
      expect(setSessionId2).not.toHaveBeenCalled();

      await mgr1.disposeAll();
      await mgr2.disposeAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('归档会话拒绝 getOrCreate 抛 SessionArchivedError，/unarchive 覆盖四态且支持解除后恢复', async () => {
    const dir = makeTempDir('sm-archived-');
    const archivedIds = new Set<string>(['sess-arch-1']);
    const unarchiveSession = vi.fn(async (sid: string) => { archivedIds.delete(sid); });
    const ctx = {
      on: vi.fn(() => () => {}),
      get: vi.fn((name: string) => (name === 'workspaceRegistry'
        ? { get archivedSessionIds() { return [...archivedIds]; }, unarchiveSession }
        : undefined)),
      inject: vi.fn(),
    } as unknown as Context;
    const agents: DshAgentRegistry = {
      get: vi.fn(() => undefined),
      resume: vi.fn(async ({ resumeSessionId }) => ({ agent: makeFakeAgent(resumeSessionId), dispose: vi.fn(async () => {}) })),
      create: vi.fn(),
    };
    const manager = new SessionManager(ctx, agents, makeConfig(), makeLogger(), {
      prefsPath: join(dir, 'prefs.json'),
      memoryDir: join(dir, 'memory'),
    });
    const stored = new Map<string, string>([['qqbot:app-test:c2c:u-arch', 'sess-arch-1']]);
    (manager as unknown as { modelResolver: Record<string, unknown> }).modelResolver = {
      getSessionId: (k: string) => stored.get(k),
      setSessionId: (k: string, id: string) => { stored.set(k, id); },
      getEffectiveRoute: () => ({ provider: 'p', model: 'm' }),
      getResumeRoute: () => undefined,
      getExplicitRoute: () => undefined,
      getPreset: () => undefined,
    };

    // 1. 归档时 getOrCreate 直接抛 SessionArchivedError，不碰 agents.resume/create
    await expect(
      manager.getOrCreate('c2c', 'u-arch', 'u-arch', { scope: 'c2c', targetId: 'u-arch', msgId: 'm1' }),
    ).rejects.toBeInstanceOf(SessionArchivedError);
    expect(agents.resume).not.toHaveBeenCalled();

    // 2. unarchive 四态：no-session / ok / not-archived / failed
    expect(await manager.unarchive('c2c', 'u-never')).toBe('no-session');
    expect(await manager.unarchive('c2c', 'u-arch')).toBe('ok');
    expect(unarchiveSession).toHaveBeenCalledWith('sess-arch-1');
    expect(await manager.unarchive('c2c', 'u-arch')).toBe('not-archived');

    // 解除归档后 getOrCreate 恢复正常
    const rec = await manager.getOrCreate('c2c', 'u-arch', 'u-arch', { scope: 'c2c', targetId: 'u-arch', msgId: 'm2' });
    expect(rec.sessionId).toBe('sess-arch-1');

    // 宿主恢复抛错时返回 failed
    archivedIds.add('sess-arch-1');
    unarchiveSession.mockRejectedValueOnce(new Error('host denied'));
    expect(await manager.unarchive('c2c', 'u-arch')).toBe('failed');

    await manager.disposeAll();
  });

  it('shouldNotifyFailure 按 15s 去重并由 disposeAll 清空；handleInbound 按错误类型回复友好文案', async () => {
    vi.useFakeTimers();
    try {
      const dir = makeTempDir('sm-inbound-err-');
      const ctx = { on: vi.fn(() => () => {}), get: vi.fn(() => undefined), inject: vi.fn() } as unknown as Context;
      const manager = new SessionManager(
        ctx,
        { get: vi.fn(), resume: vi.fn(), create: vi.fn() },
        makeConfig(),
        makeLogger(),
        { prefsPath: join(dir, 'prefs.json'), memoryDir: join(dir, 'memory') },
      );

      expect(sessionFailureReply(new SessionArchivedError('s1'))).toBe(ARCHIVED_SESSION_NOTICE);
      expect(sessionFailureReply(new SessionBusyError('s2'))).toBe(SESSION_BUSY_NOTICE);
      expect(sessionFailureReply(new Error('boom'))).toContain('这条消息没有处理成功');

      // 15s 内同 kind 去重，换 kind 允许，满 15s 后允许
      expect(manager.shouldNotifyFailure('c2c', 'u1', 'session-busy')).toBe(true);
      expect(manager.shouldNotifyFailure('c2c', 'u1', 'session-busy')).toBe(false);
      expect(manager.shouldNotifyFailure('c2c', 'u1', 'session-archived')).toBe(true);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(manager.shouldNotifyFailure('c2c', 'u1', 'session-archived')).toBe(true);

      // handleInbound 捕获 SessionBusyError：首次发 SESSION_BUSY_NOTICE，15s 内重复静默
      const sendMarkdown = vi.fn(async () => {});
      vi.spyOn(manager, 'getOrCreate').mockRejectedValue(new SessionBusyError('s-busy'));
      const mwCtx = {
        signal: new AbortController().signal,
        message: { kind: 'c2c', senderId: 'u-in', content: '你好', messageId: 'm1', timestamp: '' },
        state: {},
        bot: { sendMarkdown },
      } as unknown as MiddlewareContext;

      await handleInbound(mwCtx, manager, makeConfig(), makeLogger());
      await handleInbound(mwCtx, manager, makeConfig(), makeLogger());
      expect(sendMarkdown).toHaveBeenCalledTimes(1);
      expect(sendMarkdown).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'u-in' }), SESSION_BUSY_NOTICE);

      // disposeAll 清空 failureNoticeAt
      await manager.disposeAll();
      expect(manager.shouldNotifyFailure('c2c', 'u-in', 'session-busy')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
