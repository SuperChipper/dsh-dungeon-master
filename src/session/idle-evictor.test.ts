import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdleEvictor } from './idle-evictor.ts';
import type { SessionRecord } from './types.ts';

function fakeRecord(lastActivity: number): SessionRecord {
  return {
    sessionKey: 'qqbot:app1:c2c:u1',
    sessionId: 'sess-1',
    scope: 'c2c',
    peerId: 'u1',
    replyTarget: { scope: 'c2c', targetId: 'u1' },
    agent: {} as SessionRecord['agent'],
    handle: {} as SessionRecord['handle'],
    lastActivity,
    createdAt: lastActivity,
  };
}

describe('IdleEvictor', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('timeoutMs 为 0 时不注册定时器且 check() 不回收任何会话', () => {
    vi.useFakeTimers();
    const sessions = new Map<string, SessionRecord>([
      ['k1', fakeRecord(0)],
      ['k2', fakeRecord(Date.now() - 10_000_000)],
    ]);
    const onEvict = vi.fn();
    const evictor = new IdleEvictor(sessions, 0, onEvict);

    evictor.check();
    vi.advanceTimersByTime(5 * 60_000);
    expect(onEvict).not.toHaveBeenCalled();

    evictor.dispose();
  });

  it('timeoutMs 为负数时同样关闭回收', () => {
    vi.useFakeTimers();
    const sessions = new Map<string, SessionRecord>([['k1', fakeRecord(0)]]);
    const onEvict = vi.fn();
    const evictor = new IdleEvictor(sessions, -5000, onEvict);

    evictor.check();
    vi.advanceTimersByTime(5 * 60_000);
    expect(onEvict).not.toHaveBeenCalled();

    evictor.dispose();
  });

  it('timeoutMs > 0 时仅回收超时会话，并在 dispose 后停止定时检查', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const expired = fakeRecord(800_000);
    const active = fakeRecord(980_000);
    const sessions = new Map<string, SessionRecord>([
      ['expired', expired],
      ['active', active],
    ]);
    const onEvict = vi.fn();
    const evictor = new IdleEvictor(sessions, 100_000, onEvict);

    vi.advanceTimersByTime(60_000);
    expect(onEvict).toHaveBeenCalledTimes(1);
    expect(onEvict).toHaveBeenCalledWith('expired', expired);

    onEvict.mockClear();
    evictor.dispose();
    vi.advanceTimersByTime(5 * 60_000);
    expect(onEvict).not.toHaveBeenCalled();
  });
});
