import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StreamingWriter } from './streaming-writer.ts';
import { createBot, createLogger, createSession, c2cTarget } from '../../tests/outbound-fixtures.ts';

function setup(session = createSession()) {
  const bot = createBot(() => session);
  const writer = new StreamingWriter({ bot, target: c2cTarget, logger: createLogger(), throttleMs: 200 });
  return { bot, session, writer };
}

describe('StreamingWriter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('首次 append 后节流触发 openStream + update', async () => {
    const { writer, session, bot } = setup();

    writer.append('hello');
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(session.update).toHaveBeenCalledWith('hello');
  });

  it('同 tick 内多次 append 只触发一次 update', async () => {
    const { writer, session } = setup();

    writer.append('Hello');
    writer.append(' ');
    writer.append('world');
    await vi.advanceTimersByTimeAsync(200);

    // throttle：同一 tick 内多次 append 共用一个 timer，只触发一次 update
    expect(session.update).toHaveBeenCalledTimes(1);
    expect(session.update).toHaveBeenCalledWith('Hello world');
  });

  it('throttle：跨节流间隔的 append 分多次 update', async () => {
    const { writer, session } = setup();

    writer.append('a');
    await vi.advanceTimersByTimeAsync(200); // 第一次 flush → update('a')

    writer.append('b');
    await vi.advanceTimersByTimeAsync(200); // 第二次 flush → update('ab')

    expect(session.update).toHaveBeenCalledTimes(2);
    expect(session.update).toHaveBeenNthCalledWith(1, 'a');
    expect(session.update).toHaveBeenNthCalledWith(2, 'ab');
  });

  it('finish 触发最终 update + complete', async () => {
    const { writer, session } = setup();

    writer.append('hello');
    await writer.finish();

    expect(session.update).toHaveBeenCalledWith('hello');
    expect(session.complete).toHaveBeenCalledTimes(1);
  });

  it('openStream 失败 → shouldFallback = true（从未发送分片）', async () => {
    const { writer, bot } = setup();
    vi.mocked(bot.openStream).mockImplementation(() => { throw new Error('open failed'); });

    writer.append('hello');
    await vi.advanceTimersByTimeAsync(200);

    expect(writer.shouldFallback).toBe(true);
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('首次 update 失败 → shouldFallback = true', async () => {
    const session = {
      update: vi.fn().mockRejectedValueOnce(new Error('update failed')),
      complete: vi.fn().mockResolvedValue(undefined),
    };
    const { writer } = setup(session);

    writer.append('hello');
    await vi.advanceTimersByTimeAsync(200);

    expect(writer.shouldFallback).toBe(true);
  });

  it('后续 update 失败 → shouldFallback = false（已发送过分片，不降级避免重复）', async () => {
    const session = {
      update: vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('later update failed')),
      complete: vi.fn().mockResolvedValue(undefined),
    };
    const { writer } = setup(session);

    writer.append('a');
    await vi.advanceTimersByTimeAsync(200);
    expect(writer.shouldFallback).toBe(false); // 已成功发送 1 片

    writer.append('b');
    await vi.advanceTimersByTimeAsync(200);
    // 第二次 update 失败，但 sentChunkCount 已 > 0，不降级
    expect(writer.shouldFallback).toBe(false);
  });

  it('finish 幂等：重复 finish 只 complete 一次', async () => {
    const { writer, session } = setup();

    writer.append('hello');
    await writer.finish();
    await writer.finish();

    expect(session.complete).toHaveBeenCalledTimes(1);
  });

  it('finish 后 append 被忽略', async () => {
    const { writer } = setup();

    writer.append('hello');
    await writer.finish();

    writer.append('world');
    expect(writer.text).toBe('hello'); // 终态后 append 不再累积
  });

  it('abort 关闭已打开的会话', async () => {
    const { writer, session, bot } = setup();

    writer.append('hello');
    await vi.advanceTimersByTimeAsync(200);
    expect(bot.openStream).toHaveBeenCalledTimes(1);

    writer.abort();
    await vi.runAllTimersAsync();

    expect(session.complete).toHaveBeenCalledTimes(1);
  });

  it('reset 清空累积文本，复用已打开会话，新内容全量重写', async () => {
    const { writer, session, bot } = setup();

    writer.append('attempt-a');
    await vi.advanceTimersByTimeAsync(200);
    expect(session.update).toHaveBeenCalledWith('attempt-a');

    writer.reset();
    writer.append('attempt-b');
    await vi.advanceTimersByTimeAsync(200);

    expect(writer.text).toBe('attempt-b');
    expect(bot.openStream).toHaveBeenCalledTimes(1); // 流式会话复用，不新开消息
    expect(session.update).toHaveBeenNthCalledWith(2, 'attempt-b'); // 全量替换
    expect(writer.shouldFallback).toBe(false); // sentChunkCount 保留，不降级
  });

  it('finish 后 reset 不复活 writer', async () => {
    const { writer } = setup();

    writer.append('hello');
    await writer.finish();
    writer.reset();

    expect(writer.text).toBe('hello'); // 终态后 reset 无效
  });
});
