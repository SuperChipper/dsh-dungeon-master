import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createOutboundHandler } from './outbound.ts';
import type { QQBotSender, StreamSessionLike } from './outbound-buffer.ts';
import type { SessionManager, SessionRecord } from '../session/index.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import { PeerSendQueue } from './peer-send-queue.ts';
import { AUTO_STEER_CANCEL_REASON, TurnSteerTracker } from './turn-steer.ts';
import { getEngagementTracker } from '../features/reply-desire.ts';
import type { SilentCaptureChannel, SilentCaptureResult } from './index.ts';
import { ARCHIVED_SESSION_NOTICE } from '../shared/session-notice.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function createSession(): StreamSessionLike {
  return { update: vi.fn().mockResolvedValue(undefined), complete: vi.fn().mockResolvedValue(undefined) };
}

function createBot(session: StreamSessionLike): QQBotSender {
  return {
    sendMarkdown: vi.fn().mockResolvedValue(undefined),
    openStream: vi.fn(() => session),
  };
}

const c2cTarget: ReplyTarget = { scope: 'c2c', targetId: 'user1', msgId: 'msg1' };
const groupTarget: ReplyTarget = { scope: 'group', targetId: 'group1', msgId: 'msg1' };

function createRecord(target: ReplyTarget, sessionId = 'sess-qq'): SessionRecord {
  return {
    sessionKey: 'k',
    sessionId,
    replyTarget: target,
    agent: {},
    handle: {},
    createdAt: 0,
    lastActiveAt: 0,
  } as unknown as SessionRecord;
}

function createConfig(overrides?: Partial<ImQQBotConfig>): ImQQBotConfig {
  return {
    streaming: true,
    textChunkLimit: 4500,
    showToolResults: false,
    ...overrides,
  } as unknown as ImQQBotConfig;
}

/** 组装 handler：manager 按 sessionId 返回 record（默认 c2c 私聊） */
function setup(opts?: { record?: SessionRecord | undefined; config?: ImQQBotConfig }) {
  const session = createSession();
  const bot = createBot(session);
  const record = 'record' in (opts ?? {}) ? opts!.record : createRecord(c2cTarget);
  const manager = {
    findBySessionId: vi.fn((id: string) => (id === 'sess-qq' ? record : undefined)),
    addUnsent: vi.fn(),
    addSkippedCalls: vi.fn(),
    settleNoteInjection: vi.fn(),
  } as unknown as SessionManager;
  const logger = createLogger();
  const outbound = createOutboundHandler(manager, bot, opts?.config ?? createConfig(), logger);
  return { outbound, bot, session, manager, logger };
}

describe('Outbound media review integration', () => {
  const sess = { header: { id: 'sess-qq' } };
  const message = (text: string) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } });
  const end = { type: 'turn/end', data: { reason: { kind: 'success' } } };

  it('holds streaming and durable media replies until approved turn end', async () => {
    const { outbound, bot } = setup();
    outbound.armMediaReview('sess-qq', { evidence: { complete: false }, fallbackText: 'Review incomplete.' });
    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'truncated transient'));
    outbound.routeSessionEvent(sess, message('Complete durable reply'));
    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
    expect(outbound.getMediaReviewState('sess-qq')?.drafts).toEqual(['Complete durable reply']);
    await outbound.reviewMediaReply('sess-qq', async () => ({ action: 'approve' }));
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
    outbound.routeSessionEvent(sess, end);
    await Promise.resolve();
    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, 'Complete durable reply');
    outbound.clearMediaReview('sess-qq');
    expect(outbound.getMediaReviewState('sess-qq')).toBeUndefined();
  });

  it('sends an explicit fallback without leaking unreviewed claims, retaining originals', async () => {
    const { outbound, bot, manager } = setup();
    outbound.armMediaReview('sess-qq', { evidence: 'failed', fallbackText: 'Review incomplete.' });
    outbound.routeSessionEvent(sess, message('I watched the whole video.'));
    expect(() => outbound.clearMediaReview('sess-qq')).toThrow('still active');
    outbound.routeSessionEvent(sess, end);
    await Promise.resolve();
    expect(bot.sendMarkdown).toHaveBeenCalledExactlyOnceWith(c2cTarget, 'Review incomplete.');
    expect(outbound.getMediaReviewState('sess-qq')).toMatchObject({ status: 'held', drafts: ['I watched the whole video.'] });
    expect(manager.settleNoteInjection).toHaveBeenCalledWith(expect.anything(), true, { reply: 'Review incomplete.' });
  });

  it('keeps fallback delivery failures in the existing unsent lifecycle', async () => {
    const { outbound, bot, manager } = setup();
    vi.mocked(bot.sendMarkdown).mockRejectedValue(new Error('offline'));
    outbound.armMediaReview('sess-qq', { evidence: 'failed', fallbackText: 'Review incomplete.' });
    outbound.routeSessionEvent(sess, message('unsupported'));
    outbound.routeSessionEvent(sess, end);
    await Promise.resolve();
    await Promise.resolve();
    expect(manager.addUnsent).toHaveBeenCalledWith('k', 'Review incomplete.');
  });

  it('does not settle current note recall when a retired session turn ends', async () => {
    const record = createRecord(c2cTarget, 'replacement-session');
    const { outbound, manager, bot } = setup({ record });
    outbound.armMediaReview('sess-qq', { evidence: 'partial', fallbackText: 'Review incomplete.' });
    outbound.routeSessionEvent(sess, message('Retired session draft'));
    outbound.routeSessionEvent(sess, end);
    await Promise.resolve();
    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, 'Review incomplete.');
    expect(manager.settleNoteInjection).not.toHaveBeenCalled();
    expect(outbound.getMediaReviewState('sess-qq')).toMatchObject({ status: 'held', drafts: ['Retired session draft'] });
  });

  it('rejects retroactive arming after an ordinary stream frame', () => {
    const { outbound } = setup();
    outbound.routeStreamFrame('sess-qq', delta('a1', 'already started'));
    expect(() => outbound.armMediaReview('sess-qq', { evidence: {}, fallbackText: 'fallback' })).toThrow('before assistant output');
  });
});

const delta = (attemptId: string, text: string) => ({ kind: 'text-delta' as const, attemptId, text });
const start = (attemptId: string) => ({ kind: 'attempt-start' as const, attemptId });

describe('OutboundRouter.routeStreamFrame', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('流式帧路由到会话 buffer：openStream + update', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'hello'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(session.update).toHaveBeenCalledWith('hello');
  });

  it('attempt 切换 reset：同一条流式消息被新内容全量重写', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'partial'));
    await vi.advanceTimersByTimeAsync(200);
    expect(session.update).toHaveBeenCalledWith('partial');

    outbound.routeStreamFrame('sess-qq', start('a2'));
    outbound.routeStreamFrame('sess-qq', delta('a2', 'full'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1); // 流式会话复用
    expect(session.update).toHaveBeenNthCalledWith(2, 'full'); // 全量替换
  });

  it('agent replacement（attemptId 重叠）：start 帧无条件重置', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('sess-qq:1'));
    outbound.routeStreamFrame('sess-qq', delta('sess-qq:1', 'stale'));
    await vi.advanceTimersByTimeAsync(200);
    expect(session.update).toHaveBeenCalledWith('stale');

    // agent replacement 后 attempt 计数重启，attemptId 与旧 agent 相同
    outbound.routeStreamFrame('sess-qq', start('sess-qq:1'));
    outbound.routeStreamFrame('sess-qq', delta('sess-qq:1', 'fresh'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(session.update).toHaveBeenNthCalledWith(2, 'fresh'); // 全量替换，无残留
  });

  it('迟到帧（旧 attemptId）被丢弃', async () => {
    const { outbound, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'x'));
    outbound.routeStreamFrame('sess-qq', start('a2'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'late')); // a1 的迟到帧
    await vi.advanceTimersByTimeAsync(200);

    expect(session.update).not.toHaveBeenCalledWith(expect.stringContaining('late'));
  });

  it('非 QQ 会话（无 record）忽略流式帧', async () => {
    const { outbound, bot } = setup({ record: undefined });

    outbound.routeStreamFrame('sess-web', start('a1'));
    outbound.routeStreamFrame('sess-web', delta('a1', 'hello'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('群聊不流式：帧累积后由 assistant/message 静态发送', async () => {
    const { outbound, bot } = setup({ record: createRecord(groupTarget) });

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'group reply'));
    await vi.advanceTimersByTimeAsync(200);

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'group reply' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, 'group reply');
  });

  it.each(['直发', 'buffer'])('%s：先成功、再超长缩片、随后超时只挂未确认后缀', async (mode) => {
    const { outbound, bot, manager } = setup({ record: createRecord(groupTarget) });
    const send = vi.mocked(bot.sendMarkdown);
    send.mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('API Error: 消息发送失败, 长度超长'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Request timeout'));
    const first = '甲'.repeat(600);
    const second = '乙'.repeat(300);
    const failed = '丙'.repeat(300);
    const text = '💭[::dnd_move::]{"room":"r1"}[::/dnd_move::]' + first + second + failed + '尚未尝试';
    if (mode === 'buffer') outbound.routeStreamFrame('sess-qq', delta('a1', text));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(send.mock.calls.map(([, part]) => part)).toEqual([first, second + failed, second, failed]);
    expect(manager.addUnsent).toHaveBeenCalledExactlyOnceWith('k', failed + '尚未尝试');
  });

  it('其他字段超长不当作正文拒绝，不重发', async () => {
    const { outbound, bot, manager } = setup({ record: createRecord(groupTarget) });
    vi.mocked(bot.sendMarkdown).mockRejectedValue(new Error('API Error: 按钮长度超长'));
    const text = '这段内容本身没有超过长度限制';
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(bot.sendMarkdown).toHaveBeenCalledExactlyOnceWith(groupTarget, text);
    expect(manager.addUnsent).toHaveBeenCalledExactlyOnceWith('k', text);
  });

  it('群聊 buffer 静态发送失败：原文挂起到下一次用户消息', async () => {
    const { outbound, bot, manager } = setup({ record: createRecord(groupTarget) });
    vi.mocked(bot.sendMarkdown).mockRejectedValue(new Error('msg_id expired'));

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'late reply'));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'late reply' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(manager.addUnsent).toHaveBeenCalledWith('k', 'late reply');
  });

  it('发送失败挂起的是清洗后的文字，不把 💭 思考和伪工具块回灌给模型', async () => {
    const { outbound, bot, manager } = setup({ record: createRecord(groupTarget) });
    vi.mocked(bot.sendMarkdown).mockRejectedValue(new Error('msg_id expired'));

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '💭[::dnd_move::]{"room":"r1"}[::/dnd_move::]走到浴场了' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(manager.addUnsent).toHaveBeenCalledWith('k', '走到浴场了');
  });

  it('正文里写成文字的工具调用：记下工具名，留给下一条用户消息提醒模型', async () => {
    const { outbound, bot, manager } = setup({ record: createRecord(groupTarget) });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{
        type: 'text',
        text: '💭[::call:default_api:dnd_move::]{"room":"r1"}[::/call:default_api:dnd_move::]已经挪过去了',
      }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(manager.addSkippedCalls).toHaveBeenCalledWith('k', ['dnd_move']);
    expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, '已经挪过去了');
  });

  it('真正的工具调用和代码示例里的标记不算', async () => {
    const { outbound, manager } = setup({ record: createRecord(groupTarget) });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '格式长这样：`[::dnd_move::]{"room":"r1"}[::/dnd_move::]`' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(manager.addSkippedCalls).not.toHaveBeenCalled();
  });

  it('轮次结束时结算笔记注入：正常结束算数，异常结束不算', () => {
    const { outbound, manager } = setup();
    const sess = { header: { id: 'sess-qq' } };
    outbound.routeSessionEvent(sess, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    expect(manager.settleNoteInjection).toHaveBeenLastCalledWith(expect.objectContaining({ sessionKey: expect.any(String) }), true);
    outbound.routeSessionEvent(sess, { type: 'turn/end', data: { reason: { kind: 'error', code: 'UPSTREAM', message: 'boom' } } });
    expect(manager.settleNoteInjection).toHaveBeenLastCalledWith(expect.anything(), false);
  });

  it('语音后的模型文字完整另发一条，间隔内不抢发；下一轮恢复流式', async () => {
    const record = createRecord(c2cTarget), session = createSession(), bot = createBot(session);
    const queue = new PeerSendQueue();
    const manager = { findBySessionId: () => record, addUnsent: vi.fn(), settleNoteInjection: vi.fn() } as unknown as SessionManager;
    const sender: QQBotSender = {
      sendMarkdown: (target, text) => queue.run(target, () => bot.sendMarkdown(target, text)),
      openStream: (target) => queue.stream(target, () => bot.openStream(target)),
    };
    const outbound = createOutboundHandler(manager, sender, createConfig(), createLogger());
    const sess = { header: { id: 'sess-qq' } };
    await queue.run(c2cTarget, async () => {}, true);
    record.voiceReplySentAt = Date.now();
    outbound.routeStreamFrame('sess-qq', start('after-voice'));
    outbound.routeStreamFrame('sess-qq', delta('after-voice', '语音读完了。还有一点补充给你。'));
    outbound.routeSessionEvent(sess, { type: 'assistant/message', data: {
      message: { content: [{ type: 'text', text: '语音读完了。还有一点补充给你。' }] },
    } });
    outbound.routeSessionEvent(sess, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    await vi.advanceTimersByTimeAsync(1199);
    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(bot.sendMarkdown).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '语音读完了。还有一点补充给你。');
    expect(record.voiceReplySentAt).toBeUndefined();
    outbound.routeStreamFrame('sess-qq', start('next-turn'));
    outbound.routeStreamFrame('sess-qq', delta('next-turn', '下一条回复'));
    await vi.advanceTimersByTimeAsync(200);
    expect(session.update).toHaveBeenCalledWith('下一条回复');
    queue.dispose();
  });

  it('assistant/message 到达时收尾流式：complete 且不重复静态发送', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'hello'));
    await vi.advanceTimersByTimeAsync(200);

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'hello' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(session.complete).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  describe('caption 复读去重', () => {
    const sess = { header: { id: 'sess-qq' } };
    const caption = '才不是大肥鱼！这张给你';
    const sendWithCaption = (outbound: ReturnType<typeof setup>['outbound'], callId = 'c1') => {
      outbound.routeSessionEvent(sess, {
        type: 'tool/call',
        data: { callId, name: 'qqbot_send_file', arguments: JSON.stringify({ file_path: 'C:/a.png', caption }) },
      });
      outbound.recordSentCaption(sess.header.id, caption);
      outbound.routeSessionEvent(sess, { type: 'tool/result', data: { message: { source: { callId } } } });
    };

    it('PTC 内嵌发送无需顶层工具事件即可过滤配文', async () => {
      const { outbound, bot } = setup({ record: createRecord(groupTarget) });
      outbound.recordSentCaption(sess.header.id, caption);
      outbound.routeSessionEvent(sess, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: caption }] } } });
      await vi.advanceTimersByTimeAsync(0);
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
    });

    it('跳过重复文件的成功结果不能吞掉未送达的新配文', async () => {
      const { outbound, bot } = setup({ record: createRecord(groupTarget) });
      outbound.routeSessionEvent(sess, {
        type: 'tool/call', data: { callId: 'dup', name: 'qqbot_send_file', arguments: JSON.stringify({ file_path: 'a.png', caption }) },
      });
      outbound.routeSessionEvent(sess, { type: 'tool/result', data: { message: { source: { callId: 'dup' } } } });
      outbound.routeSessionEvent(sess, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: caption }] } } });
      await vi.advanceTimersByTimeAsync(0);
      expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, caption);
    });

    it('群聊：发图后复读 caption 的 assistant/message 不再发送', async () => {
      const { outbound, bot } = setup({ record: createRecord(groupTarget) });

      sendWithCaption(outbound);
      outbound.routeStreamFrame('sess-qq', start('a1'));
      outbound.routeStreamFrame('sess-qq', delta('a1', caption));
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: caption }] } },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(bot.sendMarkdown).not.toHaveBeenCalled();
    });

    it('私聊流式：复读不开流式气泡', async () => {
      const { outbound, bot } = setup();

      sendWithCaption(outbound);
      outbound.routeStreamFrame('sess-qq', start('a1'));
      outbound.routeStreamFrame('sess-qq', delta('a1', '才不是大肥鱼'));
      await vi.advanceTimersByTimeAsync(200);
      outbound.routeStreamFrame('sess-qq', delta('a1', '！这张给你'));
      outbound.routeSessionEvent(sess, { type: 'turn/end', data: { reason: {} } });
      await vi.advanceTimersByTimeAsync(200);

      expect(bot.openStream).not.toHaveBeenCalled();
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
    });

    it('caption 之外的新内容照常发送', async () => {
      const { outbound, bot } = setup({ record: createRecord(groupTarget) });

      sendWithCaption(outbound);
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: `${caption}\n\n顺便说下明天放假` }] } },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, '顺便说下明天放假');
    });

    it('配文发出后模型交白卷（EMPTY_RESPONSE）不报错且正常结算笔记；没发过配文的照常报且不算成功', async () => {
      const { outbound, bot, manager } = setup({ record: createRecord(groupTarget) });
      const emptyEnd = { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'EMPTY_RESPONSE', message: 'empty' } } } };
      const errors = () => vi.mocked(bot.sendMarkdown).mock.calls.filter(([, text]) => String(text).includes('本轮异常结束')).length;

      sendWithCaption(outbound);
      outbound.routeSessionEvent(sess, emptyEnd);
      await vi.advanceTimersByTimeAsync(0);
      expect(errors()).toBe(0);
      expect(manager.settleNoteInjection).toHaveBeenLastCalledWith(
        expect.anything(),
        true,
        { reply: `[配文] ${caption}`, toolsUsed: ['qqbot_send_file'] },
      );

      // 上一轮的配文不算数
      outbound.routeSessionEvent(sess, emptyEnd);
      await vi.advanceTimersByTimeAsync(0);
      expect(errors()).toBe(1);
      expect(manager.settleNoteInjection).toHaveBeenLastCalledWith(expect.anything(), false);
    });

    it('完成回复时把清洗后的实际回复与调用工具一并传给 settleNoteInjection', () => {
      const { outbound, manager } = setup({ record: createRecord(groupTarget) });
      outbound.routeSessionEvent(sess, {
        type: 'tool/call',
        data: { callId: 'n1', name: 'qqbot_notes_search', arguments: '{"query":"深渊巨口"}' },
      });
      outbound.routeSessionEvent(sess, { type: 'tool/result', data: { message: { source: { callId: 'n1' } } } });
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '💭[::dnd_move::]{}[::/dnd_move::]深渊巨口海报在第三版存档里' }] } },
      });
      outbound.routeSessionEvent(sess, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
      expect(manager.settleNoteInjection).toHaveBeenLastCalledWith(
        expect.anything(),
        true,
        { reply: '深渊巨口海报在第三版存档里', toolsUsed: ['qqbot_notes_search'] },
      );
    });

    it('发完图只回一个句号收尾：不发出去', async () => {
      const { outbound, bot } = setup({ record: createRecord(groupTarget) });
      sendWithCaption(outbound);
      outbound.routeSessionEvent(sess, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '。' }] } } });
      outbound.routeSessionEvent(sess, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.mocked(bot.sendMarkdown)).not.toHaveBeenCalled();
    });

    it('发送失败的 caption 不参与去重；turn/end 后清空', async () => {
      const { outbound, bot } = setup({ record: createRecord(groupTarget) });
      const message = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: caption }] } } };

      outbound.routeSessionEvent(sess, {
        type: 'tool/call',
        data: { callId: 'bad', name: 'qqbot_send_file', arguments: JSON.stringify({ file_path: 'C:/a.png', caption }) },
      });
      outbound.routeSessionEvent(sess, {
        type: 'tool/result',
        data: { message: { source: { callId: 'bad' } }, error: { name: 'Error', code: 'TOOL_FAILED' } },
      });
      outbound.routeSessionEvent(sess, message);
      await vi.advanceTimersByTimeAsync(0);
      const captionSends = () => vi.mocked(bot.sendMarkdown).mock.calls.filter(([, text]) => text === caption).length;
      expect(captionSends()).toBe(1);

      sendWithCaption(outbound);
      outbound.routeSessionEvent(sess, { type: 'turn/end', data: { reason: {} } });
      outbound.routeSessionEvent(sess, message);
      await vi.advanceTimersByTimeAsync(0);
      expect(captionSends()).toBe(2);
    });
  });

  describe('只有标点的占位回复', () => {
    const sess = { header: { id: 'sess-qq' } };
    const stickerSent = (outbound: ReturnType<typeof setup>['outbound']) => {
      outbound.routeSessionEvent(sess, {
        type: 'tool/call',
        data: { callId: 's1', name: 'qqbot_send_file', arguments: JSON.stringify({ file_path: 'C:/a.png' }) },
      });
      outbound.routeSessionEvent(sess, { type: 'tool/result', data: { message: { source: { callId: 's1' } } } });
    };

    it.each(['.', '。', '…', ' . ', '！'])('群聊：发完表情补的 %s 不发出去', async (tail) => {
      const { outbound, bot } = setup({ record: createRecord(groupTarget) });

      stickerSent(outbound);
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: tail }] } },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(bot.sendMarkdown).not.toHaveBeenCalled();
    });

    it('带文字的回复照常发送', async () => {
      const { outbound, bot } = setup({ record: createRecord(groupTarget) });

      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '好耶 🐟' }] } },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, '好耶 🐟');
    });
  });

  it('assistant/message 的 usage 记为会话上下文大小（输入 + 缓存命中 + 输出）', async () => {
    const record = createRecord(groupTarget);
    const { outbound } = setup({ record });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: {
        message: { content: [{ type: 'text', text: 'hi' }] },
        usage: { inputTokens: 419, outputTokens: 206, cacheReadTokens: 64896 },
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(record.contextTokens).toBe(419 + 206 + 64896);
  });

  it('每条带 usage 的 assistant/message 记一行用量日志，没有 usage 不记', async () => {
    const { outbound, logger } = setup({ record: createRecord(groupTarget) });
    const sess = { header: { id: 'sess-qq' } };
    outbound.routeSessionEvent(sess, {
      type: 'assistant/message',
      data: {
        message: { content: [{ type: 'tool-call', id: 'c1', name: 'dnd_check', arguments: '{}' }] },
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 300 },
      },
    });
    outbound.routeSessionEvent(sess, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'hi' }] } } });
    await vi.advanceTimersByTimeAsync(0);
    const lines = vi.mocked(logger.info).mock.calls.map(([m]) => m).filter((m) => m.includes('usage'));
    expect(lines).toEqual(['im-qqbot: usage key=k input=100 cache=300 hit=75% output=20 reasoning=0 tools=dnd_check']);
  });

  describe('工具报错展示', () => {
    const sess = { header: { id: 'sess-qq' } };
    const failWebFetch = (outbound: ReturnType<typeof setup>['outbound']) => {
      outbound.routeSessionEvent(sess, {
        type: 'tool/call',
        data: { callId: 'w1', name: 'web_fetch', arguments: JSON.stringify({ url: 'http://app.myzaker.com/x' }) },
      });
      outbound.routeSessionEvent(sess, {
        type: 'tool/result',
        data: { message: { source: { callId: 'w1' } }, error: { name: 'WebError', code: 'WEB_REDIRECT_BLOCKED' } },
      });
    };

    it('即使显示工具详情，也不把跨人格咨询的原始回信或错误直接贴到 QQ', async () => {
      const { outbound, bot } = setup({ config: createConfig({ showToolResults: true }) });
      for (const isError of [false, true]) {
        const callId = `consult-${isError}`;
        outbound.routeSessionEvent(sess, { type: 'tool/call', data: { name: 'qqbot_persona_ask', callId, arguments: '{}' } });
        outbound.routeSessionEvent(sess, { type: 'tool/result', data: { message: { source: { callId }, isError,
          content: [{ type: 'text', text: '仅发件人可见' }] } } });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
    });

    it('PTC 咨询原文不会随 run_code 回显，其他工具仍照常展示', async () => {
      const { outbound, manager, bot } = setup({ config: createConfig({ showToolResults: true }) });
      Object.assign(manager, { personaConsult: { consumePrivateResult: (_agent: unknown, id: string) => id === 'consult' } });
      for (const callId of ['consult', 'regular']) {
        outbound.routeSessionEvent(sess, { type: 'tool/call', data: { name: 'run_code', callId, arguments: '{}' } });
        outbound.routeSessionEvent(sess, { type: 'tool/result', data: { message: { source: { callId },
          content: [{ type: 'text', text: callId === 'consult' ? '仅发件人可见' : '普通结果' }] } } });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(bot.sendMarkdown).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(vi.mocked(bot.sendMarkdown).mock.calls)).not.toContain('仅发件人可见');
    });

    it('群聊默认不发工具报错', async () => {
      const { outbound, bot } = setup({ record: createRecord(groupTarget) });
      failWebFetch(outbound);
      await vi.advanceTimersByTimeAsync(0);
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
    });

    it('私聊照常发工具报错', async () => {
      const { outbound, bot } = setup();
      failWebFetch(outbound);
      await vi.advanceTimersByTimeAsync(0);
      expect(bot.sendMarkdown).toHaveBeenCalledTimes(1);
    });

    it('开了 showToolResults 时群聊也发', async () => {
      const { outbound, bot } = setup({ record: createRecord(groupTarget), config: createConfig({ showToolResults: true }) });
      failWebFetch(outbound);
      await vi.advanceTimersByTimeAsync(0);
      expect(bot.sendMarkdown).toHaveBeenCalledTimes(1);
    });
  });

  it('旧通道回归：durable assistant/chunk 事件仍进 buffer', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/chunk',
      data: { chunk: { type: 'text-delta', text: 'legacy' } },
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(session.update).toHaveBeenCalledWith('legacy');
  });

  describe('短时自动 steer 出站抑制与流式续写', () => {
    const sess = { header: { id: 'sess-qq' } };
    const steerAbortEnd = {
      type: 'turn/end',
      data: { reason: { kind: 'aborted', reason: { kind: 'hook', reason: AUTO_STEER_CANCEL_REASON } } },
    };

    it('群聊被打断时：丢弃半截草稿、不提前结算笔记，续轮完成后只发最终回复并结算一次', async () => {
      const turnSteer = new TurnSteerTracker();
      const { outbound, bot, manager } = setup({ record: createRecord(groupTarget) });
      (manager as unknown as { turnSteer: TurnSteerTracker }).turnSteer = turnSteer;

      // 第一轮开始思考并输出了半截正文，随后触发短时自动 steer 打断
      outbound.routeStreamFrame('sess-qq', start('a1'));
      outbound.routeStreamFrame('sess-qq', delta('a1', '好的，你直接砍向蛇头1……'));
      const ownerAgent = {
        status: 'running' as const,
        session: { id: 'sess-qq' },
        followup: vi.fn(),
        cancel: vi.fn(),
        whenIdle: async () => {},
      };
      await turnSteer.steerIntoTurn(ownerAgent, ownerAgent, () => true, '先开咒剑诅咒', new AbortController().signal, () => {});

      // 宿主结算第一轮的半截消息与 aborted turn/end → 不应发送到群，也不应提前结算笔记
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { interrupted: true, message: { content: [{ type: 'text', text: '好的，你直接砍向蛇头1……' }] } },
      });
      outbound.routeSessionEvent(sess, steerAbortEnd);
      await vi.advanceTimersByTimeAsync(0);
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
      expect(manager.settleNoteInjection).not.toHaveBeenCalled();

      // 续轮正常完成 → 只发出合并后的最终回复并结算一次笔记
      outbound.routeStreamFrame('sess-qq', start('a2'));
      outbound.routeStreamFrame('sess-qq', delta('a2', '你先降下咒剑诅咒，随后挥剑斩向蛇头1！'));
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '你先降下咒剑诅咒，随后挥剑斩向蛇头1！' }] } },
      });
      outbound.routeSessionEvent(sess, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
      await vi.advanceTimersByTimeAsync(0);

      expect(bot.sendMarkdown).toHaveBeenCalledTimes(1);
      expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, '你先降下咒剑诅咒，随后挥剑斩向蛇头1！');
      expect(manager.settleNoteInjection).toHaveBeenCalledTimes(1);
      expect(manager.settleNoteInjection).toHaveBeenCalledWith(
        expect.anything(),
        true,
        { reply: '你先降下咒剑诅咒，随后挥剑斩向蛇头1！' },
      );
    });

    it('私聊已发出流式分片后被打断：保留流式气泡，续轮新内容原地重写同一条消息', async () => {
      const turnSteer = new TurnSteerTracker();
      const { outbound, bot, session, manager } = setup();
      (manager as unknown as { turnSteer: TurnSteerTracker }).turnSteer = turnSteer;

      outbound.routeStreamFrame('sess-qq', start('a1'));
      outbound.routeStreamFrame('sess-qq', delta('a1', '半截旧回答'));
      await vi.advanceTimersByTimeAsync(200);
      expect(bot.openStream).toHaveBeenCalledTimes(1);
      expect(session.update).toHaveBeenCalledWith('半截旧回答');

      const ownerAgent = {
        status: 'running' as const,
        session: { id: 'sess-qq' },
        followup: vi.fn(),
        cancel: vi.fn(),
        whenIdle: async () => {},
      };
      await turnSteer.steerIntoTurn(ownerAgent, ownerAgent, () => true, '补充条件', new AbortController().signal, () => {});

      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { interrupted: true, message: { content: [{ type: 'text', text: '半截旧回答' }] } },
      });
      outbound.routeSessionEvent(sess, steerAbortEnd);
      expect(session.complete).not.toHaveBeenCalled();

      // 续轮输出新内容，复用同一流式会话重写并在结束时 complete 一次
      outbound.routeStreamFrame('sess-qq', start('a2'));
      outbound.routeStreamFrame('sess-qq', delta('a2', '结合补充后的完整回答'));
      await vi.advanceTimersByTimeAsync(200);
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '结合补充后的完整回答' }] } },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(bot.openStream).toHaveBeenCalledTimes(1);
      expect(session.update).toHaveBeenLastCalledWith('结合补充后的完整回答');
      expect(session.complete).toHaveBeenCalledTimes(1);
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
    });
  });

  describe('主 DM 静默捕获通道 (SilentCaptureChannel)', () => {
    const sess = { header: { id: 'sess-qq' } };
    const endSuccess = { type: 'turn/end', data: { reason: { kind: 'completed' } } };

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it('流式帧与旧 assistant/chunk 零外发，不触发 turnSteer.onStreamStart 且不建 buffer', async () => {
      const turnSteer = new TurnSteerTracker();
      const onStreamStartSpy = vi.spyOn(turnSteer, 'onStreamStart');
      const onSessionEventSpy = vi.spyOn(turnSteer, 'onSessionEvent');
      const observe = vi.fn(() => false);
      const env = setup();
      const channel: SilentCaptureChannel = env.outbound;
      Object.assign(env.manager, { turnSteer, combatAgents: { observe } });

      expect(channel.isSilentCapturing('sess-qq')).toBe(false);
      const pending: Promise<SilentCaptureResult> = channel.armSilentCapture('sess-qq');
      expect(channel.isSilentCapturing('sess-qq')).toBe(true);

      env.outbound.routeStreamFrame('sess-qq', start('a1'));
      env.outbound.routeStreamFrame('sess-qq', delta('a1', '流式草稿绝不能发出去'));
      env.outbound.routeSessionEvent(sess, {
        type: 'assistant/chunk',
        data: { chunk: { type: 'text-delta', text: '旧通道增量也绝不外发' } },
      });
      await vi.advanceTimersByTimeAsync(300);

      expect(onStreamStartSpy).not.toHaveBeenCalled();
      expect(env.bot.openStream).not.toHaveBeenCalled();
      expect(env.session.update).not.toHaveBeenCalled();
      expect(env.bot.sendMarkdown).not.toHaveBeenCalled();

      env.outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '私下裁定：允许法师利用柱子掩护。' }] } },
      });
      expect(onSessionEventSpy).not.toHaveBeenCalled();
      expect(observe).toHaveBeenCalledTimes(2);

      env.outbound.routeSessionEvent(sess, endSuccess);
      expect(observe).toHaveBeenCalledTimes(3);
      const result = await pending;
      expect(result).toEqual({ ok: true, text: '私下裁定：允许法师利用柱子掩护。' });
      expect(channel.isSilentCapturing('sess-qq')).toBe(false);
    });

    it('durable 文本静默捕获：更新 contextTokens/usage 日志，过滤 💭 调工具思考并清洗伪工具块，不调 addSkippedCalls', async () => {
      const record = createRecord(groupTarget);
      const { outbound, bot, manager, logger } = setup({ record });
      const turnSteer = new TurnSteerTracker();
      vi.spyOn(turnSteer, 'isSteerAborted').mockReturnValue(true);
      Object.assign(manager, { turnSteer });

      const pending = outbound.armSilentCapture('sess-qq');

      // 1) interrupted && steerAborted 消息被忽略
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: {
          interrupted: true,
          message: { content: [{ type: 'text', text: '被打断的半截草稿' }] },
        },
      });

      // 2) 调工具同一跳以 💭 开头的思考被整段丢弃
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: {
          message: {
            content: [
              { type: 'text', text: '  💭先查一下战前约定再回答' },
              { type: 'tool-call', id: 'tc1', name: 'dnd_chronicle', arguments: '{"action":"list"}' },
            ],
          },
          usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 200 },
        },
      });

      // 3) 无 tool-call 的泄露 💭 CoT 与伪工具块被 sanitizePseudoToolText 清洗，且不写 addSkippedCalls
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: {
          message: {
            content: [{
              type: 'text',
              text: '💭Let us check the rule. 裁定如下：该通道未坍塌。[::dnd_move::]{"room":"r1"}[::/dnd_move::]',
            }],
          },
          usage: { inputTokens: 150, outputTokens: 40, cacheReadTokens: 250 },
        },
      });

      outbound.routeSessionEvent(sess, endSuccess);
      const result = await pending;

      expect(result).toEqual({ ok: true, text: '裁定如下：该通道未坍塌。' });
      expect(record.contextTokens).toBe(150 + 40 + 250);
      const usageLogs = vi.mocked(logger.info).mock.calls.map(([m]) => m).filter((m) => m.includes('usage'));
      expect(usageLogs).toHaveLength(2);
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
      expect(manager.addSkippedCalls).not.toHaveBeenCalled();
    });

    it('tool/call 与 tool/result（含报错与 caption）零外发且不污染 captions / turnTools', async () => {
      const record = createRecord(c2cTarget);
      const { outbound, bot, manager } = setup({
        record,
        config: createConfig({ showToolResults: true }),
      });

      const pending = outbound.armSilentCapture('sess-qq');
      const leakedCaption = '这是咨询期间不该进 captions 的文本';
      outbound.recordSentCaption(sess.header.id, leakedCaption);
      outbound.routeSessionEvent(sess, {
        type: 'tool/call',
        data: { callId: 'c-file', name: 'qqbot_send_file', arguments: JSON.stringify({ file_path: 'C:/x.png', caption: leakedCaption }) },
      });
      outbound.routeSessionEvent(sess, {
        type: 'tool/result',
        data: { message: { source: { callId: 'c-file' } } },
      });
      outbound.routeSessionEvent(sess, {
        type: 'tool/call',
        data: { callId: 'c-err', name: 'web_fetch', arguments: '{"url":"http://example.com"}' },
      });
      outbound.routeSessionEvent(sess, {
        type: 'tool/result',
        data: { message: { source: { callId: 'c-err' } }, error: { name: 'WebError', code: 'FETCH_FAILED' } },
      });
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '仅私下可见裁定' }] } },
      });
      outbound.routeSessionEvent(sess, endSuccess);

      expect(await pending).toEqual({ ok: true, text: '仅私下可见裁定' });
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
      expect(manager.settleNoteInjection).not.toHaveBeenCalled();

      // 下一轮普通回复若说出相同文本，不应被上一轮静默捕获中的 caption 错误去重
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: leakedCaption }] } },
      });
      outbound.routeSessionEvent(sess, endSuccess);
      await vi.advanceTimersByTimeAsync(0);

      expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, leakedCaption);
      expect(manager.settleNoteInjection).toHaveBeenLastCalledWith(
        expect.anything(),
        true,
        { reply: leakedCaption },
      );
    });

    it('turn/end 不触达 settleNoteInjection、getEngagementTracker().touch、bot.sendMarkdown，也不清 voiceReplySentAt', async () => {
      const record = createRecord(groupTarget);
      Object.assign(record, { scope: 'group', peerId: 'group-1', voiceReplySentAt: 999_000 });
      const { outbound, bot, manager } = setup({
        record,
        config: createConfig({
          replyDesire: { engagedMs: 60_000 } as unknown as ImQQBotConfig['replyDesire'],
          groupTrigger: { mode: 'desire' } as unknown as ImQQBotConfig['groupTrigger'],
        }),
      });
      const touchSpy = vi.spyOn(getEngagementTracker(), 'touch');

      const pending = outbound.armSilentCapture('sess-qq');
      // auto-steer turn/end 不应提前结束静默捕获
      outbound.routeSessionEvent(sess, {
        type: 'turn/end',
        data: { reason: { kind: 'aborted', reason: { kind: 'hook', reason: AUTO_STEER_CANCEL_REASON } } },
      });
      expect(outbound.isSilentCapturing('sess-qq')).toBe(true);

      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '正常裁定文本' }] } },
      });
      outbound.routeSessionEvent(sess, endSuccess);

      expect(await pending).toEqual({ ok: true, text: '正常裁定文本' });
      expect(manager.settleNoteInjection).not.toHaveBeenCalled();
      expect(touchSpy).not.toHaveBeenCalled();
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
      expect(record.voiceReplySentAt).toBe(999_000);
    });

    it('错误轮次返回 { ok: false, text, error } 且绝不往群发异常提示', async () => {
      const { outbound, bot, manager } = setup({ record: createRecord(groupTarget) });
      const pending = outbound.armSilentCapture('sess-qq');

      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '半截裁定' }] } },
      });
      outbound.routeSessionEvent(sess, {
        type: 'turn/end',
        data: { reason: { kind: 'error', error: { code: 'UPSTREAM', message: 'gateway timeout' } } },
      });

      expect(await pending).toEqual({
        ok: false,
        text: '半截裁定',
        error: 'UPSTREAM: gateway timeout',
      });
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
      expect(manager.settleNoteInjection).not.toHaveBeenCalled();
      expect(outbound.isSilentCapturing('sess-qq')).toBe(false);
    });

    it.each([
      {
        label: 'aborted',
        reason: { kind: 'aborted', reason: { kind: 'user', reason: 'dnd_consult_timeout' } },
        expectedError: 'ABORTED: dnd_consult_timeout',
      },
      {
        label: 'cancelled',
        reason: { kind: 'cancelled', message: 'manual stop' },
        expectedError: 'CANCELLED: manual stop',
      },
      {
        label: 'failed',
        reason: { kind: 'failed', failure: { code: 'LLM_FAIL', message: 'broken stream' } },
        expectedError: 'LLM_FAIL: broken stream',
      },
    ])('非 auto-steer 的 $label turn/end 与 interrupted 消息均不外泄并判为 ok: false', async ({ reason, expectedError }) => {
      const { outbound, bot, manager } = setup({ record: createRecord(groupTarget) });
      const pending = outbound.armSilentCapture('sess-qq');

      // 非 steer 取消（steerAborted === false）产生的 interrupted: true 半截消息也必须丢弃
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: {
          interrupted: true,
          message: { content: [{ type: 'text', text: '被中断的半截私下草稿' }] },
        },
      });
      outbound.routeSessionEvent(sess, {
        type: 'turn/end',
        data: { reason },
      });

      expect(await pending).toEqual({
        ok: false,
        text: '',
        error: expectedError,
      });
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
      expect(manager.settleNoteInjection).not.toHaveBeenCalled();
      expect(outbound.isSilentCapturing('sess-qq')).toBe(false);
    });

    it('运行态 clearSilentCapture 立即解挂并在残余轮次 turn/end 前持续排空静默拦截，零外发', async () => {
      const record = createRecord(groupTarget);
      Object.assign(record, { scope: 'group', peerId: 'group-drain', agent: { status: 'running' } });
      const { outbound, bot, manager } = setup({
        record,
        config: createConfig({
          showToolResults: true,
          replyDesire: { engagedMs: 60_000 } as unknown as ImQQBotConfig['replyDesire'],
          groupTrigger: { mode: 'desire' } as unknown as ImQQBotConfig['groupTrigger'],
        }),
      });
      const turnSteer = new TurnSteerTracker();
      const onSessionEventSpy = vi.spyOn(turnSteer, 'onSessionEvent');
      const touchSpy = vi.spyOn(getEngagementTracker(), 'touch');
      Object.assign(manager, { turnSteer });

      const pending = outbound.armSilentCapture('sess-qq');
      outbound.clearSilentCapture('sess-qq');

      // Promise 立即解挂，但 agent 仍处于 running，drainingSilentCaptures 继续维持静默拦截
      expect(await pending).toEqual({ ok: false, text: '', error: 'CAPTURE_CLEARED' });
      expect(outbound.isSilentCapturing('sess-qq')).toBe(true);
      expect(() => outbound.armSilentCapture('sess-qq')).toThrow('already armed');
      expect(() => outbound.armMediaReview('sess-qq', { evidence: {}, fallbackText: 'fallback' })).toThrow('Silent capture is active');

      // 残余轮次的流式帧、工具报错、interrupted/普通 assistant/message 与 aborted turn/end 全部零外发
      outbound.routeStreamFrame('sess-qq', start('drain-1'));
      outbound.routeStreamFrame('sess-qq', delta('drain-1', '迟到的私密流式碎片'));
      outbound.routeSessionEvent(sess, {
        type: 'tool/call',
        data: { callId: 't-drain', name: 'web_fetch', arguments: '{"url":"https://example.com"}' },
      });
      outbound.routeSessionEvent(sess, {
        type: 'tool/result',
        data: { message: { source: { callId: 't-drain' } }, error: { name: 'Err', code: 'ABORTED' } },
      });
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { interrupted: true, message: { content: [{ type: 'text', text: '迟到半截裁定' }] } },
      });
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '迟到完整裁定' }] } },
      });
      // auto-steer turn/end 不应提前解除 draining
      outbound.routeSessionEvent(sess, {
        type: 'turn/end',
        data: { reason: { kind: 'aborted', reason: { kind: 'hook', reason: AUTO_STEER_CANCEL_REASON } } },
      });
      expect(outbound.isSilentCapturing('sess-qq')).toBe(true);

      // 非 auto-steer 的残余 turn/end 到来后才真正解除 draining，且不触达群发/笔记结算/engagement
      outbound.routeSessionEvent(sess, {
        type: 'turn/end',
        data: { reason: { kind: 'aborted', reason: { kind: 'user', reason: 'dnd_consult_timeout' } } },
      });
      await vi.advanceTimersByTimeAsync(250);

      expect(outbound.isSilentCapturing('sess-qq')).toBe(false);
      expect(bot.openStream).not.toHaveBeenCalled();
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
      expect(manager.settleNoteInjection).not.toHaveBeenCalled();
      expect(touchSpy).not.toHaveBeenCalled();
      expect(onSessionEventSpy).not.toHaveBeenCalled();

      // 下一轮普通回复恢复正常
      Object.assign(record.agent, { status: 'idle' });
      outbound.routeSessionEvent(sess, { type: 'turn/start', data: {} });
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '排空后的正常群聊回复' }] } },
      });
      outbound.routeSessionEvent(sess, endSuccess);
      await vi.advanceTimersByTimeAsync(0);

      expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, '排空后的正常群聊回复');
      expect(manager.settleNoteInjection).toHaveBeenCalledWith(
        expect.anything(),
        true,
        { reply: '排空后的正常群聊回复' },
      );
    });

    it('运行态 draining 若残余 turn/end 缺失，新 turn/start 到来自动解除并恢复正常出站', async () => {
      const record = createRecord(groupTarget);
      Object.assign(record, { scope: 'group', peerId: 'group-new-turn', agent: { status: 'running' } });
      const { outbound, bot, manager } = setup({ record });
      const turnSteer = new TurnSteerTracker();
      const onSessionEventSpy = vi.spyOn(turnSteer, 'onSessionEvent');
      Object.assign(manager, { turnSteer });

      const pending = outbound.armSilentCapture('sess-qq');
      outbound.clearSilentCapture('sess-qq');
      await pending;
      expect(outbound.isSilentCapturing('sess-qq')).toBe(true);

      // 残余 turn/end 丢失，宿主直接开启新一轮 turn/start
      outbound.routeSessionEvent(sess, { type: 'turn/start', data: {} });
      expect(outbound.isSilentCapturing('sess-qq')).toBe(false);
      expect(onSessionEventSpy).toHaveBeenCalledWith('sess-qq', { type: 'turn/start', data: {} });

      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '新回合正常回复' }] } },
      });
      outbound.routeSessionEvent(sess, endSuccess);
      await vi.advanceTimersByTimeAsync(0);

      expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, '新回合正常回复');
    });

    it('重复 arm 与冲突 arm 立即同步抛错 (fail-fast)', async () => {
      const env1 = setup();
      const p1 = env1.outbound.armSilentCapture('sess-qq');
      expect(() => env1.outbound.armSilentCapture('sess-qq')).toThrow('already armed');
      expect(() => env1.outbound.armMediaReview('sess-qq', { evidence: {}, fallbackText: 'fallback' })).toThrow('Silent capture is active');
      env1.outbound.clearSilentCapture('sess-qq');
      await p1;

      const env2 = setup();
      env2.outbound.armMediaReview('sess-qq', { evidence: {}, fallbackText: 'fallback' });
      expect(() => env2.outbound.armSilentCapture('sess-qq')).toThrow('active outbound turn');

      const env3 = setup();
      env3.outbound.routeStreamFrame('sess-qq', delta('a1', 'already streaming'));
      expect(() => env3.outbound.armSilentCapture('sess-qq')).toThrow('active outbound turn');

      const env4 = setup();
      env4.outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'already published' }] } },
      });
      expect(() => env4.outbound.armSilentCapture('sess-qq')).toThrow('active outbound turn');
    });

    it('clearSilentCapture 幂等收敛并解挂 Promise，解除后下一轮普通回复恢复正常发送', async () => {
      const { outbound, bot, session, manager } = setup();
      const pending = outbound.armSilentCapture('sess-qq');

      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '未完成咨询' }] } },
      });
      outbound.clearSilentCapture('sess-qq');
      expect(outbound.isSilentCapturing('sess-qq')).toBe(false);
      // 再次调用保持幂等，不抛错
      expect(() => outbound.clearSilentCapture('sess-qq')).not.toThrow();

      expect(await pending).toEqual({
        ok: false,
        text: '未完成咨询',
        error: 'CAPTURE_CLEARED',
      });
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
      expect(bot.openStream).not.toHaveBeenCalled();

      // 下一轮普通回复恢复正常流式 + 笔记结算
      outbound.routeStreamFrame('sess-qq', start('normal-1'));
      outbound.routeStreamFrame('sess-qq', delta('normal-1', '恢复正常群聊回复'));
      await vi.advanceTimersByTimeAsync(200);
      outbound.routeSessionEvent(sess, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '恢复正常群聊回复' }] } },
      });
      outbound.routeSessionEvent(sess, endSuccess);
      await vi.advanceTimersByTimeAsync(0);

      expect(bot.openStream).toHaveBeenCalledTimes(1);
      expect(session.update).toHaveBeenCalledWith('恢复正常群聊回复');
      expect(session.complete).toHaveBeenCalledTimes(1);
      expect(manager.settleNoteInjection).toHaveBeenCalledWith(
        expect.anything(),
        true,
        { reply: '恢复正常群聊回复' },
      );
    });
  });
});

describe('OutboundRouter: tool/result 与 TURN_BLOCKED', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const sid = { header: { id: 'sess-qq' } };
  const toolCall = (callId: string, name = 'bash') => ({
    type: 'tool/call',
    data: { turn: 1, step: 1, callId, name, arguments: '{"command":"ls -l"}' },
  });
  const toolResult = (callId: string, text: string, isError = false) => ({
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: { source: { kind: 'tool', callId }, content: [{ type: 'text', text }], isError },
    },
  });

  it('开关打开时把工具结果发到当前会话', async () => {
    const { outbound, bot } = setup({ config: createConfig({ showToolResults: true }) });

    outbound.routeSessionEvent(sid, toolCall('call-1'));
    outbound.routeSessionEvent(sid, toolResult('call-1', 'total 0'));
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '🔧 `bash` 完成\ntotal 0');
  });

  it('开关关闭时不发成功结果', async () => {
    const { outbound, bot } = setup();

    outbound.routeSessionEvent(sid, toolCall('call-1'));
    outbound.routeSessionEvent(sid, toolResult('call-1', 'total 0'));
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('私聊工具错误（message.isError）始终发送，即使开关关闭', async () => {
    const { outbound, bot } = setup();

    outbound.routeSessionEvent(sid, toolCall('call-1'));
    outbound.routeSessionEvent(sid, toolResult('call-1', 'exit code 1', true));
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '❌ 工具 `bash` 执行失败\nexit code 1');
  });

  it('群聊未开 showToolResults 时不刷 isError 工具报错，开启后展示', async () => {
    const closed = setup({ record: createRecord(groupTarget) });
    closed.outbound.routeSessionEvent(sid, toolCall('call-g1'));
    closed.outbound.routeSessionEvent(sid, toolResult('call-g1', 'exit code 1', true));
    await vi.advanceTimersByTimeAsync(0);
    expect(closed.bot.sendMarkdown).not.toHaveBeenCalled();

    const opened = setup({ record: createRecord(groupTarget), config: createConfig({ showToolResults: true }) });
    opened.outbound.routeSessionEvent(sid, toolCall('call-g2'));
    opened.outbound.routeSessionEvent(sid, toolResult('call-g2', 'exit code 1', true));
    await vi.advanceTimersByTimeAsync(0);
    expect(opened.bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, '❌ 工具 `bash` 执行失败\nexit code 1');
  });

  it('未登记过的 callId 不投递（避免重放/迟到结果刷屏）', async () => {
    const { outbound, bot } = setup({ config: createConfig({ showToolResults: true }) });

    outbound.routeSessionEvent(sid, toolResult('call-x', 'orphan'));
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('turn/end 为 blocked 且会话已归档时发送 ARCHIVED_SESSION_NOTICE，未归档时发通用友好提示', async () => {
    const envArchived = setup();
    Object.assign(envArchived.manager, { isSessionArchived: vi.fn(() => true) });
    envArchived.outbound.routeSessionEvent(sid, { type: 'turn/end', data: { reason: { kind: 'blocked' } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(envArchived.bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, ARCHIVED_SESSION_NOTICE);

    const envBlocked = setup();
    Object.assign(envBlocked.manager, { isSessionArchived: vi.fn(() => false) });
    envBlocked.outbound.routeSessionEvent(sid, { type: 'turn/end', data: { reason: { kind: 'blocked' } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(envBlocked.bot.sendMarkdown).toHaveBeenCalledWith(
      c2cTarget,
      '⚠️ 这一轮没有处理成功，请重新发一次。\n如果一直这样，可以在 DSH 里查看这条对话的状态。',
    );
  });
});
