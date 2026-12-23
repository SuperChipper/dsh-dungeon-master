import { describe, it, expect, vi } from 'vitest';
import { ContextLockManager } from '../features/compact-policy.ts';
import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';
import type { SessionRecord } from './types.ts';
import type { CompactOutcome } from './types.ts';

const signal = new AbortController().signal;

// 宿主计量只返回表面顺序。最后一组恰好 50k；系统头不能进摘要。
function groupHost(outcome?: CompactOutcome) {
  const compactRegion = vi.fn(async () => {
    if (outcome && !outcome.ok) throw new Error('region failed');
    return { shadowedSeqs: [1, 2], shadowedTokenCount: 80_000 };
  });
  const tokenMeter = { measure: () => ({ nodes: [100, 45_000, 35_000, 20_000, 30_000].map((tokens, seq) => ({ tokens, seq })) }) };
  const services = new Map<string, unknown>([['tokenMeter', tokenMeter], ['compaction', { compactRegion }]]);
  return { ctx: { get: (name: string) => services.get(name) }, compactRegion };
}

function harness(
  threshold: number,
  outcome: CompactOutcome = { ok: true, shadowed: 40, tokens: 90000 },
  opts: { privateEnabled?: boolean; privateRatio?: number; deferOnTools?: boolean; contextWindow?: number } = {},
) {
  const compact = vi.fn(async () => outcome);
  const { ctx, compactRegion } = groupHost(outcome);
  const sessions = new Map<string, SessionRecord>();
  const self = createSessionManagerHarness({
    sessions, ctx,
    config: {
      autoCompactTokens: threshold,
      autoCompactPrivate: opts.privateEnabled ?? false,
      autoCompactPrivateRatio: opts.privateRatio ?? 0.5,
      autoCompactDeferOnTools: opts.deferOnTools ?? true,
    },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    compact,
    contextWindowOf: vi.fn(async () => opts.contextWindow),
  });
  const run = (record: SessionRecord) => {
    sessions.set(record.sessionKey, record);
    return self.maybeAutoCompact(record, record.scope === 'group' ? signal : undefined);
  };
  return { run, compact, compactRegion, self };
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

function stopping(overrides: Partial<SessionRecord> & { events?: unknown[] } = {}) {
  const { events = QUIET_TURN, ...rest } = overrides;
  const surface = ['system/message', 'user/message', 'assistant/message', 'user/message', 'assistant/message'];
  return record({
    agent: { status: 'running', session: { events: [
      ...surface.map(type => ({ type })), ...events.slice(0, -1),
    ] } } as never,
    ...rest,
  });
}

describe('SessionManager.maybeAutoCompact', () => {
  it('群聊只压旧前缀，保留系统头和最近 50k，轮后不再全压', async () => {
    const { run, compact, compactRegion, self } = harness(120000);
    const r = stopping();
    run(r);
    expect(r.compacting).toBe(true);
    await vi.waitFor(() => expect(r.compacting).toBe(false));
    expect(compactRegion).toHaveBeenCalledExactlyOnceWith(1, 2, r.agent, signal);
    expect(r.contextTokens).toBeUndefined();
    r.contextTokens = 130000;
    Object.assign(r.agent, { status: 'idle' });
    await self.maybeAutoCompact(r);
    expect(compact).not.toHaveBeenCalled();
    expect(compactRegion).toHaveBeenCalledOnce();
  });

  it('未超阈值 / 不知道大小 / 已空闲 / 已在压缩 / 关闭 → 不压缩', async () => {
    const { run, compact, compactRegion } = harness(120000);
    const records = [
      stopping({ contextTokens: 100000 }),
      stopping({ contextTokens: undefined }),
      record(),
      stopping({ compacting: true }),
    ];
    for (const r of records) await run(r);
    const disabled = harness(0);
    await disabled.run(stopping());
    expect(disabled.compactRegion).not.toHaveBeenCalled();
    expect(compactRegion).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
  });

  it('缺少分段服务、没有可压前缀或已取消，均不回退到全量压缩', async () => {
    const compact = vi.fn();
    const { ctx, compactRegion } = groupHost();
    const r = stopping({ contextTokens: 270_000 });
    const warn = vi.fn();
    const self = createSessionManagerHarness({
      sessions: new Map([[r.sessionKey, r]]), compact, ctx,
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
      config: { autoCompactTokens: 270_000 }, contextWindowOf: async () => 800_000,
    });
    await self.maybeAutoCompact(r, AbortSignal.abort());
    const original = ctx.get;
    ctx.get = name => name === 'compaction' ? { compactNow: compact } : original(name);
    await self.maybeAutoCompact(r, signal);
    ctx.get = name => name === 'tokenMeter' ? { measure: () => ({ nodes: [
      { seq: 1, tokens: 230_000 }, { seq: 2, tokens: 40_000 },
    ] }) } : original(name);
    await self.maybeAutoCompact(r, signal);
    expect(compactRegion).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('reason=unavailable'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('reason=no-range'));
    expect(r.contextTokens).toBe(270_000);
  });

  it('压缩没成功时保留计数，下一轮还会再试', async () => {
    const { run, compact, compactRegion } = harness(120000, { ok: false, reason: 'busy' });
    const r = stopping();
    await run(r);
    expect(compactRegion).toHaveBeenCalledOnce();
    expect(compact).not.toHaveBeenCalled();
    expect(r.compacting).toBe(false);
    expect(r.contextTokens).toBe(130000);
  });

  it('默认不接管私聊，即使已到工具推迟上限；同一配置下群聊仍按阈值压缩', async () => {
    const { run, compact, compactRegion } = harness(270_000, undefined, { contextWindow: 800_000 });
    const quiet = record({ scope: 'c2c', contextTokens: 400_000 });
    const busy = record({ scope: 'c2c', contextTokens: 600_000, events: TOOL_TURN });
    for (const r of [quiet, busy]) {
      run(r);
      expect(r.compacting).toBeUndefined();
    }
    await run(stopping({ contextTokens: 269_999 }));
    expect(compactRegion).not.toHaveBeenCalled();
    await run(stopping({ contextTokens: 270_000 }));
    expect(compactRegion).toHaveBeenCalledOnce();
    expect(compact).not.toHaveBeenCalled();
  });

  it('显式开启私聊后按窗口比例放宽：1M 窗口下 130k 不压，50 万才压', async () => {
    const { run, compact } = harness(120000, undefined, { privateEnabled: true, contextWindow: 1_000_000 });
    const small = record({ scope: 'c2c', peerId: 'u1' });
    run(small);
    await vi.waitFor(() => expect(small.compacting).toBe(false));
    expect(compact).not.toHaveBeenCalled();

    const big = record({ scope: 'c2c', peerId: 'u1', contextTokens: 520000 });
    run(big);
    await vi.waitFor(() => expect(big.compacting).toBe(false));
    expect(compact).toHaveBeenCalledWith('c2c', 'u1');
  });

  it('正在收尾的轮次调过工具 → 推迟；到 1.5 倍阈值仍只压前缀', async () => {
    const { run, compactRegion } = harness(120000);
    const busy = stopping({ events: TOOL_TURN });
    await run(busy);
    expect(compactRegion).not.toHaveBeenCalled();
    expect(busy.contextTokens).toBe(130000);

    await run(stopping({ events: TOOL_TURN, contextTokens: 180000 }));
    expect(compactRegion).toHaveBeenCalledOnce();
  });

  it('查询模型窗口时会话被 /new 替换，旧记录不能触发新会话的压缩', async () => {
    const old = stopping();
    const { ctx, compactRegion } = groupHost();
    const sessions = new Map([[old.sessionKey, old]]);
    const compact = vi.fn();
    const manager = createSessionManagerHarness({
      sessions, compact, ctx, config: { autoCompactTokens: 100_000 },
      contextWindowOf: async () => 200_000,
    });
    const pending = manager.maybeAutoCompact(old, signal);
    sessions.set(old.sessionKey, record({ sessionId: 'new' }));
    await pending;
    expect(compactRegion).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
    expect(old.contextTokens).toBe(130_000);
  });

  it('私聊查窗口期间开始了新一轮 → 放弃这次压缩', async () => {
    const { run, compact } = harness(120000, undefined, { privateEnabled: true });
    const agent = { status: 'idle', session: { events: QUIET_TURN } };
    const r = record({ scope: 'c2c', agent: agent as never });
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
    const self = createSessionManagerHarness({
      config: { idleCompactMinutes: 20, idleCompactTokens: 100000, idleCompactProviders: 'google', ...config },
      logger,
      sessions,
      compact,
      routeOf: () => ({ provider, model }),
    });
    const add = (r: SessionRecord) => { sessions.set(r.sessionKey, r); return r; };
    const run = (now = NOW) => self.checkIdleCompact(now);
    return { add, run, compact, logger };
  }

  it('空闲规则命中也不默认压缩私聊；显式开启后沿用原规则', async () => {
    const dm = () => record({ scope: 'c2c', peerId: 'u1', lastActivity: NOW - 21 * MIN });
    const off = idleHarness();
    const r = off.add(dm());
    off.run();
    expect(off.compact).not.toHaveBeenCalled();
    expect(r.idleCompactTriedAt).toBeUndefined();

    const on = idleHarness({ autoCompactPrivate: true });
    const active = on.add(dm());
    on.run();
    await vi.waitFor(() => expect(active.compacting).toBe(false));
    expect(on.compact).toHaveBeenCalledExactlyOnceWith('c2c', 'u1');
  });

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
    const { ctx, compactRegion } = groupHost();
    const self = createSessionManagerHarness({
      ctx,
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
    });
    // 1. 显式事务租约期间：130k 不压缩（< 180k 硬上限），idleCompact 也跳过且不记录 triedAt
    const release = contextLocks.acquire('k', 'multi-step', 60_000);
    const r = stopping({ contextTokens: 130000, lastActivity: NOW - 30 * MIN });
    sessions.set('k', r);
    await self.maybeAutoCompact(r, signal);
    expect(compactRegion).not.toHaveBeenCalled();
    Object.assign(r.agent, { status: 'idle' });
    expect(compact).not.toHaveBeenCalled();

    self.checkIdleCompact(NOW);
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
    self.checkIdleCompact(NOW);
    expect(compact).not.toHaveBeenCalled();

    // 3. 后台任务结算且待答问题关闭后，idleCompact 放行
    (jobRecord.agent.session.events as unknown[]).push({ type: 'job/settled', data: { jobId: 'job-1' } });
    pendingQuestions.add('k');
    self.checkIdleCompact(NOW);
    expect(compact).not.toHaveBeenCalled();
    pendingQuestions.delete('k');
    self.checkIdleCompact(NOW);
    await vi.waitFor(() => expect(jobRecord.compacting).toBe(false));
    expect(compact).toHaveBeenCalledTimes(1);

    // 4. 上下文顶到 1.5x 硬上限（180k）即使持有租约仍强制 autoCompact
    const keepLock = contextLocks.acquire('k', 'multi-step', 60_000);
    const overflow = stopping({ contextTokens: 180000 });
    sessions.set('k', overflow);
    await self.maybeAutoCompact(overflow, signal);
    expect(compactRegion).toHaveBeenCalledOnce();
    expect(compact).toHaveBeenCalledOnce();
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
    const self = createSessionManagerHarness({
      config: { idleCompactMinutes: 20, idleCompactTokens: 100_000, idleCompactProviders: 'google, */*gemini*' },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessions,
      compact,
      getEffectiveModel: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
    });

    self.checkIdleCompact(NOW);
    await vi.waitFor(() => expect(rec.compacting).toBe(false));
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it('openSession 复用/恢复已有历史会话时回填最近一次 assistant/message 的 contextTokens', async () => {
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
    const self = createSessionManagerHarness({
      sessions: new Map(),
      agents: { get: vi.fn(() => liveAgent) },
      sessionKey: () => 'qqbot:app:group:g1',
      ensureDndDiskRecoveredOnce: vi.fn(),
      currentSessionId: () => 'sess-resumed',
      modelResolver: { getSessionId: () => 'sess-resumed', getFailover: vi.fn(), getEffectiveRoute: () => ({ provider: 'opencode', model: 'gemini-4-argon' }) },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const rec = await self.getOrCreate('group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
    expect(rec.contextTokens).toBe(116_200);
  });
});
