import { describe, it, expect, vi } from 'vitest';
import type { InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import {
  QuestionChannel,
  type UserQuestion,
  type UserQuestionRequest,
  type UserQuestionResult,
  type QuestionSessionRecordLike,
} from './question-channel.ts';
import { buildKeyboard, formatQuestion } from './question-renderer.ts';
import { parseAnswer } from './answer-parser.ts';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

interface SentMessage {
  text: string;
  opts?: { keyboard?: unknown };
}

function createSender(sent: SentMessage[], opts?: { failKeyboard?: boolean }) {
  return {
    sendMarkdown: vi.fn(async (_target: ReplyTarget, content: string, o?: { keyboard?: unknown }) => {
      if (o?.keyboard && opts?.failKeyboard) throw new Error('keyboard not permitted');
      sent.push({ text: content, opts: o });
    }),
  };
}

const sessionKey = (scope: ChatScope, peerId: string): string => `qqbot:app:${scope}:${peerId}`;

function makeRecord(sessionKeyStr: string, scope: ChatScope = 'c2c'): QuestionSessionRecordLike {
  return { sessionKey: sessionKeyStr, scope, replyTarget: { scope, targetId: 'x', msgId: 'm' } };
}

function createManager(opts?: {
  findBySessionId?: (id: string) => QuestionSessionRecordLike | undefined;
  getSessionRecord?: (scope: ChatScope, peerId: string) => QuestionSessionRecordLike | undefined;
}) {
  return {
    findBySessionId: opts?.findBySessionId ?? (() => undefined),
    // 默认按 scope+peerId 派生 sessionKey 反查，与 startAsk 的 key 生成保持一致
    getSessionRecord: opts?.getSessionRecord ?? ((scope: ChatScope, peerId: string) => makeRecord(sessionKey(scope, peerId), scope)),
  };
}

function startAsk(
  ch: QuestionChannel,
  scope: ChatScope,
  peerId: string,
  questions: UserQuestion[],
  signal?: AbortSignal,
): Promise<UserQuestionResult> {
  const key = sessionKey(scope, peerId);
  const request: UserQuestionRequest = { questions, ...(signal ? { signal } : {}) };
  return ch.askViaQQ(makeRecord(key, scope), request);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const q2 = (id = 'q'): UserQuestion => ({ id, question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] });

describe('formatQuestion', () => {
  it('renders numbered options with description and text hint', () => {
    const q: UserQuestion = {
      id: 'q',
      question: '选哪个？',
      options: [{ label: 'A', description: '描述A' }, { label: 'B' }],
    };
    const text = formatQuestion(q, false, false);
    expect(text).toContain('1. A · 描述A');
    expect(text).toContain('2. B');
    expect(text).toContain('> 💡 回复编号选择');
    expect(text).toContain('直接输入你的想法');
  });

  it('uses button hint with emoji when withButtons', () => {
    expect(formatQuestion(q2(), false, true)).toContain('> 👇 点击下方按钮选择');
  });

  it('prefixes multi-select marker and multi-pick hint', () => {
    const q: UserQuestion = { id: 'q', question: '选哪些？', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true };
    const text = formatQuestion(q, false, false);
    expect(text).toContain('选哪些？（可多选）');
    expect(text).toContain('> 💡 回复多个编号即可多选（如 1,3）');
  });

  it('adds @mention note for groups', () => {
    expect(formatQuestion(q2(), true, false)).toContain('需 @机器人');
  });

  it('embeds short detail inline between header and question (plan review)', () => {
    const q: UserQuestion = {
      id: 'plan-review',
      header: 'Plan review',
      detail: '# 重构计划\n1. 更新适配器\n2. 补齐单测',
      question: 'Approve this plan and leave plan mode?',
      options: [{ label: 'Approve' }, { label: 'Keep planning' }],
    };
    const text = formatQuestion(q, false, true);
    expect(text).toContain('**Plan review**');
    expect(text).toContain('# 重构计划');
    expect(text).toContain('---');
    expect(text).toContain('Approve this plan and leave plan mode?');
  });
});

describe('buildKeyboard', () => {
  it('lays out two options in a single row of two buttons', () => {
    const kb = buildKeyboard(q2());
    expect(kb?.content.rows).toHaveLength(1);
    expect(kb?.content.rows[0]?.buttons).toHaveLength(2);
    const btn = kb?.content.rows[0]?.buttons[0];
    expect(btn?.action.type).toBe(1);
    expect(btn?.action.permission.type).toBe(2);
    // 单选互斥：同一题选项共享 group_id，点一个后其余变灰（action.type=1 才生效）
    expect(btn?.group_id).toBe('q-q');
    // 保留 click_limit=1（每人限点一次，与 openclaw 对齐）
    expect(btn?.action.click_limit).toBe(1);
    expect(btn?.render_data.label).toBe('A');
    expect(btn?.render_data.visited_label).toBe('✓ 已选');
    // button_data 同时编码 question.id 与选项下标，供 handleInteraction 校验归属题
    expect(btn?.id).toBe('q-q-opt-0');
    expect(JSON.parse(btn!.action.data)).toEqual({ t: 'question', q: 'q', i: 0 });
  });

  it('wraps options across multiple rows', () => {
    const opts = [{ label: 'A' }, { label: 'B' }, { label: 'C' }, { label: 'D' }, { label: 'E' }];
    const kb = buildKeyboard({ id: 'q', question: 't', options: opts });
    expect(kb?.content.rows).toHaveLength(3); // 2+2+1
    expect(kb?.content.rows[0]?.buttons).toHaveLength(2);
    expect(kb?.content.rows[2]?.buttons).toHaveLength(1);
    expect(JSON.parse(kb!.content.rows[2]!.buttons[0]!.action.data)).toEqual({ t: 'question', q: 'q', i: 4 });
  });

  it('returns undefined for multi-select or no-options', () => {
    expect(buildKeyboard({ ...q2(), multiSelect: true })).toBeUndefined();
    expect(buildKeyboard({ id: 'q', question: 't' })).toBeUndefined();
  });
});

describe('parseAnswer', () => {
  it('maps numbers to option labels', () => {
    expect(parseAnswer(q2(), '2')).toEqual({ id: 'q', selected: ['B'] });
  });

  it('supports multi-select numbers', () => {
    const q: UserQuestion = { id: 'q', question: 't', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multiSelect: true };
    expect(parseAnswer(q, '1,3')).toEqual({ id: 'q', selected: ['A', 'C'] });
  });

  it('falls back to custom for free text and out-of-range', () => {
    expect(parseAnswer(q2(), '9')).toEqual({ id: 'q', selected: [], custom: '9' });
    expect(parseAnswer(q2(), '自定义')).toEqual({ id: 'q', selected: [], custom: '自定义' });
  });

  it('no options → custom', () => {
    expect(parseAnswer({ id: 'q', question: 't' }, '小明')).toEqual({ id: 'q', selected: [], custom: '小明' });
  });
});

describe('QuestionChannel.tryAnswer', () => {
  it('resolves single-question and consumes the message', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U1', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('advances multi-question one by one', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const q1: UserQuestion = { id: 'a', question: '问题1', options: [{ label: 'A1' }, { label: 'B1' }] };
    const q2b: UserQuestion = { id: 'b', question: '问题2', options: [{ label: 'A2' }, { label: 'B2' }] };
    const p = startAsk(ch, 'c2c', 'U1', [q1, q2b]);
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('问题1');

    expect(ch.tryAnswer('c2c', 'U1', '1')).toBe(true);
    await sleep(20);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain('问题2');

    expect(ch.tryAnswer('c2c', 'U1', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'a', selected: ['A1'] }, { id: 'b', selected: ['B2'] }] });
  });

  it('ignores empty text and returns false when no pending question', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    expect(ch.tryAnswer('c2c', 'nobody', '1')).toBe(false);

    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U1', '')).toBe(false);
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });
});

describe('QuestionChannel.askViaQQ', () => {
  it('attaches keyboard for single-select', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: true, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(sent[0]?.opts?.keyboard).toBeDefined();
    expect(sent[0]?.text).toContain('点击下方按钮选择');
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });

  it('splits oversized detail (e.g. long /plan output) into separate messages before sending button card', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(
      createManager(),
      createSender(sent),
      { requireMention: false, askTimeoutMs: 60_000, textChunkLimit: 800 },
      createLogger(),
    );
    const longPlan = `# 大型计划\n\n${Array.from({ length: 70 }, (_, i) => `- 步骤 ${i + 1}：执行详细迁移与回归校验任务记录内容说明`).join('\n')}`;
    const p = startAsk(ch, 'c2c', 'U1', [{
      id: 'plan-review',
      header: 'Plan review',
      detail: longPlan,
      question: 'Approve this plan and leave plan mode?',
      options: [{ label: 'Approve' }, { label: 'Keep planning' }],
    }]);
    await sleep(20);
    expect(sent.length).toBeGreaterThanOrEqual(3);
    // 前置消息不带按钮，完整承载计划正文；最后一条带按钮卡片且提示正文在上方
    expect(sent[0]?.opts?.keyboard).toBeUndefined();
    expect(sent[0]?.text).toContain('# 大型计划');
    const card = sent[sent.length - 1]!;
    expect(card.opts?.keyboard).toBeDefined();
    expect(card.text).toContain('详细内容见上方消息');
    ch.tryAnswer('c2c', 'U1', '1');
    expect(await p).toEqual({ answers: [{ id: 'plan-review', selected: ['Approve'] }] });
  });

  it('falls back to plain text when keyboard send fails', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent, { failKeyboard: true }), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.opts).toBeUndefined();
    expect(sent[0]?.text).toContain('回复编号选择');
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });

  it('rejects when the question cannot be delivered at all', async () => {
    const ch = new QuestionChannel(
      createManager(),
      { sendMarkdown: vi.fn(async () => { throw new Error('network down'); }) },
      { requireMention: false, askTimeoutMs: 60_000 },
      createLogger(),
    );
    await expect(ch.askViaQQ(makeRecord('sx'), { questions: [q2()] }))
      .rejects.toThrow('failed to deliver question to QQ');
  });

  it('rejects on abort signal', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const ac = new AbortController();
    const p = startAsk(ch, 'c2c', 'U1', [q2()], ac.signal);
    await sleep(20);
    ac.abort();
    await expect(p).rejects.toThrow('aborted');
  });

  it('supersedes a previous pending question for the same session', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p1 = startAsk(ch, 'c2c', 'U1', [q2()]);
    p1.catch(() => {});
    await sleep(20);
    const p2 = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    await expect(p1).rejects.toThrow('superseded');
    ch.tryAnswer('c2c', 'U1', '1');
    await p2;
  });

  it('times out and rejects when the user never answers', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 20 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    p.catch(() => {}); // 抑制超时 reject 早于断言挂 handler 的 unhandled rejection
    await sleep(80);
    await expect(p).rejects.toThrow('timed out');
    expect(sent.some((s) => s.text.includes('超时'))).toBe(true);
  });
});

describe('QuestionChannel.handleInteraction', () => {
  function makeEvent(data: string | undefined, peer: { user?: string; group?: string }): InteractionEvent {
    return {
      id: 'i1',
      type: 1,
      version: 1,
      ...(peer.group ? { group_openid: peer.group } : {}),
      ...(peer.user ? { user_openid: peer.user } : {}),
      data: { type: 1, resolved: { ...(data !== undefined ? { button_data: data } : {}) } },
    } as InteractionEvent;
  }

  it('answers a c2c question by button click', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 1 }), { user: 'U1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('routes group clicks by group_openid', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'group', 'G1', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 0 }), { user: 'someone', group: 'G1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
  });

  it('resolves with the full original label for truncated buttons', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const long = '这是一个非常非常长的选项标签超过十八个字符的限制了吧';
    const p = startAsk(ch, 'c2c', 'U7', [{ id: 'q', question: 't', options: [{ label: long }] }]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 0 }), { user: 'U7' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: [long] }] });
  });

  it('rejects malformed or stale clicks without consuming the question', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U2', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent('not-json', { user: 'U2' }))).toBe(false);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 9 }), { user: 'U2' }))).toBe(false);
    // 旧题按钮：q 不等于当前题 id，忽略
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'other', i: 0 }), { user: 'U2' }))).toBe(false);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 0 }), { user: 'nobody' }))).toBe(false);
    expect(ch.handleInteraction(makeEvent(undefined, { user: 'U2' }))).toBe(false);
    ch.tryAnswer('c2c', 'U2', '1');
    await p;
  });

  it('ignores a stale click from a previous question after advancing', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const q1: UserQuestion = { id: 'a', question: '问题1', options: [{ label: 'A1' }, { label: 'B1' }] };
    const q2b: UserQuestion = { id: 'b', question: '问题2', options: [{ label: 'A2' }, { label: 'B2' }] };
    const p = startAsk(ch, 'c2c', 'U1', [q1, q2b]);
    await sleep(20);
    // 答第一题（按钮点击），推进到第二题
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'a', i: 0 }), { user: 'U1' }))).toBe(true);
    await sleep(20);
    expect(sent).toHaveLength(2); // 第二题已发出
    // 旧题（q=a）按钮在新题发出后被点击 → 忽略，不消费当前题
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'a', i: 1 }), { user: 'U1' }))).toBe(false);
    // 当前题（q=b）仍可正常作答
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'b', i: 1 }), { user: 'U1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'a', selected: ['A1'] }, { id: 'b', selected: ['B2'] }] });
  });
});

describe('QuestionChannel.cancelPending', () => {
  it('rejects pending question when the session is evicted', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    ch.cancelPending(sessionKey('c2c', 'U1'));
    await expect(p).rejects.toThrow('cancelled');
  });
});

/** 最小 waterfall：按注册顺序调用监听器，最后落到 fallback（模拟桌面/Web answerer） */
function fakeWaterfall(customFallback?: (req: UserQuestionRequest) => Promise<UserQuestionResult>) {
  const listeners: Array<{ handler: (...args: unknown[]) => unknown; options?: { global?: boolean; prepend?: boolean } }> = [];
  const ctx = {
    on: vi.fn((event: string, handler: (...args: unknown[]) => unknown, options?: { global?: boolean; prepend?: boolean }) => {
      expect(event).toBe('user-questions/request');
      const entry = { handler, options };
      if (options?.prepend) listeners.unshift(entry); else listeners.push(entry);
      return () => {
        const i = listeners.indexOf(entry);
        if (i >= 0) listeners.splice(i, 1);
        return i >= 0;
      };
    }),
  };
  const fallback = vi.fn(customFallback ?? ((req: UserQuestionRequest) => new Promise<UserQuestionResult>((_resolve, reject) => {
    if (req.signal?.aborted) {
      reject(Object.assign(new Error('aborted'), { code: 'ASK_ABORTED' }));
      return;
    }
    req.signal?.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { code: 'ASK_ABORTED' }));
    }, { once: true });
  })));
  const request = (req: UserQuestionRequest): Promise<UserQuestionResult> => {
    const run = (i: number): Promise<UserQuestionResult> =>
      i < listeners.length
        ? (listeners[i]!.handler(req, () => run(i + 1)) as Promise<UserQuestionResult>)
        : fallback(req);
    return run(0);
  };
  return { ctx, request, fallback, listeners };
}

describe('QuestionChannel.install routing', () => {
  function qqChannel(opts?: {
    askTimeoutMs?: number;
    sendMarkdown?: (target: ReplyTarget, content: string, o?: { keyboard?: unknown }) => Promise<unknown>;
  }) {
    const sent: SentMessage[] = [];
    const logger = createLogger();
    const record = makeRecord(sessionKey('c2c', 'u9'));
    (record as { sessionId?: string }).sessionId = 'sess-qq';
    const manager = createManager({ findBySessionId: (id) => (id === 'sess-qq' ? record : undefined) });
    const sender = opts?.sendMarkdown
      ? { sendMarkdown: vi.fn(opts.sendMarkdown) }
      : createSender(sent);
    const ch = new QuestionChannel(
      manager,
      sender,
      { requireMention: false, askTimeoutMs: opts?.askTimeoutMs ?? 60_000 },
      logger,
    );
    return { ch, sent, logger, key: record.sessionKey };
  }

  it('以 global + prepend 注册 user-questions/request answerer', () => {
    const wf = fakeWaterfall();
    qqChannel().ch.install(wf.ctx);
    expect(wf.ctx.on).toHaveBeenCalledWith('user-questions/request', expect.any(Function), { global: true, prepend: true });
  });

  it('非 QQ 会话直接 next() 交给 Web answerer，不替换 request.signal', async () => {
    let seenSignal: AbortSignal | undefined;
    const wf = fakeWaterfall(async (req) => {
      seenSignal = req.signal;
      return { answers: [{ id: 'x', selected: ['Web'] }] };
    });
    const { ch, key } = qqChannel();
    ch.install(wf.ctx);

    const turnAc = new AbortController();
    const res = await wf.request({ questions: [q2('x')], agent: { id: 'sess-web' }, signal: turnAc.signal });
    expect(res).toEqual({ answers: [{ id: 'x', selected: ['Web'] }] });
    expect(wf.fallback).toHaveBeenCalledTimes(1);
    expect(seenSignal).toBe(turnAc.signal);
    expect(ch.hasPending(key)).toBe(false);
  });

  it('QQ 先答时返回 QQ 答案并 abort 问题级 signal 撤宿主卡片，不误杀外部 turnSignal', async () => {
    let hostSignal: AbortSignal | undefined;
    const wf = fakeWaterfall((req) => {
      hostSignal = req.signal;
      return new Promise<UserQuestionResult>((_resolve, reject) => {
        req.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('card dismissed'), { code: 'ASK_ABORTED' }));
        }, { once: true });
      });
    });
    const { ch, key } = qqChannel();
    ch.install(wf.ctx);

    const turnAc = new AbortController();
    const removeSpy = vi.spyOn(turnAc.signal, 'removeEventListener');
    const p = wf.request({ questions: [q2()], agent: { id: 'sess-qq' }, signal: turnAc.signal });
    await sleep(20);
    expect(wf.fallback).toHaveBeenCalledTimes(1);
    expect(hostSignal).toBeDefined();
    expect(hostSignal).not.toBe(turnAc.signal);
    expect(hostSignal?.aborted).toBe(false);

    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
    expect(hostSignal?.aborted).toBe(true);
    expect(turnAc.signal.aborted).toBe(false);
    expect(ch.hasPending(key)).toBe(false);
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it('桌面/Web 先答时撤销 QQ pending、清定时器并拒绝迟到 QQ 按钮与文本', async () => {
    let resolveHost!: (res: UserQuestionResult) => void;
    let hostSignal: AbortSignal | undefined;
    const wf = fakeWaterfall((req) => {
      hostSignal = req.signal;
      return new Promise<UserQuestionResult>((resolve) => {
        resolveHost = resolve;
      });
    });
    const { ch, sent, key } = qqChannel({ askTimeoutMs: 40 });
    ch.install(wf.ctx);

    const p = wf.request({ questions: [q2()], agent: { id: 'sess-qq' } });
    await sleep(10);
    expect(ch.hasPending(key)).toBe(true);

    resolveHost({ answers: [{ id: 'q', selected: ['B'] }] });
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
    expect(ch.hasPending(key)).toBe(false);
    expect(hostSignal?.aborted).toBe(false);

    // 迟到的 QQ 按钮与文本输入不再推进
    expect(ch.handleInteraction({
      id: 'i-late',
      type: 1,
      version: 1,
      user_openid: 'u9',
      data: { type: 1, resolved: { button_data: JSON.stringify({ t: 'question', q: 'q', i: 0 }) } },
    } as InteractionEvent)).toBe(false);
    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(false);

    // 等待超过 askTimeoutMs：定时器已清理，不会补发超时提示
    await sleep(60);
    expect(sent.some((s) => s.text.includes('超时'))).toBe(false);
  });

  it('桌面/Web 在 QQ 异步投递完成前先答时，不残留 zombie pending 或泄漏定时器', async () => {
    let releaseSend!: () => void;
    let resolveHost!: (res: UserQuestionResult) => void;
    const wf = fakeWaterfall(() => new Promise<UserQuestionResult>((resolve) => {
      resolveHost = resolve;
    }));
    const { ch, key } = qqChannel({
      askTimeoutMs: 40,
      sendMarkdown: async () => new Promise<void>((resolve) => { releaseSend = resolve; }),
    });
    ch.install(wf.ctx);

    const p = wf.request({ questions: [q2()], agent: { id: 'sess-qq' } });
    await sleep(10);
    resolveHost({ answers: [{ id: 'q', selected: ['B'] }] });
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });

    // 此时 QQ 首题投递才返回，不应重新写入 pending
    releaseSend();
    await sleep(20);
    expect(ch.hasPending(key)).toBe(false);
  });

  it('外部 turnSignal 取消同步中止双端；pre-aborted 时直接抛 ASK_ABORTED', async () => {
    let hostSignal: AbortSignal | undefined;
    const wf = fakeWaterfall((req) => {
      hostSignal = req.signal;
      return new Promise<UserQuestionResult>((_resolve, reject) => {
        req.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { code: 'ASK_ABORTED' }));
        }, { once: true });
      });
    });
    const { ch, key } = qqChannel();
    ch.install(wf.ctx);

    const preAborted = new AbortController();
    preAborted.abort('already-cancelled');
    await expect(wf.request({ questions: [q2()], agent: { id: 'sess-qq' }, signal: preAborted.signal }))
      .rejects.toMatchObject({ code: 'ASK_ABORTED' });
    expect(wf.fallback).not.toHaveBeenCalled();

    const turnAc = new AbortController();
    const p = wf.request({ questions: [q2()], agent: { id: 'sess-qq' }, signal: turnAc.signal });
    await sleep(15);
    expect(ch.hasPending(key)).toBe(true);

    turnAc.abort('user-stop');
    await expect(p).rejects.toMatchObject({ code: 'ASK_ABORTED' });
    expect(hostSignal?.aborted).toBe(true);
    expect(ch.hasPending(key)).toBe(false);
  });

  it('宿主返回 NO_PROVIDER / ASK_ABORTED 时静默等 QQ；其余错误记 warn 但不误杀 QQ', async () => {
    for (const code of ['NO_PROVIDER', 'ASK_ABORTED'] as const) {
      const wf = fakeWaterfall(async () => {
        throw Object.assign(new Error(code), { code });
      });
      const { ch, logger } = qqChannel();
      ch.install(wf.ctx);

      const p = wf.request({ questions: [q2()], agent: { id: 'sess-qq' } });
      await sleep(15);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(true);
      expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
    }

    const wfWarn = fakeWaterfall(async () => {
      throw new Error('web ui crashed');
    });
    const { ch: chWarn, logger: warnLogger } = qqChannel();
    chWarn.install(wfWarn.ctx);

    const pWarn = wfWarn.request({ questions: [q2()], agent: { id: 'sess-qq' } });
    await sleep(15);
    expect(warnLogger.warn).toHaveBeenCalledWith(expect.stringContaining('web ui crashed'));
    expect(chWarn.tryAnswer('c2c', 'u9', '2')).toBe(true);
    expect(await pWarn).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('QQ 投递普通网络错误不输掉 race，桌面仍可作答；双端皆败才穿透失败', async () => {
    // 1. QQ 失败，桌面先答仍成功
    let resolveHost!: (res: UserQuestionResult) => void;
    const wf1 = fakeWaterfall(() => new Promise<UserQuestionResult>((resolve) => {
      resolveHost = resolve;
    }));
    const { ch: ch1 } = qqChannel({
      sendMarkdown: async () => { throw new Error('qq network down'); },
    });
    ch1.install(wf1.ctx);

    const p1 = wf1.request({ questions: [q2()], agent: { id: 'sess-qq' } });
    await sleep(15);
    resolveHost({ answers: [{ id: 'q', selected: ['A'] }] });
    expect(await p1).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });

    // 2. QQ 先失败，随后宿主也失败 → 透传宿主错误
    let rejectHost!: (err: Error) => void;
    const wf2 = fakeWaterfall(() => new Promise<UserQuestionResult>((_resolve, reject) => {
      rejectHost = reject;
    }));
    const { ch: ch2 } = qqChannel({
      sendMarkdown: async () => { throw new Error('qq network down'); },
    });
    ch2.install(wf2.ctx);

    const p2 = wf2.request({ questions: [q2()], agent: { id: 'sess-qq' } });
    await sleep(15);
    rejectHost(Object.assign(new Error('no web client'), { code: 'NO_PROVIDER' }));
    await expect(p2).rejects.toMatchObject({ code: 'NO_PROVIDER', message: 'no web client' });

    // 3. 宿主先失败，随后 QQ 也失败 → 透传宿主错误避免双挂起
    const wf3 = fakeWaterfall(async () => {
      throw Object.assign(new Error('host unavailable'), { code: 'NO_PROVIDER' });
    });
    const { ch: ch3 } = qqChannel({
      sendMarkdown: async () => {
        await sleep(15);
        throw new Error('qq network down');
      },
    });
    ch3.install(wf3.ctx);

    await expect(wf3.request({ questions: [q2()], agent: { id: 'sess-qq' } }))
      .rejects.toMatchObject({ code: 'NO_PROVIDER', message: 'host unavailable' });
  });

  it('仲裁撤销（超时 / cancelPending / superseded）穿透 race 以 ASK_ABORTED 失败', async () => {
    // 1. 超时
    const wfTimeout = fakeWaterfall();
    const { ch: chTimeout } = qqChannel({ askTimeoutMs: 20 });
    chTimeout.install(wfTimeout.ctx);
    const pTimeout = wfTimeout.request({ questions: [q2()], agent: { id: 'sess-qq' } });
    await expect(pTimeout).rejects.toMatchObject({ code: 'ASK_ABORTED' });

    // 2. cancelPending
    const wfCancel = fakeWaterfall();
    const { ch: chCancel, key } = qqChannel();
    chCancel.install(wfCancel.ctx);
    const pCancel = wfCancel.request({ questions: [q2()], agent: { id: 'sess-qq' } });
    await sleep(15);
    chCancel.cancelPending(key);
    await expect(pCancel).rejects.toMatchObject({ code: 'ASK_ABORTED' });

    // 3. superseded
    const wfSup = fakeWaterfall();
    const { ch: chSup } = qqChannel();
    chSup.install(wfSup.ctx);
    const pFirst = wfSup.request({ questions: [q2('q1')], agent: { id: 'sess-qq' } });
    pFirst.catch(() => {});
    await sleep(15);
    const pSecond = wfSup.request({ questions: [q2('q2')], agent: { id: 'sess-qq' } });
    await expect(pFirst).rejects.toMatchObject({ code: 'ASK_ABORTED' });
    await sleep(15);
    expect(chSup.tryAnswer('c2c', 'u9', '2')).toBe(true);
    expect(await pSecond).toEqual({ answers: [{ id: 'q2', selected: ['B'] }] });
  });

  it('插件重载：旧实例卸载后新实例接管，QQ 会话仍走 QQ', async () => {
    const wf = fakeWaterfall();
    const { ch: stale } = qqChannel();
    stale.install(wf.ctx);
    stale.uninstall();
    expect(wf.listeners).toHaveLength(0);

    const { ch: fresh } = qqChannel();
    fresh.install(wf.ctx);
    const p = wf.request({ questions: [q2()], agent: { id: 'sess-qq' } });
    await sleep(15);
    expect(fresh.tryAnswer('c2c', 'u9', '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
  });

  it('重复 install 不会叠加监听器', () => {
    const wf = fakeWaterfall();
    const { ch } = qqChannel();
    ch.install(wf.ctx);
    ch.install(wf.ctx);
    expect(wf.listeners).toHaveLength(1);
  });

  it('uninstall 让待答问题以 ASK_ABORTED 结束', async () => {
    const wf = fakeWaterfall();
    const { ch } = qqChannel();
    ch.install(wf.ctx);
    const p = wf.request({ questions: [q2()], agent: { id: 'sess-qq' } });
    await sleep(15);
    ch.uninstall();
    await expect(p).rejects.toMatchObject({ code: 'ASK_ABORTED' });
  });
});
