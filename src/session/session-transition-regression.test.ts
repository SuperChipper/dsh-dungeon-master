import { describe, expect, it, vi } from 'vitest';
import { createSessionManagerHarness, sessionSignal } from '../../tests/session-manager-harness.ts';

/** 在外部服务已收到请求、尚未返回时并发发起下一条命令。 */
function gate() {
  const start = sessionSignal(), end = sessionSignal();
  return { entered: start.promise, release: end.resolve, wait: () => { start.resolve(); return end.promise; } };
}

function setup(services: Record<string, unknown> = {}) {
  const ids = new Map<string, string>();
  const compactNow = vi.fn(async () => ({ shadowedSeqs: [1], shadowedTokenCount: 80 }));
  const dispose = vi.fn(async () => {});
  const resume = vi.fn(async ({ resumeSessionId: id }: { resumeSessionId: string }) => ({
    agent: { id, status: 'idle', session: { id }, options: { provider: 'test', model: 'test' } },
    dispose,
  }));
  const manager = createSessionManagerHarness({
    agents: { get: () => undefined, resume },
    ctx: { get: (name: string) => name === 'compaction' ? { compactNow } : undefined },
    logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    modelResolver: {
      getSessionId: (key: string) => ids.get(key),
      setSessionId: (key: string, id: string) => ids.set(key, id),
      getPreset: vi.fn(), getResumeRoute: vi.fn(), getEffectiveRoute: vi.fn(), getOverride: vi.fn(),
    },
    schedules: { capture: vi.fn(), excludeTarget: vi.fn(), immediate: vi.fn() },
    ...services,
  });
  return { manager, compactNow, dispose, resume };
}

describe('同一聊天的并发命令', () => {
  it('临时会话手动压缩期间阻止切人设与重开，同 ID 的群不受私聊影响，压缩失败后可重试', async () => {
    const { manager, compactNow } = setup();
    const summary = gate();
    compactNow.mockImplementationOnce(async () => {
      await summary.wait();
      throw new Error('摘要服务不可用');
    });
    const first = manager.compact('c2c', 'peer');
    await summary.entered;
    expect(await manager.switchPersona('peer', 'other', 'c2c')).toBe('busy');
    expect(await manager.startNewSession('c2c', 'peer', { handoff: false })).toBe('busy');
    expect(await manager.compact('group', 'peer')).toMatchObject({ ok: true });
    summary.release();
    expect(await first).toMatchObject({ ok: false, reason: 'failed' });
    expect(await manager.compact('c2c', 'peer')).toMatchObject({ ok: true });
  });

  it('等旧句柄释放时 /new blank 更换绑定，排队的压缩不能转而压缩新会话', async () => {
    const { manager, dispose, resume, compactNow } = setup();
    const closing = gate();
    dispose.mockImplementationOnce(closing.wait);
    const oldId = manager.sessionIdFor('c2c', 'peer');
    const first = manager.compact('c2c', 'peer');
    await closing.entered;
    const second = manager.compact('c2c', 'peer');
    expect(await manager.startNewSession('c2c', 'peer', { handoff: false })).toBe(false);
    const nextId = manager.sessionIdFor('c2c', 'peer');
    expect(nextId).not.toBe(oldId);
    closing.release();
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toEqual({ ok: false, reason: 'busy' });
    expect(resume).toHaveBeenCalledOnce();
    expect(compactNow).toHaveBeenCalledOnce();
    expect(await manager.compact('c2c', 'peer')).toMatchObject({ ok: true });
    expect(resume).toHaveBeenLastCalledWith(expect.objectContaining({ resumeSessionId: nextId }));
  });

  it('重开新团等待旧战斗收尾时，切人设等待提交并按新团状态拒绝，重开聊天立即返回忙碌', async () => {
    const combat = gate();
    let active = false;
    const { manager } = setup({
      personaStore: { currentId: () => 'default' },
      combatAgents: { clearSessionState: combat.wait },
      dndService: {
        store: { load: () => undefined },
        library: { get: () => ({ id: 'adventure' }) },
        active: () => active ? { campaign: {} } : undefined,
        start: () => { active = true; return { campaign: {}, adventure: { id: 'adventure' } }; },
      },
    });
    const starting = manager.startDndSession({ scope: 'group', peerId: 'peer', fresh: true, adventureId: 'adventure' });
    await combat.entered;
    expect(await manager.startNewSession('group', 'peer', { handoff: true })).toBe('busy');
    const switching = manager.switchPersona('peer', 'other');
    expect(manager.getPersonaSwitchState('group', 'peer')).toBe('transitioning');
    combat.release();
    expect(await starting).toMatchObject({ status: 'started' });
    expect(await switching).toBe('dnd');
    expect(manager.getPersonaSwitchState('group', 'peer')).toBe('idle');
  });
});

describe('跑团子插件单独重载', () => {
  const peer = { scope: 'group', peerId: 'peer' } as const;
  const end = { ...peer, senderId: 'player', target: { scope: 'group', targetId: 'peer' } } as const;
  const key = 'qqbot:test:group:peer';
  const service = () => ({
    store: { load: () => undefined },
    library: { get: () => ({ id: 'adventure' }) },
    validateStop: () => ({ ok: true, active: true }),
    start: vi.fn(), stop: vi.fn(() => ({})), switchArchive: vi.fn(),
    onStateChange: vi.fn(), completeEndPreparation: vi.fn(), buildEndPreparationPrompt: vi.fn(() => 'prepare'),
  });

  it('选择战斗子代理返回前卸载，普通入站回到主会话，过期按钮不投递', async () => {
    const choosing = gate();
    const main = { sessionKey: key, agent: { status: 'idle', followup: vi.fn() } };
    const child = { sessionKey: key, agent: { status: 'idle', followup: vi.fn() } };
    const { manager } = setup({
      dndService: service(), sessions: new Map([[key, main]]),
      combatAgents: { select: async () => { await choosing.wait(); return child; } },
    });
    const incoming = manager.routeDndRecord(main as never);
    const button = manager.sendDndFollowup(main as never, '过期按钮');
    await choosing.entered;
    manager.combatAgents = undefined;
    manager.dndService = undefined;
    choosing.release();
    await expect(incoming).resolves.toBe(main);
    await button;
    expect(child.agent.followup).not.toHaveBeenCalled();
    expect(main.agent.followup).not.toHaveBeenCalled();
  });

  it('DM 已收到备团请求后插件换代，旧回调只清理原团档并释放锁', async () => {
    const idle = gate(), old = service(), next = service();
    const agent = { status: 'idle', followup: vi.fn(), whenIdle: idle.wait };
    const { manager } = setup({ dndService: old, sessions: new Map([[key, { agent, sessionKey: key }]]) });
    await expect(manager.endDndSession({ ...end, senderId: '' })).resolves.toMatchObject({ status: 'handed_off' });
    manager.dndService = next as never;
    idle.release();
    await vi.waitFor(() => expect(old.completeEndPreparation).toHaveBeenCalledOnce());
    expect(next.completeEndPreparation).not.toHaveBeenCalled();
    expect(manager.contextLocks.status(key).locked).toBe(false);
  });

  it('重开团等待子代理收尾期间卸载，不向旧团档落盘且释放锁', async () => {
    const combat = gate(), old = service();
    const { manager } = setup({ dndService: old, combatAgents: { clearSessionState: combat.wait } });
    const starting = manager.startDndSession({ ...peer, fresh: true, adventureId: 'adventure' });
    await combat.entered;
    manager.dndService = undefined;
    combat.release();
    await expect(starting).resolves.toMatchObject({ status: 'error' });
    expect(old.start).not.toHaveBeenCalled();
    expect(manager.contextLocks.status(key).locked).toBe(false);
    await manager.waitForDndTransition('group', 'peer');
  });

  it('切档已登记、尚未执行时换代，不写入任何实例', async () => {
    const old = service(), next = service();
    const { manager } = setup({ dndService: old });
    const switching = manager.switchDndSession({ ...peer, target: '1' });
    manager.dndService = next as never;
    await expect(switching).resolves.toMatchObject({ status: 'error' });
    expect(old.switchArchive).not.toHaveBeenCalled();
    expect(next.switchArchive).not.toHaveBeenCalled();
    expect(manager.contextLocks.status(key).locked).toBe(false);
  });

  it('停团等待主 DM 取消时换代，不把旧请求转交给新团档', async () => {
    const idle = gate(), old = service(), next = service();
    const agent = { status: 'running', cancel: vi.fn(), whenIdle: idle.wait };
    const { manager } = setup({ dndService: old, sessions: new Map([[key, { agent }]]) });
    const stopping = manager.endDndSession(end);
    await idle.entered;
    manager.dndService = next as never;
    idle.release();
    await expect(stopping).resolves.toMatchObject({ status: 'error' });
    expect(old.stop).not.toHaveBeenCalled();
    expect(next.stop).not.toHaveBeenCalled();
    expect(manager.contextLocks.status(key).locked).toBe(false);
  });

  it('已停团但唤醒备团 DM 时换代，只结清旧实例的备团记录', async () => {
    const opening = gate(), old = service(), next = service();
    const followup = vi.fn();
    const { manager } = setup({
      dndService: old,
      openSession: async () => { await opening.wait(); return { agent: { followup } }; },
    });
    const stopping = manager.endDndSession(end);
    await opening.entered;
    expect(old.stop).toHaveBeenCalledOnce();
    manager.dndService = next as never;
    opening.release();
    await expect(stopping).resolves.toMatchObject({ status: 'paused_fallback' });
    expect(old.completeEndPreparation).toHaveBeenCalledWith(key, expect.any(String));
    expect(next.completeEndPreparation).not.toHaveBeenCalled();
    expect(followup).not.toHaveBeenCalled();
    expect(manager.contextLocks.status(key).locked).toBe(false);
  });
});
