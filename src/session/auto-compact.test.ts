import { describe, it, expect, vi } from 'vitest';
import { ContextLockManager } from '../features/compact-policy.ts';
import { SessionManager } from './session-manager.ts';
import type { SessionRecord } from './types.ts';
import type { CompactOutcome } from './types.ts';

/** 只测触发逻辑：用最小的 this 调用 maybeAutoCompact，compact() 与窗口查询用桩替代 */
function harness(
  threshold: number,
  outcome: CompactOutcome = { ok: true, shadowed: 40, tokens: 90000 },
  opts: { privateRatio?: number; deferOnTools?: boolean; contextWindow?: number } = {},
) {
  const compact = vi.fn(async () => outcome);
  const self = {
    config: {
      autoCompactTokens: threshold,
      autoCompactPrivateRatio: opts.privateRatio ?? 0.5,
      autoCompactDeferOnTools: opts.deferOnTools ?? true,
    },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    compact,
    contextWindowOf: vi.fn(async () => opts.contextWindow),
  };
  Object.assign(self, { autoCompact: (SessionManager.prototype as unknown as { autoCompact: unknown }).autoCompact });
  const run = (record: SessionRecord) => SessionManager.prototype.maybeAutoCompact.call(self as never, record);
  return { run, compact };
}

const TOOL_TURN = [{ type: 'turn/start' }, { type: 'tool/call' }, { type: 'tool/result' }, { type: 'turn/end' }];
const QUIET_TURN = [{ type: 'turn/start' }, { type: 'assistant/message' }, { type: 'turn/end' }];

function record(overrides: Partial<SessionRecord> & { events?: unknown[] } = {}): SessionRecord {
  const { events = QUIET_TURN, ...rest } = overrides;
  return {
    sessionKey: 'k',
    sessionId: 's',
    scope: 'group',
    peerId: 'g1',
    agent: { status: 'idle', session: { events } },
    contextTokens: 130000,
    ...rest,
  } as unknown as SessionRecord;
}

describe('SessionManager.maybeAutoCompact', () => {
  it('超过阈值且空闲 → 压缩，完成后清空上下文计数', async () => {
    const { run, compact } = harness(120000);
    const r = record();
    run(r);
    expect(r.compacting).toBe(true);
    await vi.waitFor(() => expect(r.compacting).toBe(false));
    expect(compact).toHaveBeenCalledWith('group', 'g1');
    expect(r.contextTokens).toBeUndefined();
  });

  it('未超阈值 / 不知道大小 / 正忙 / 已在压缩 / 关闭 → 不压缩', async () => {
    const { run, compact } = harness(120000);
    const records = [
      record({ contextTokens: 100000 }),
      record({ contextTokens: undefined }),
      record({ agent: { status: 'running', session: { events: QUIET_TURN } } as never }),
      record({ compacting: true }),
    ];
    for (const r of records) run(r);
    harness(0).run(record());
    await vi.waitFor(() => expect(records[0]!.compacting).toBe(false));
    expect(compact).not.toHaveBeenCalled();
  });

  it('压缩没成功时保留计数，下一轮还会再试', async () => {
    const { run } = harness(120000, { ok: false, reason: 'busy' });
    const r = record();
    run(r);
    await vi.waitFor(() => expect(r.compacting).toBe(false));
    expect(r.contextTokens).toBe(130000);
  });

  it('私聊按窗口比例放宽：1M 窗口下 130k 不压，50 万才压', async () => {
    const { run, compact } = harness(120000, undefined, { contextWindow: 1_000_000 });
    const small = record({ scope: 'c2c', peerId: 'u1' });
    run(small);
    await vi.waitFor(() => expect(small.compacting).toBe(false));
    expect(compact).not.toHaveBeenCalled();

    const big = record({ scope: 'c2c', peerId: 'u1', contextTokens: 520000 });
    run(big);
    await vi.waitFor(() => expect(big.compacting).toBe(false));
    expect(compact).toHaveBeenCalledWith('c2c', 'u1');
  });

  it('上一轮还在调工具 → 推迟；到 1.5 倍阈值强制压缩', async () => {
    const { run, compact } = harness(120000);
    const busy = record({ events: TOOL_TURN });
    run(busy);
    await vi.waitFor(() => expect(busy.compacting).toBe(false));
    expect(compact).not.toHaveBeenCalled();
    expect(busy.contextTokens).toBe(130000);

    const overflowing = record({ events: TOOL_TURN, contextTokens: 180000 });
    run(overflowing);
    await vi.waitFor(() => expect(overflowing.compacting).toBe(false));
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it('查窗口期间开始了新一轮 → 放弃这次压缩', async () => {
    const { run, compact } = harness(120000);
    const agent = { status: 'idle', session: { events: QUIET_TURN } };
    const r = record({ agent: agent as never });
    run(r);
    agent.status = 'running';
    await vi.waitFor(() => expect(r.compacting).toBe(false));
    expect(compact).not.toHaveBeenCalled();
  });
});

describe('SessionManager.checkIdleCompact', () => {
  const NOW = 10_000_000;
  const MIN = 60_000;

  function idleHarness(
    config: Record<string, unknown> = {},
    provider = 'google',
    outcome: CompactOutcome = { ok: true, shadowed: 40, tokens: 90000 },
    model = 'm',
  ) {
    const compact = vi.fn(async () => outcome);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const sessions = new Map<string, SessionRecord>();
    const self = {
      config: { idleCompactMinutes: 20, idleCompactTokens: 100000, idleCompactProviders: 'google', ...config },
      logger,
      sessions,
      compact,
      routeOf: () => ({ provider, model }),
    };
    const add = (r: SessionRecord) => { sessions.set(`${r.scope}:${r.peerId}`, r); return r; };
    const run = (now = NOW) => SessionManager.prototype.checkIdleCompact.call(self as never, now);
    return { add, run, compact, logger };
  }

  it('空闲够久、上下文过下限、provider 在名单 → 压一次，同一段空闲不重试', async () => {
    const { add, run, compact } = idleHarness();
    const r = add(record({ contextTokens: 190000, lastActivity: NOW - 21 * MIN }));
    run();
    await vi.waitFor(() => expect(r.compacting).toBe(false));
    expect(compact).toHaveBeenCalledWith('group', 'g1');
    expect(r.contextTokens).toBeUndefined();
    run(NOW + MIN);
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it('上下文低于下限、空闲不够、正忙、provider 不在名单 → 都不压', () => {
    const { add, run, compact } = idleHarness();
    add(record({ peerId: 'small', contextTokens: 99999, lastActivity: NOW - 60 * MIN }));
    add(record({ peerId: 'fresh', contextTokens: 190000, lastActivity: NOW - 19 * MIN }));
    add(record({
      peerId: 'busy', contextTokens: 190000, lastActivity: NOW - 60 * MIN,
      agent: { status: 'running', session: { events: [] } } as never,
    }));
    run();
    expect(compact).not.toHaveBeenCalled();

    const other = idleHarness({}, 'opencode-go');
    other.add(record({ contextTokens: 190000, lastActivity: NOW - 60 * MIN }));
    other.run();
    expect(other.compact).not.toHaveBeenCalled();
  });

  it('provider 名单留空 = 全部；分钟数为 0 = 关闭', async () => {
    const all = idleHarness({ idleCompactProviders: '' }, 'opencode-go');
    const r = all.add(record({ contextTokens: 190000, lastActivity: NOW - 60 * MIN }));
    all.run();
    await vi.waitFor(() => expect(r.compacting).toBe(false));
    expect(all.compact).toHaveBeenCalledTimes(1);

    const off = idleHarness({ idleCompactMinutes: 0 });
    off.add(record({ contextTokens: 190000, lastActivity: NOW - 60 * MIN }));
    off.run();
    expect(off.compact).not.toHaveBeenCalled();
  });

  it('压缩失败后同一段空闲不重试，有新消息后可以再试', async () => {
    const { add, run, compact } = idleHarness({}, 'google', { ok: false, reason: 'unavailable' });
    const r = add(record({ contextTokens: 190000, lastActivity: NOW - 30 * MIN }));
    run();
    await vi.waitFor(() => expect(r.compacting).toBe(false));
    run(NOW + MIN);
    expect(compact).toHaveBeenCalledTimes(1);
    r.lastActivity = NOW + 2 * MIN;
    run(NOW + 40 * MIN);
    await vi.waitFor(() => expect(compact).toHaveBeenCalledTimes(2));
  });

  it('ContextLock / 待答问题 / 未结算后台任务 阻止 autoCompact 与 idleCompact，释放或到硬上限才压缩', async () => {
    const contextLocks = new ContextLockManager();
    const compact = vi.fn(async () => ({ ok: true, shadowed: 10, tokens: 50000 } as CompactOutcome));
    const sessions = new Map<string, SessionRecord>();
    const pendingQuestions = new Set<string>();
    const self = {
      config: {
        appId: 'app',
        autoCompactTokens: 120000,
        autoCompactPrivateRatio: 0.5,
        autoCompactDeferOnTools: false,
        idleCompactMinutes: 20,
        idleCompactTokens: 100000,
        idleCompactProviders: 'google',
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions,
      compact,
      contextLocks,
      questionChannel: { hasPending: (k: string) => pendingQuestions.has(k) },
      contextWindowOf: vi.fn(async () => undefined),
      routeOf: () => ({ provider: 'google', model: 'gemini' }),
    };
    Object.assign(self, {
      autoCompact: (SessionManager.prototype as unknown as { autoCompact: unknown }).autoCompact,
      getContextLockStatus: SessionManager.prototype.getContextLockStatus,
      getPersonaSwitchState: SessionManager.prototype.getPersonaSwitchState,
    });

    // 1. 显式事务租约期间：130k 不压缩（< 180k 硬上限），idleCompact 也跳过且不记录 triedAt
    const release = contextLocks.acquire('k', 'multi-step', 60_000);
    const r = record({ contextTokens: 130000, lastActivity: NOW - 30 * MIN });
    sessions.set('k', r);
    SessionManager.prototype.maybeAutoCompact.call(self as never, r);
    await vi.waitFor(() => expect(r.compacting).toBe(false));
    expect(compact).not.toHaveBeenCalled();

    SessionManager.prototype.checkIdleCompact.call(self as never, NOW);
    expect(compact).not.toHaveBeenCalled();
    expect(r.idleCompactTriedAt).toBeUndefined();

    // 2. 释放租约后仍有未结算后台任务，继续拦截 idleCompact
    release();
    const jobRecord = record({
      contextTokens: 130000,
      lastActivity: NOW - 30 * MIN,
      events: [...QUIET_TURN, { type: 'job/registered', data: { jobId: 'job-1' } }],
    });
    sessions.set('k', jobRecord);
    SessionManager.prototype.checkIdleCompact.call(self as never, NOW);
    expect(compact).not.toHaveBeenCalled();

    // 3. 后台任务结算且待答问题关闭后，idleCompact 放行
    (jobRecord.agent.session.events as unknown[]).push({ type: 'job/settled', data: { jobId: 'job-1' } });
    pendingQuestions.add('k');
    SessionManager.prototype.checkIdleCompact.call(self as never, NOW);
    expect(compact).not.toHaveBeenCalled();
    pendingQuestions.delete('k');
    SessionManager.prototype.checkIdleCompact.call(self as never, NOW);
    await vi.waitFor(() => expect(jobRecord.compacting).toBe(false));
    expect(compact).toHaveBeenCalledTimes(1);

    // 4. 上下文顶到 1.5x 硬上限（180k）即使持有租约仍强制 autoCompact
    const keepLock = contextLocks.acquire('k', 'multi-step', 60_000);
    const overflow = record({ contextTokens: 180000 });
    sessions.set('k', overflow);
    SessionManager.prototype.maybeAutoCompact.call(self as never, overflow);
    await vi.waitFor(() => expect(overflow.compacting).toBe(false));
    expect(compact).toHaveBeenCalledTimes(2);
    keepLock();
  });

  it('opencode 走 gemini-4-argon 在默认规则下触发空闲压缩，走非 Gemini 模型跳过并输出 debug 诊断', async () => {
    const gemini = idleHarness({ idleCompactProviders: 'google, */*gemini*' }, 'opencode', undefined, 'gemini-4-argon');
    const r1 = gemini.add(record({ contextTokens: 140_000, lastActivity: NOW - 25 * MIN }));
    gemini.run();
    await vi.waitFor(() => expect(r1.compacting).toBe(false));
    expect(gemini.compact).toHaveBeenCalledTimes(1);

    const ds = idleHarness({ idleCompactProviders: 'google, */*gemini*' }, 'opencode', undefined, 'deepseek-v4.1-flash');
    ds.add(record({ contextTokens: 140_000, lastActivity: NOW - 25 * MIN }));
    ds.run();
    expect(ds.compact).not.toHaveBeenCalled();
    expect(ds.logger.debug).toHaveBeenCalledWith(expect.stringContaining('reason=route-mismatch'));
  });

  it('checkIdleCompact 复用 personaModelRoute，识别就地切到 opencode/gemini-4-argon 后的路由', async () => {
    const compact = vi.fn(async () => ({ ok: true, shadowed: 12, tokens: 60_000 } as CompactOutcome));
    const sessions = new Map<string, SessionRecord>();
    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    const agent = {
      status: 'idle',
      session: {
        events: [
          { type: 'request/header', data: {} },
          { type: 'model/selection', data: { provider: 'opencode', model: 'gemini-4-argon' } },
        ],
        requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-chat' } }),
      },
    };
    const rec = record({
      contextTokens: 150_000,
      lastActivity: NOW - 25 * MIN,
      agent: agent as never,
    });
    sessions.set('k', rec);
    const self = {
      config: { idleCompactMinutes: 20, idleCompactTokens: 100_000, idleCompactProviders: 'google, */*gemini*' },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions,
      compact,
      routeOf: proto.routeOf,
      personaModelRoute: proto.personaModelRoute,
      getEffectiveModel: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
    };

    SessionManager.prototype.checkIdleCompact.call(self as never, NOW);
    await vi.waitFor(() => expect(rec.compacting).toBe(false));
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it('openSession 复用/恢复已有历史会话时回填最近一次 assistant/message 的 contextTokens', async () => {
    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    const liveAgent = {
      status: 'idle',
      session: {
        id: 'sess-resumed',
        snapshotEvents: () => [
          { type: 'user/message', data: { content: [{ type: 'text', text: 'hi' }] } },
          {
            type: 'assistant/message',
            data: {
              message: { content: [{ type: 'text', text: 'hello' }] },
              usage: { inputTokens: 1000, cacheReadTokens: 110_000, cacheWriteTokens: 5000, outputTokens: 200 },
            },
          },
        ],
      },
    };
    const self: Record<string, unknown> = {
      sessions: new Map(),
      agents: { get: vi.fn(() => liveAgent) },
      sessionKey: () => 'qqbot:app:group:g1',
      ensureDndDiskRecoveredOnce: vi.fn(),
      currentSessionId: () => 'sess-resumed',
      modelResolver: { getEffectiveRoute: () => ({ provider: 'opencode', model: 'gemini-4-argon' }) },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };
    const rec = await (proto.openSession as (
      scope: 'group', peerId: string, senderId: string, target: { scope: 'group'; targetId: string },
    ) => Promise<SessionRecord>).call(self, 'group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
    expect(rec.contextTokens).toBe(116_200);
  });
});
