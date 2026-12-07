import { describe, it, expect, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { SessionId, SessionStore } from '@deepseek-ai/dsh-session';
import { installModelSelection } from '@deepseek-ai/dsh-agent';
import { wireHostSessionEvents } from '../gateway/bootstrap.ts';
import { ModelResolver } from '../model/model-resolver.ts';
import { SessionManager } from './session-manager.ts';
import { statusCommand } from '../commands/status.ts';
import type { SessionRecord } from './types.ts';

/**
 * 回归：/model 切换与 /model reset 曾经每次都抛
 * `Cannot read properties of undefined (reading 'length')`。
 * 原因是 rebuildSession 按老签名取 `sessions.fork(...).events`，而 0.2.x 的 fork
 * 直接返回子会话、没有 .events。这里锁住「换模型只改 selection，不建新会话」。
 */
function harness() {
  const installedEvents: string[] = [];
  const appended: Array<{ type: string; payload: unknown }> = [];
  let header: { config?: { provider?: string; model?: string } } | undefined;
  const agent = {
    status: 'idle',
    ctx: {
      on: (event: string) => {
        installedEvents.push(event);
        return () => {};
      },
    },
    session: {
      id: 's',
      append: (type: string, payload: unknown) => {
        appended.push({ type, payload });
      },
      requestHeader: () => header,
    },
  };
  const sessions = new Map<string, SessionRecord>();
  const record = {
    sessionKey: 'qqbot:1:c2c:p',
    sessionId: 's',
    agent,
    handle: { agent, dispose: async () => {} },
    scope: 'c2c',
    peerId: 'p',
    senderId: 'p',
    replyTarget: { scope: 'c2c', targetId: 'p' },
    lastActivity: Date.now(),
  } as unknown as SessionRecord;

  const self: Record<string, unknown> = {
    modelSelections: new Map(),
    modelSelectionDisposers: new Map(),
    applyingModelSelectionDepth: new Map<string, number>(),
    sessions,
    sessionKey: () => 'qqbot:1:c2c:p',
    ensureDndDiskRecoveredOnce: vi.fn(),
    modelResolver: {
      setOverride: vi.fn(),
      getOverride: vi.fn(() => undefined as { provider: string; model: string; reasoningEffort?: string } | undefined),
      clearOverride: vi.fn(() => true),
      findSessionKeyBySessionId: vi.fn(() => undefined as string | undefined),
      listKnownSessionKeys: vi.fn(() => [] as string[]),
      getFailover: vi.fn(() => undefined as { provider: string; model: string; reasoningEffort?: string } | undefined),
      resolveDefault: vi.fn(() => ({ provider: 'd', model: 'm' })),
      getEffectiveRoute: vi.fn(() => ({ provider: 'd', model: 'm' })),
      getExplicitRoute: vi.fn(() => undefined as { provider: string; model: string } | undefined),
    },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const proto = SessionManager.prototype as unknown as Record<string, unknown>;
  self.applyModelSelection = proto.applyModelSelection;
  self.releaseFallbackModelSelection = proto.releaseFallbackModelSelection;
  self.syncExplicitRoute = proto.syncExplicitRoute;
  // getOrCreate 现在委托给会话打开与人设交接方法，沿用真实实现以保留这条复用路径的覆盖。
  for (const method of ['waitForPersonaSwitch', 'openSession', 'receivePersonaHandoff']) self[method] = proto[method];
  return { self, record, sessions, agent, installedEvents, appended, setHeader: (h) => { header = h; } };
}

describe('SessionManager 换模型', () => {
  it('applyModelSelection 只装一次监听，之后只改 current 并写 model/selection 事件', () => {
    const { self, record, installedEvents, appended } = harness();
    const apply = self.applyModelSelection as (r: SessionRecord, route: { provider: string; model: string }) => void;

    apply.call(self, record, { provider: 'deepseek-max', model: 'deepseek-flash' });
    apply.call(self, record, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' });

    // 两次切换只装一次 selection（两个 waterfall 监听）
    expect(installedEvents).toEqual(['system-prompt/assemble', 'agent/request']);
    expect(appended).toEqual([
      { type: 'model/selection', payload: { provider: 'deepseek-max', model: 'deepseek-flash' } },
      { type: 'model/selection', payload: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } },
    ]);
  });

  it('Web 控制器存在时复用其选择状态，不安装第二套监听且不保存全局默认', () => {
    const { self, record, installedEvents, appended } = harness();
    const shared = { current: { provider: 'argon', model: 'gemini-4-argon' }, assembled: undefined };
    const selectionFor = vi.fn(() => shared);
    const selectModel = vi.fn();
    self.ctx = { get: vi.fn(() => ({ agents: { selectionFor }, selectModel })) };
    (self.applyModelSelection as (r: SessionRecord, route: unknown) => void)
      .call(self, record, { provider: 'hapi', model: 'gpt-6.1-sol' });
    expect(shared.current).toEqual({ provider: 'hapi', model: 'gpt-6.1-sol' });
    expect(selectionFor).toHaveBeenCalledWith(record.agent);
    expect(installedEvents).toEqual([]);
    expect(selectModel).not.toHaveBeenCalled();
    expect(appended).toEqual([{ type: 'model/selection', payload: shared.current }]);
  });

  it('重载复用活 agent 时保留 Web 路由，不让旧 QQ 偏好触发错误切换通知', async () => {
    const { self, record, agent, appended } = harness();
    self.agents = { get: vi.fn(() => agent) };
    self.currentSessionId = () => 's';
    const sync = vi.fn();
    self.syncExplicitRoute = sync;
    const result = await SessionManager.prototype.getOrCreate.call(
      self as unknown as SessionManager, 'c2c', 'p', 'p', record.replyTarget,
    );
    expect(result.agent).toBe(agent);
    expect(sync).not.toHaveBeenCalled();
    expect(appended).toEqual([]);
  });

  it('旧日志恢复失败而换建会话时，记录实际 agent 的会话 ID', async () => {
    const { self, record, agent } = harness();
    const fresh = { ...agent, session: { ...agent.session, id: 'fresh-session' } };
    const created = { agent: fresh, dispose: vi.fn(async () => {}) };
    self.config = { cwd: 'C:/workspace' };
    self.currentSessionId = () => 'broken-session';
    self.resolvePersistedPreset = async () => undefined;
    self.getEffectivePresetByKey = () => undefined;
    self.composePreset = async () => ({});
    self.syncExplicitRoute = vi.fn();
    const setSessionId = vi.fn();
    Object.assign(self.modelResolver as object, { getResumeRoute: () => undefined, setSessionId });
    self.agents = {
      get: vi.fn(() => undefined),
      resume: vi.fn(async () => { throw new Error('stored log is corrupt'); }),
      create: vi.fn().mockRejectedValueOnce(new Error('already exists')).mockResolvedValueOnce(created),
    };
    const result = await SessionManager.prototype.getOrCreate.call(
      self as unknown as SessionManager, 'c2c', 'p', 'p', record.replyTarget,
    );
    expect(result.sessionId).toBe('fresh-session');
    expect(result.agent.session.id).toBe(result.sessionId);
    expect(setSessionId).toHaveBeenCalledOnce();
    expect(result.handle).toBe(created);
  });

  it('setModelOverride 写偏好并就地换路由，不抛错也不需要空闲', async () => {
    const { self, record, sessions } = harness();
    const setModelOverride = (SessionManager.prototype as unknown as {
      setModelOverride: (scope: string, peerId: string, route: { provider: string; model: string }) => Promise<boolean>;
    }).setModelOverride;

    sessions.set(record.sessionKey, record);
    record.agent = { ...record.agent, status: 'running' } as SessionRecord['agent'];

    await expect(setModelOverride.call(self, 'c2c', 'p', { provider: 'a', model: 'b' })).resolves.toBe(true);
    expect((self.modelResolver as { setOverride: unknown }).setOverride).toHaveBeenCalledWith('qqbot:1:c2c:p', { provider: 'a', model: 'b' });
    expect((self.modelSelections as Map<unknown, { current?: unknown }>).size).toBe(1);
  });

  it('没有活动会话时只留偏好，不碰 agent', async () => {
    const { self } = harness();
    const setModelOverride = (SessionManager.prototype as unknown as {
      setModelOverride: (scope: string, peerId: string, route: { provider: string; model: string }) => Promise<boolean>;
    }).setModelOverride;

    await expect(setModelOverride.call(self, 'c2c', 'p', { provider: 'a', model: 'b' })).resolves.toBe(true);
    expect((self.modelSelections as Map<unknown, unknown>).size).toBe(0);
  });

  /**
   * 回归：web GUI 先打开过这个会话时，getOrCreate 走「reusing live agent」，
   * 偏好存了 hapi 但请求还在跑宿主默认（2026-11-08 19:00 实测 deepseek-max/deepseek-flash）。
   */
  it('复用活 agent 时把显式偏好盖到会话上', () => {
    const { self, record, appended, setHeader } = harness();
    const resolve = (self.modelResolver as { getExplicitRoute: { mockReturnValue: (v: unknown) => void } }).getExplicitRoute;
    resolve.mockReturnValue({ provider: 'hapi', model: 'gpt-6.1-sol' });
    setHeader({ config: { provider: 'deepseek-max', model: 'deepseek-flash' } });

    (self.syncExplicitRoute as (r: SessionRecord) => void).call(self, record);

    expect(appended).toEqual([{ type: 'model/selection', payload: { provider: 'hapi', model: 'gpt-6.1-sol' } }]);
  });

  it('没有显式偏好时不动会话自己的路由（GUI 里手选的模型要留住）', () => {
    const { self, record, appended, setHeader } = harness();
    setHeader({ config: { provider: 'commandcode-claude', model: 'claude-sonnet-5-5' } });

    (self.syncExplicitRoute as (r: SessionRecord) => void).call(self, record);

    expect(appended).toEqual([]);
  });

  it('头部已经是这条路由时不重复写事件', () => {
    const { self, record, appended, setHeader } = harness();
    const resolve = (self.modelResolver as { getExplicitRoute: { mockReturnValue: (v: unknown) => void } }).getExplicitRoute;
    resolve.mockReturnValue({ provider: 'hapi', model: 'gpt-6.1-sol' });
    setHeader({ config: { provider: 'hapi', model: 'gpt-6.1-sol' } });

    (self.syncExplicitRoute as (r: SessionRecord) => void).call(self, record);

    expect(appended).toEqual([]);
  });

  it('0.2.x 宿主暴露原生 agent.model 时直接调用 agent.model.select（含 reasoningEffort），不重复写事件也不装旧监听', () => {
    const { self, record, installedEvents, appended } = harness();
    const select = vi.fn();
    let currentSel: { provider: string; model: string; reasoningEffort?: string } | undefined;
    record.agent = {
      ...record.agent,
      model: {
        current: () => currentSel,
        select: (sel: { provider: string; model: string; reasoningEffort?: string }) => {
          currentSel = sel;
          select(sel);
        },
      },
    } as SessionRecord['agent'];

    const apply = self.applyModelSelection as (r: SessionRecord, route: { provider: string; model: string; reasoningEffort?: string }) => void;
    apply.call(self, record, { provider: 'deepseek-official', model: 'deepseek-v4', reasoningEffort: 'high' });

    expect(select).toHaveBeenCalledWith({ provider: 'deepseek-official', model: 'deepseek-v4', reasoningEffort: 'high' });
    expect(installedEvents).toEqual([]);
    expect(appended).toEqual([]);

    // syncExplicitRoute 比对 reasoningEffort：相同时不重复 select，变化时同步更新
    const resolve = (self.modelResolver as { getExplicitRoute: { mockReturnValue: (v: unknown) => void } }).getExplicitRoute;
    resolve.mockReturnValue({ provider: 'deepseek-official', model: 'deepseek-v4', reasoningEffort: 'high' });
    (self.syncExplicitRoute as (r: SessionRecord) => void).call(self, record);
    expect(select).toHaveBeenCalledTimes(1);

    resolve.mockReturnValue({ provider: 'deepseek-official', model: 'deepseek-v4', reasoningEffort: 'low' });
    (self.syncExplicitRoute as (r: SessionRecord) => void).call(self, record);
    expect(select).toHaveBeenCalledTimes(2);
    expect(select).toHaveBeenLastCalledWith({ provider: 'deepseek-official', model: 'deepseek-v4', reasoningEffort: 'low' });
  });

  it('setReasoningEffort 校验档位、落盘偏好并就地应用到活跃会话，reset 仅清 effort 保留模型', async () => {
    const { self, record, sessions } = harness();
    const select = vi.fn();
    let currentSel: { provider: string; model: string; reasoningEffort?: string } | undefined = {
      provider: 'deepseek-official',
      model: 'deepseek-v4',
    };
    record.agent = {
      ...record.agent,
      model: {
        current: () => currentSel,
        select: (sel: { provider: string; model: string; reasoningEffort?: string }) => {
          currentSel = sel;
          select(sel);
        },
      },
    } as SessionRecord['agent'];
    sessions.set(record.sessionKey, record);

    const setOverride = vi.fn();
    const hasOverride = vi.fn(() => true);
    Object.assign(self.modelResolver as object, {
      setOverride,
      hasOverride,
      resolveModelInfo: vi.fn(async () => ({
        provider: 'deepseek-official',
        id: 'deepseek-v4',
        reasoning: {
          efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
          defaultEffort: 'medium',
        },
      })),
      validateCallConfig: vi.fn(async () => ({ ok: true })),
    });
    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    for (const m of ['resolveCurrentRoute', 'personaModelRoute', 'validateModelEffort', 'setReasoningEffort', 'inspectReasoningEffort']) {
      self[m] = proto[m];
    }

    const resOk = await (self.setReasoningEffort as (s: string, p: string, e: string | undefined) => Promise<{ ok: boolean; effort?: string }>)
      .call(self, 'c2c', 'p', 'HIGH');
    expect(resOk).toMatchObject({ ok: true, effort: 'high' });
    expect(setOverride).toHaveBeenCalledWith('qqbot:1:c2c:p', {
      provider: 'deepseek-official',
      model: 'deepseek-v4',
      reasoningEffort: 'high',
    });
    expect(select).toHaveBeenCalledWith({
      provider: 'deepseek-official',
      model: 'deepseek-v4',
      reasoningEffort: 'high',
    });

    const resInvalid = await (self.setReasoningEffort as (s: string, p: string, e: string | undefined) => Promise<{ ok: boolean; reason?: string }>)
      .call(self, 'c2c', 'p', 'extreme');
    expect(resInvalid).toMatchObject({ ok: false, reason: 'invalid' });

    const resReset = await (self.setReasoningEffort as (s: string, p: string, e: string | undefined) => Promise<{ ok: boolean; effort?: string }>)
      .call(self, 'c2c', 'p', undefined);
    expect(resReset).toMatchObject({ ok: true });
    expect(resReset.effort).toBeUndefined();
    expect(setOverride).toHaveBeenLastCalledWith('qqbot:1:c2c:p', {
      provider: 'deepseek-official',
      model: 'deepseek-v4',
    });
  });

  it('插件重载后 sessions 为空但宿主 agent 仍存活时，/model 与 /effort 立即命中活 agent 生效', async () => {
    const { self, record } = harness();
    const select = vi.fn();
    let currentSel: { provider: string; model: string; reasoningEffort?: string } = {
      provider: 'agy-agent',
      model: 'gemini-4-carbon',
      reasoningEffort: 'high',
    };
    const liveAgent = {
      ...record.agent,
      model: {
        current: () => currentSel,
        select: (sel: { provider: string; model: string; reasoningEffort?: string }) => {
          currentSel = sel;
          select(sel);
        },
      },
    } as SessionRecord['agent'];
    // sessions Map 为空（模拟插件重载后还没发过消息），仅宿主 agents 注册表存活
    self.agents = { get: vi.fn((id: string) => (id === 's' ? liveAgent : undefined)) };
    self.currentSessionId = () => 's';
    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    for (const m of [
      'sessionIdFor',
      'getEffectiveModel',
      'setModelOverride',
      'resolveCurrentRoute',
      'validateModelEffort',
      'setReasoningEffort',
      'inspectReasoningEffort',
      'clearModelOverride',
    ]) {
      self[m] = proto[m];
    }
    Object.assign(self.modelResolver as object, {
      hasOverride: vi.fn(() => true),
      resolveModelInfo: vi.fn(async () => ({
        provider: 'agy-agent',
        id: 'gemini-4-neon',
        reasoning: {
          efforts: [{ id: 'high', name: 'High' }, { id: 'xhigh', name: 'XHigh' }],
          defaultEffort: 'high',
        },
      })),
      validateCallConfig: vi.fn(async () => ({ ok: true })),
    });

    // 1. /model 查看优先读宿主活 agent 当前值（Web UI 切过的 carbon）
    expect((self.getEffectiveModel as (s: string, p: string) => unknown).call(self, 'c2c', 'p')).toEqual({
      provider: 'agy-agent',
      model: 'gemini-4-carbon',
      reasoningEffort: 'high',
    });
    // 空 peerId（/bot-version）不走活 agent 查询，回退默认配置
    expect((self.getEffectiveModel as (s: string, p: string) => unknown).call(self, 'c2c', '')).toEqual({
      provider: 'd',
      model: 'm',
    });

    // 2. /model 切换立即作用于宿主活 agent，不掉进 no active session
    await (self.setModelOverride as (s: string, p: string, r: unknown) => Promise<boolean>)
      .call(self, 'c2c', 'p', { provider: 'agy-agent', model: 'gemini-4-neon' });
    expect(select).toHaveBeenLastCalledWith({ provider: 'agy-agent', model: 'gemini-4-neon' });

    // 3. 紧接着 /effort xhigh 立即命中同一活 agent，activeSession=true
    const effortRes = await (self.setReasoningEffort as (s: string, p: string, e: string) => Promise<{ ok: boolean; activeSession?: boolean }>)
      .call(self, 'c2c', 'p', 'xhigh');
    expect(effortRes).toMatchObject({ ok: true, activeSession: true });
    expect(select).toHaveBeenLastCalledWith({
      provider: 'agy-agent',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    });

    // 4. /model reset 立即把活 agent 切回默认路由
    await (self.clearModelOverride as (s: string, p: string) => Promise<unknown>).call(self, 'c2c', 'p');
    expect(select).toHaveBeenLastCalledWith({ provider: 'd', model: 'm' });
  });

  it('clearModelOverride 在无 QQ override 但 Web UI 切偏活跃会话时也能把活 agent 重置回默认', async () => {
    const { self, record } = harness();
    const select = vi.fn();
    const liveAgent = {
      ...record.agent,
      model: {
        current: () => ({ provider: 'agy-agent', model: 'gemini-4-carbon', reasoningEffort: 'high' }),
        select,
      },
    } as SessionRecord['agent'];
    self.agents = { get: vi.fn((id: string) => (id === 's' ? liveAgent : undefined)) };
    self.currentSessionId = () => 's';
    (self.modelResolver as { clearOverride: ReturnType<typeof vi.fn> }).clearOverride.mockReturnValue(false);
    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    self.sessionIdFor = proto.sessionIdFor;
    self.clearModelOverride = proto.clearModelOverride;

    await (self.clearModelOverride as (s: string, p: string) => Promise<unknown>).call(self, 'c2c', 'p');
    expect(select).toHaveBeenCalledWith({ provider: 'd', model: 'm' });
  });

  it('syncHostModelSelection 将 Web UI 外部切换同步回 model-prefs，但忽略自身 applyModelSelection 与非当前会话', async () => {
    const { self, record, sessions } = harness();
    const setOverride = (self.modelResolver as { setOverride: ReturnType<typeof vi.fn> }).setOverride;
    const getOverride = (self.modelResolver as { getOverride: ReturnType<typeof vi.fn> }).getOverride;
    const findById = (self.modelResolver as { findSessionKeyBySessionId: ReturnType<typeof vi.fn> }).findSessionKeyBySessionId;
    self.config = { appId: '1' };
    self.currentSessionId = (k: string) => (k === 'qqbot:1:c2c:p' ? 's' : 'other');
    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    self.syncHostModelSelection = proto.syncHostModelSelection;
    self.clearModelOverride = proto.clearModelOverride;
    self.sessionIdFor = proto.sessionIdFor;

    // 1. 未挂载到 sessions 时通过持久化 sessionId 反查并回写 override
    findById.mockImplementation((id: string, prefix?: string) => (id === 's' && prefix === 'qqbot:1:' ? 'qqbot:1:c2c:p' : undefined));
    expect((self.syncHostModelSelection as (sid: string, data: unknown) => boolean)
      .call(self, 's', { provider: 'agy-agent', model: 'gemini-4-neon', reasoningEffort: 'xhigh' })).toBe(true);
    expect(setOverride).toHaveBeenCalledWith('qqbot:1:c2c:p', {
      provider: 'agy-agent',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    });

    // 2. 与已有 override 完全一致时不再重复落盘
    getOverride.mockReturnValue({ provider: 'agy-agent', model: 'gemini-4-neon', reasoningEffort: 'xhigh' });
    expect((self.syncHostModelSelection as (sid: string, data: unknown) => boolean)
      .call(self, 's', { provider: 'agy-agent', model: 'gemini-4-neon', reasoningEffort: 'xhigh' })).toBe(false);
    expect(setOverride).toHaveBeenCalledTimes(1);

    // 3. 自身 applyModelSelection（如 clearModelOverride）同步触发的 model/selection 不得反写回 override
    getOverride.mockReturnValue(undefined);
    record.agent = {
      ...record.agent,
      model: {
        current: () => ({ provider: 'agy-agent', model: 'gemini-4-neon' }),
        select: (sel: { provider: string; model: string; reasoningEffort?: string }) => {
          // 模拟宿主 session.append 同步广播 session/event
          (self.syncHostModelSelection as (sid: string, data: unknown) => boolean).call(self, 's', sel);
        },
      },
    } as SessionRecord['agent'];
    sessions.set(record.sessionKey, record);
    await (self.clearModelOverride as (s: string, p: string) => Promise<unknown>).call(self, 'c2c', 'p');
    expect(setOverride).toHaveBeenCalledTimes(1);

    // 4. 非 QQ 会话或已切换人设的旧会话被忽略
    expect((self.syncHostModelSelection as (sid: string, data: unknown) => boolean)
      .call(self, 'unknown-web-session', { provider: 'agy-agent', model: 'gemini-4-carbon' })).toBe(false);
    findById.mockReturnValueOnce('qqbot:1:c2c:other');
    expect((self.syncHostModelSelection as (sid: string, data: unknown) => boolean)
      .call(self, 'stale-persona-session', { provider: 'agy-agent', model: 'gemini-4-carbon' })).toBe(false);
  });

  it('0.1.x 热重载后替换旧 fallback 选择器，最终 agent/request 路由走新模型而非被旧监听覆盖', async () => {
    type WaterfallHandler = (...args: unknown[]) => Promise<unknown>;
    const handlers = new Map<string, WaterfallHandler[]>();
    const runWaterfall = async (event: string, args: unknown[], base: () => Promise<unknown>): Promise<unknown> => {
      const list = [...(handlers.get(event) ?? [])];
      let idx = 0;
      const dispatch = async (): Promise<unknown> => {
        const fn = list[idx++];
        if (fn === undefined) return base();
        return fn(...args, dispatch);
      };
      return dispatch();
    };
    const makeCtx = () => ({
      on: (event: string, fn: WaterfallHandler) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
        return () => {
          const cur = handlers.get(event);
          if (!cur) return;
          const i = cur.indexOf(fn);
          if (i >= 0) cur.splice(i, 1);
        };
      },
    });

    const sharedAgent = {
      status: 'idle',
      ctx: makeCtx(),
      session: { id: 's-legacy', append: vi.fn(), requestHeader: () => undefined },
    } as unknown as SessionRecord['agent'];

    const s1 = harness();
    const s2 = harness();
    s1.self.agents = { get: vi.fn(() => sharedAgent) };
    s1.self.currentSessionId = () => 's-legacy';
    s1.self.sessionIdFor = SessionManager.prototype.sessionIdFor;
    s1.self.setModelOverride = SessionManager.prototype.setModelOverride;
    s2.self.agents = { get: vi.fn(() => sharedAgent) };
    s2.self.currentSessionId = () => 's-legacy';
    s2.self.sessionIdFor = SessionManager.prototype.sessionIdFor;
    s2.self.setModelOverride = SessionManager.prototype.setModelOverride;

    // 实例 1 先切到旧模型 A，模拟插件重载后新实例 2 切到新模型 B
    await (s1.self.setModelOverride as (sc: string, p: string, r: unknown) => Promise<boolean>)
      .call(s1.self, 'c2c', 'p', { provider: 'old-p', model: 'old-m' });
    await (s2.self.setModelOverride as (sc: string, p: string, r: unknown) => Promise<boolean>)
      .call(s2.self, 'c2c', 'p', { provider: 'new-p', model: 'new-m' });

    await runWaterfall('system-prompt/assemble', [{ variables: {} }, {}], async () => ({ variables: {} }));
    const reqResult = await runWaterfall('agent/request', [{}], async () => ({ provider: 'base', model: 'base' }));
    expect(reqResult).toEqual({ provider: 'new-p', model: 'new-m' });
    expect(handlers.get('agent/request')?.length).toBe(1);
    expect(typeof installModelSelection).toBe('function');

    (s2.self.releaseFallbackModelSelection as (a: SessionRecord['agent']) => void).call(s2.self, sharedAgent);
    expect(handlers.get('agent/request')?.length).toBe(0);
  });

  it('派生 sessionId 未写入 sessionIds 表时，syncHostModelSelection 仍能反查已知 peer 并同步，且选回默认时清掉 override（故障转移时保留）', () => {
    const { self } = harness();
    const setOverride = (self.modelResolver as { setOverride: ReturnType<typeof vi.fn> }).setOverride;
    const clearOverride = (self.modelResolver as { clearOverride: ReturnType<typeof vi.fn> }).clearOverride;
    const getFailover = (self.modelResolver as { getFailover: ReturnType<typeof vi.fn> }).getFailover;
    const listKnown = (self.modelResolver as { listKnownSessionKeys: ReturnType<typeof vi.fn> }).listKnownSessionKeys;
    self.config = { appId: '1' };
    self.currentSessionId = (k: string) => (k === 'qqbot:1:c2c:p' ? 'derived-sid-1' : 'other-sid');
    listKnown.mockReturnValue(['qqbot:1:c2c:p']);
    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    self.syncHostModelSelection = proto.syncHostModelSelection;

    expect((self.syncHostModelSelection as (sid: string, data: unknown) => boolean)
      .call(self, 'derived-sid-1', { provider: 'agy-agent', model: 'gemini-4-carbon' })).toBe(true);
    expect(setOverride).toHaveBeenCalledWith('qqbot:1:c2c:p', { provider: 'agy-agent', model: 'gemini-4-carbon' });

    clearOverride.mockReturnValue(true);
    expect((self.syncHostModelSelection as (sid: string, data: unknown) => boolean)
      .call(self, 'derived-sid-1', { provider: 'd', model: 'm' })).toBe(true);
    expect(clearOverride).toHaveBeenCalledWith('qqbot:1:c2c:p');
    expect(setOverride).toHaveBeenCalledTimes(1);

    getFailover.mockReturnValue({ provider: 'backup', model: 'fallback-m' });
    expect((self.syncHostModelSelection as (sid: string, data: unknown) => boolean)
      .call(self, 'derived-sid-1', { provider: 'd', model: 'm' })).toBe(true);
    expect(setOverride).toHaveBeenLastCalledWith('qqbot:1:c2c:p', { provider: 'd', model: 'm' });
  });

  it('/effort 等待元数据期间若 Web UI 切走模型，拒绝提交旧快照，不把活会话和 override 倒灌回旧模型', async () => {
    const { self, record } = harness();
    const select = vi.fn();
    const setOverride = (self.modelResolver as { setOverride: ReturnType<typeof vi.fn> }).setOverride;
    let currentSel: { provider: string; model: string; reasoningEffort?: string } = {
      provider: 'p-a',
      model: 'model-a',
      reasoningEffort: 'high',
    };
    const liveAgent = {
      ...record.agent,
      model: {
        current: () => currentSel,
        select: (sel: { provider: string; model: string; reasoningEffort?: string }) => {
          currentSel = sel;
          select(sel);
        },
      },
    } as SessionRecord['agent'];
    self.agents = { get: vi.fn((id: string) => (id === 's' ? liveAgent : undefined)) };
    self.currentSessionId = () => 's';
    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    for (const m of ['sessionIdFor', 'resolveCurrentRoute', 'validateModelEffort', 'setReasoningEffort']) {
      self[m] = proto[m];
    }
    let releaseInfo!: () => void;
    Object.assign(self.modelResolver as object, {
      hasOverride: vi.fn(() => true),
      resolveModelInfo: vi.fn(() => new Promise((resolve) => {
        releaseInfo = () => resolve({ provider: 'p-a', id: 'model-a', reasoning: { efforts: [{ id: 'high', name: 'High' }] } });
      })),
    });

    const pendingReset = (self.setReasoningEffort as (s: string, p: string, e: undefined) => Promise<{ ok: boolean; reason?: string }>)
      .call(self, 'c2c', 'p', undefined);
    currentSel = { provider: 'p-b', model: 'model-b' };
    releaseInfo();

    const outcome = await pendingReset;
    expect(outcome).toMatchObject({ ok: false, reason: 'rejected' });
    expect(select).not.toHaveBeenCalled();
    expect(setOverride).not.toHaveBeenCalled();
    expect(currentSel).toEqual({ provider: 'p-b', model: 'model-b' });
  });

  it('人设交接缓存路由后若 Web UI 显式切模型，getOrCreate 不再把活会话覆写回交接旧模型', async () => {
    const { self, record } = harness();
    const select = vi.fn();
    let currentSel = { provider: 'p-b', model: 'model-b' };
    const liveAgent = {
      ...record.agent,
      model: {
        current: () => currentSel,
        select: (sel: { provider: string; model: string }) => {
          currentSel = sel;
          select(sel);
        },
      },
    } as unknown as SessionRecord['agent'];
    self.agents = { get: vi.fn(() => liveAgent) };
    self.config = { appId: '1' };
    self.currentSessionId = () => 's';
    self.personaRoutes = new Map([['qqbot:1:c2c:p', { provider: 'p-a', model: 'model-a' }]]);
    (self.modelResolver as { findSessionKeyBySessionId: ReturnType<typeof vi.fn> }).findSessionKeyBySessionId.mockReturnValue('qqbot:1:c2c:p');
    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    self.syncHostModelSelection = proto.syncHostModelSelection;
    self.personaModelRoute = proto.personaModelRoute;

    expect((self.syncHostModelSelection as (sid: string, data: unknown) => boolean)
      .call(self, 's', { provider: 'p-b', model: 'model-b' })).toBe(true);
    expect((self.personaRoutes as Map<string, unknown>).has('qqbot:1:c2c:p')).toBe(false);

    await SessionManager.prototype.getOrCreate.call(
      self as unknown as SessionManager, 'c2c', 'p', 'p', record.replyTarget,
    );
    expect(select).not.toHaveBeenCalled();
    expect(currentSel).toEqual({ provider: 'p-b', model: 'model-b' });
  });

  it('插件重载后 /bot-status 能读到宿主存活会话与锁定 preset，不拿下一会话偏好填充', () => {
    const { self, record } = harness();
    const liveAgent = {
      ...record.agent,
      model: {
        current: () => ({ provider: 'agy-agent', model: 'gemini-4-neon', reasoningEffort: 'xhigh' }),
        select: vi.fn(),
      },
      session: {
        ...record.agent.session,
        id: '43768f2f-12bf-4ceb-9f42-1db3df48106e',
        header: { agentPreset: 'P1' },
        snapshotEvents: () => [{ type: 'user/message' }, { type: 'assistant/message' }],
      },
    } as unknown as SessionRecord['agent'];
    self.agents = { get: vi.fn((id: string) => (id === '43768f2f-12bf-4ceb-9f42-1db3df48106e' ? liveAgent : undefined)) };
    self.currentSessionId = () => '43768f2f-12bf-4ceb-9f42-1db3df48106e';
    self.getEffectivePreset = vi.fn(() => 'P2');
    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    for (const m of ['sessionIdFor', 'getSessionRecord', 'getEffectiveModel', 'getStatus', 'countMessages']) {
      self[m] = proto[m];
    }
    const cmd = statusCommand({ manager: self as unknown as SessionManager, config: {} as never });
    const output = cmd.handler({
      message: { messageType: 'c2c', senderId: 'p', messageId: 'm1' },
    } as never);
    expect(output).toContain('📊 会话状态');
    expect(output).toContain('43768f2f');
    expect(output).toContain('agy-agent/gemini-4-neon');
    expect(output).toContain('推理强度: xhigh');
    expect(output).toContain('Preset: P1');
    expect(output).not.toContain('Preset: P2');
    expect(output).toContain('消息数: 2');

    // 无法读到持久化 header 时显示「未知」，绝不拿下一会话偏好 P2 填充
    const headerlessAgent = {
      ...liveAgent,
      session: {
        id: '43768f2f-12bf-4ceb-9f42-1db3df48106e',
        snapshotEvents: () => [{ type: 'user/message' }],
      },
    } as unknown as SessionRecord['agent'];
    self.agents = { get: vi.fn(() => headerlessAgent) };
    const unknownOutput = cmd.handler({
      message: { messageType: 'c2c', senderId: 'p', messageId: 'm2' },
    } as never);
    expect(unknownOutput).toContain('Preset: 未知');
    expect(unknownOutput).not.toContain('Preset: P2');
  });

  it('生产 wireHostSessionEvents 接线 + 真实 SessionStore.append：外部切换落盘，自身 clearModelOverride 不回写 override', async () => {
    const root = new Context();
    const storeFiber = root.plugin(SessionStore);
    await storeFiber.await();
    try {
      const store = root.get('sessions') as SessionStore;
      const session = store.create(SessionId('s'));
      const { self, record, sessions } = harness();
      const setOverride = (self.modelResolver as { setOverride: ReturnType<typeof vi.fn> }).setOverride;
      const proto = SessionManager.prototype as unknown as Record<string, unknown>;
      self.syncHostModelSelection = proto.syncHostModelSelection;
      self.clearModelOverride = proto.clearModelOverride;
      self.sessionIdFor = proto.sessionIdFor;
      record.agent = {
        ...record.agent,
        session,
        model: {
          current: () => ({ provider: 'agy-agent', model: 'gemini-4-neon' }),
          select: (sel: { provider: string; model: string; reasoningEffort?: string }) => {
            session.append('model/selection', sel);
          },
        },
      } as unknown as SessionRecord['agent'];
      sessions.set(record.sessionKey, record);

      wireHostSessionEvents(root, self as unknown as SessionManager, {
        isSilentCapturing: () => false,
        routeSessionEvent: vi.fn(),
      });

      // 外部（Web UI）通过真实 SessionStore.append 广播 session/event -> 生产接线同步到 model-prefs
      session.append('model/selection', { provider: 'agy-agent', model: 'gemini-4-neon' });
      expect(setOverride).toHaveBeenCalledTimes(1);
      expect(setOverride).toHaveBeenLastCalledWith('qqbot:1:c2c:p', { provider: 'agy-agent', model: 'gemini-4-neon' });

      // 自身 clearModelOverride 调用 agent.model.select -> 真实 SessionStore.append 同步触发 session/event -> 被重入守卫拦截
      await (self.clearModelOverride as (s: string, p: string) => Promise<unknown>).call(self, 'c2c', 'p');
      expect(setOverride).toHaveBeenCalledTimes(1);
    } finally {
      await root.fiber.dispose();
    }
  });

  it('离线对账不把历史 /model reset 或交接前旧事件当成新 Web 选择，仅消费严格晚于水位的事件', async () => {
    // 1. /model reset 选回当时默认 D，重载后配置默认改为 C：首次挂回存活 agent 不得写出 override=D
    const events: Array<{ type: string; seq: number; data?: unknown }> = [];
    let currentSel = { provider: 'p-a', model: 'model-a' };
    const liveAgent = {
      status: 'idle',
      ctx: { on: () => () => {} },
      model: {
        current: () => currentSel,
        select: (sel: { provider: string; model: string }) => {
          currentSel = sel;
          events.push({ type: 'model/selection', seq: events.length, data: sel });
        },
      },
      session: {
        id: 's-reset',
        snapshotEvents: () => events,
      },
      cancel: vi.fn(),
    } as unknown as SessionRecord['agent'];

    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    const makeInstance = (defaultRoute: { provider: string; model: string }) => {
      const h = harness();
      h.self.agents = { get: vi.fn((id: string) => (id === 's-reset' ? liveAgent : undefined)) };
      h.self.currentSessionId = () => 's-reset';
      h.self.sessionIdFor = proto.sessionIdFor;
      h.self.clearModelOverride = proto.clearModelOverride;
      h.self.syncHostModelSelection = proto.syncHostModelSelection;
      h.self.disposeAll = proto.disposeAll;
      h.self.evictor = { dispose: vi.fn() };
      h.self.stagedNoteRecalls = new Map();
      (h.self.modelResolver as Record<string, unknown>).resolveDefault = vi.fn(() => defaultRoute);
      (h.self.modelResolver as Record<string, unknown>).getEffectiveRoute = vi.fn(() => defaultRoute);
      (h.self.modelResolver as Record<string, unknown>).hasOverride = vi.fn(() => false);
      return h;
    };

    const inst1 = makeInstance({ provider: 'p-d', model: 'model-d' });
    await (inst1.self.clearModelOverride as (s: string, p: string) => Promise<unknown>).call(inst1.self, 'c2c', 'p');
    await (inst1.self.disposeAll as () => Promise<void>).call(inst1.self);

    const inst2 = makeInstance({ provider: 'p-c', model: 'model-c' });
    const setOverride2 = (inst2.self.modelResolver as { setOverride: ReturnType<typeof vi.fn> }).setOverride;
    await SessionManager.prototype.getOrCreate.call(
      inst2.self as unknown as SessionManager, 'c2c', 'p', 'p', inst2.record.replyTarget,
    );
    expect(setOverride2).not.toHaveBeenCalled();

    // 2. 重载窗口期间 Web UI 真的写入了严格晚于水位的 model/selection (seq 递增) -> 挂回时对账同步
    await (inst2.self.disposeAll as () => Promise<void>).call(inst2.self);
    liveAgent.model!.select({ provider: 'p-web', model: 'model-web' });
    const inst3 = makeInstance({ provider: 'p-c', model: 'model-c' });
    const setOverride3 = (inst3.self.modelResolver as { setOverride: ReturnType<typeof vi.fn> }).setOverride;
    await SessionManager.prototype.getOrCreate.call(
      inst3.self as unknown as SessionManager, 'c2c', 'p', 'p', inst3.record.replyTarget,
    );
    expect(setOverride3).toHaveBeenCalledWith('qqbot:1:c2c:p', { provider: 'p-web', model: 'model-web' });

    // 3. 人设交接已决定携带 A，目标存活会话有交接前历史选择 B：首次挂回不得反写 B 或取消交接，而是应用 A
    const handoffEvents = [{ type: 'model/selection', seq: 0, data: { provider: 'p-b', model: 'model-b' } }];
    let handoffSel = { provider: 'p-b', model: 'model-b' };
    const handoffSelect = vi.fn((sel: { provider: string; model: string }) => {
      handoffSel = sel;
      handoffEvents.push({ type: 'model/selection', seq: handoffEvents.length, data: sel });
    });
    const targetLiveAgent = {
      status: 'idle',
      ctx: { on: () => () => {} },
      model: { current: () => handoffSel, select: handoffSelect },
      session: { id: 's-handoff', snapshotEvents: () => handoffEvents },
    } as unknown as SessionRecord['agent'];
    const h = harness();
    h.self.agents = { get: vi.fn((id: string) => (id === 's-handoff' ? targetLiveAgent : undefined)) };
    h.self.currentSessionId = () => 's-handoff';
    h.self.syncHostModelSelection = proto.syncHostModelSelection;
    h.self.personaModelRoute = proto.personaModelRoute;
    h.self.personaRoutes = new Map([['qqbot:1:c2c:p', { provider: 'p-a', model: 'model-a' }]]);
    const setOverrideHandoff = (h.self.modelResolver as { setOverride: ReturnType<typeof vi.fn> }).setOverride;

    await SessionManager.prototype.getOrCreate.call(
      h.self as unknown as SessionManager, 'c2c', 'p', 'p', h.record.replyTarget,
    );
    expect(setOverrideHandoff).not.toHaveBeenCalled();
    expect(handoffSelect).toHaveBeenCalledWith({ provider: 'p-a', model: 'model-a' });
    expect(handoffSel).toEqual({ provider: 'p-a', model: 'model-a' });
  });

  it('0.1.x 插件卸载后存活 agent 保留 fallback 路由：新实例挂回且不再执行 /model，请求仍走 B 而非回退 D', async () => {
    type WaterfallHandler = (...args: unknown[]) => Promise<unknown>;
    const handlers = new Map<string, WaterfallHandler[]>();
    const runWaterfall = async (event: string, args: unknown[], base: () => Promise<unknown>): Promise<unknown> => {
      const list = [...(handlers.get(event) ?? [])];
      let idx = 0;
      const dispatch = async (): Promise<unknown> => {
        const fn = list[idx++];
        if (fn === undefined) return base();
        return fn(...args, dispatch);
      };
      return dispatch();
    };
    const events: Array<{ type: string; seq: number; data: unknown }> = [];
    const sharedAgent = {
      status: 'idle',
      ctx: {
        on: (event: string, fn: WaterfallHandler) => {
          const list = handlers.get(event) ?? [];
          list.push(fn);
          handlers.set(event, list);
          return () => {
            const cur = handlers.get(event);
            if (!cur) return;
            const i = cur.indexOf(fn);
            if (i >= 0) cur.splice(i, 1);
          };
        },
      },
      session: {
        id: 's-01x-reload',
        append: (type: string, payload: unknown) => {
          events.push({ type, seq: events.length, data: payload });
        },
        snapshotEvents: () => events,
      },
      cancel: vi.fn(),
    } as unknown as SessionRecord['agent'];

    let agentAlive = true;
    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    const makeInstance = () => {
      const h = harness();
      h.self.agents = { get: vi.fn((id: string) => (agentAlive && id === 's-01x-reload' ? sharedAgent : undefined)) };
      h.self.currentSessionId = () => 's-01x-reload';
      h.self.sessionIdFor = proto.sessionIdFor;
      h.self.setModelOverride = proto.setModelOverride;
      h.self.getEffectiveModel = proto.getEffectiveModel;
      h.self.disposeAll = proto.disposeAll;
      h.self.evictor = { dispose: vi.fn() };
      h.self.stagedNoteRecalls = new Map();
      return h;
    };

    // 实例 1 选模型 B，并卸载插件（但宿主保留存活 agent）
    const inst1 = makeInstance();
    await (inst1.self.setModelOverride as (sc: string, p: string, r: unknown) => Promise<boolean>)
      .call(inst1.self, 'c2c', 'p', { provider: 'p-b', model: 'model-b' });
    await runWaterfall('system-prompt/assemble', [{ variables: {} }, {}], async () => ({ variables: {} }));
    expect(await runWaterfall('agent/request', [{}], async () => ({ provider: 'p-d', model: 'model-d' })))
      .toEqual({ provider: 'p-b', model: 'model-b' });

    await (inst1.self.disposeAll as () => Promise<void>).call(inst1.self);

    // 实例 2 挂回同一存活 agent，不重新执行 /model，直接发消息 -> 仍走 B 且仅有 1 份监听
    const inst2 = makeInstance();
    await SessionManager.prototype.getOrCreate.call(
      inst2.self as unknown as SessionManager, 'c2c', 'p', 'p', inst2.record.replyTarget,
    );
    expect((inst2.self.getEffectiveModel as (s: string, p: string) => unknown).call(inst2.self, 'c2c', 'p'))
      .toEqual({ provider: 'p-b', model: 'model-b' });
    await runWaterfall('system-prompt/assemble', [{ variables: {} }, {}], async () => ({ variables: {} }));
    expect(await runWaterfall('agent/request', [{}], async () => ({ provider: 'p-d', model: 'model-d' })))
      .toEqual({ provider: 'p-b', model: 'model-b' });
    expect(handlers.get('agent/request')?.length).toBe(1);

    // 当宿主真正销毁 agent 后卸载 -> 监听彻底清理
    agentAlive = false;
    await (inst2.self.disposeAll as () => Promise<void>).call(inst2.self);
    expect(handlers.get('agent/request')?.length).toBe(0);
  });

  it('跟随宿主默认时，Web 换模事件先于 agentDefaultModel 保存完成也不得误写永久 override', async () => {
    let hostDefault = { provider: 'p-d', model: 'model-d' };
    const overrides = new Map<string, { provider: string; model: string; reasoningEffort?: string }>();
    let failover: { provider: string; model: string; reasoningEffort?: string } | undefined;
    const fakePrefs = {
      getOverride: (k: string) => overrides.get(k),
      setOverride: (k: string, r: { provider: string; model: string; reasoningEffort?: string }) => { overrides.set(k, r); },
      clearOverride: (k: string) => overrides.delete(k),
      hasOverride: (k: string) => overrides.has(k),
      getFailover: () => failover,
      findSessionKeyBySessionId: () => undefined,
      listKnownSessionKeys: () => ['qqbot:1:c2c:p'],
    };
    const hostCtx = {
      get: (name: string) => (name === 'agentDefaultModel'
        ? { currentSelection: () => ({ ...hostDefault }) }
        : undefined),
    } as unknown as Context;
    const realResolver = Object.assign(Object.create(ModelResolver.prototype), {
      ctx: hostCtx,
      config: { appId: '1' },
      prefs: fakePrefs,
      settings: { readDefaultRoute: () => undefined },
    }) as ModelResolver;

    const { self, record, sessions } = harness();
    self.config = { appId: '1' };
    self.modelResolver = realResolver;
    const proto = SessionManager.prototype as unknown as Record<string, unknown>;
    self.syncHostModelSelection = proto.syncHostModelSelection;
    sessions.set(record.sessionKey, record);

    expect(realResolver.isFollowingHostDefault('c2c')).toBe(true);

    // 模拟宿主 commands.ts:179-180：先同步发 model/selection=B（此时 hostDefault 仍是旧值 D），随后异步保存全局默认 B
    (self.syncHostModelSelection as (sid: string, data: unknown) => boolean)
      .call(self, 's', { provider: 'p-b', model: 'model-b' });
    expect(overrides.has('qqbot:1:c2c:p')).toBe(false);

    await Promise.resolve().then(() => { hostDefault = { provider: 'p-b', model: 'model-b' }; });
    expect(realResolver.getEffectiveRoute('qqbot:1:c2c:p')).toEqual({ provider: 'p-b', model: 'model-b' });

    // 后续用户在别的 Web 标签改全局默认到 E -> 本会话未被永久锁死在 B，自动跟随 E
    hostDefault = { provider: 'p-e', model: 'model-e' };
    expect(realResolver.getEffectiveRoute('qqbot:1:c2c:p')).toEqual({ provider: 'p-e', model: 'model-e' });

    // 曾有旧 per-peer override A 时，Web 换模到 B（事件先于保存）应清掉旧 override A 而非钉死 B
    overrides.set('qqbot:1:c2c:p', { provider: 'p-a', model: 'model-a' });
    expect((self.syncHostModelSelection as (sid: string, data: unknown) => boolean)
      .call(self, 's', { provider: 'p-b', model: 'model-b' })).toBe(true);
    expect(overrides.has('qqbot:1:c2c:p')).toBe(false);

    // 全局故障转移开启时仍应写入 override，避免 failover 覆盖 Web 显式选择
    failover = { provider: 'backup', model: 'fb' };
    expect((self.syncHostModelSelection as (sid: string, data: unknown) => boolean)
      .call(self, 's', { provider: 'p-b', model: 'model-b' })).toBe(true);
    expect(overrides.get('qqbot:1:c2c:p')).toEqual({ provider: 'p-b', model: 'model-b' });
  });
});
