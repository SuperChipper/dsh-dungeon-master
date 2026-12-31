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
      getPreset: vi.fn(), getResumeRoute: vi.fn(),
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
