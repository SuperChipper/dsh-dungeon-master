import { describe, it, expect } from 'vitest';
import { contextTokensOf, extractTurnError, parseEvent, parseStreamFrame, usageLogLine, type RawSessionEvent } from './events.ts';

/** 构造 agent/assistant-stream 的 payload（帧字段按宿主 AssistantStreamFrame 形态） */
function payload(frame: unknown, agentId = 'sess-qq'): unknown {
  return { agent: { id: agentId }, frame };
}

describe('usageLogLine', () => {
  it('保留有效的单次用量，缺失或损坏时仍按旧事件字段计算', () => {
    for (const contextUsage of [undefined, null, { promptTokens: 1 }, { promptTokens: -1, outputTokens: 2 },
      { promptTokens: 20, outputTokens: NaN }, { promptTokens: '10', outputTokens: 1 }, { promptTokens: 0, outputTokens: 0 }]) {
      const event = parseEvent({ type: 'assistant/message', data: {
        message: { content: [] }, usage: { inputTokens: 7, cacheReadTokens: 13, outputTokens: 3, contextUsage },
      } });
      if (event?.type !== 'assistant/message' || !event.usage) throw new Error('missing usage');
      expect(contextTokensOf(event.usage)).toBe(contextUsage?.promptTokens === 0 ? 0 : 23);
    }
  });
  it('算缓存命中率，列出这次请求调用的工具', () => {
    const line = usageLogLine('k', { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 200, reasoningTokens: 50 }, [
      { type: 'text', text: '好' },
      { type: 'tool-call', name: 'dnd_check' },
      { type: 'tool-call', name: 'dnd_initiative' },
    ]);
    expect(line).toBe('im-qqbot: usage key=k input=1000 cache=9000 hit=90% output=200 reasoning=50 tools=dnd_check,dnd_initiative');
  });

  it('字段缺失按 0，没有工具写 -，空输入不除零', () => {
    expect(usageLogLine('k', { inputTokens: 0 }, [{ type: 'text', text: 'hi' }]))
      .toBe('im-qqbot: usage key=k input=0 cache=0 hit=0% output=0 reasoning=0 tools=-');
  });

  it('parseEvent 保留 reasoningTokens、cacheWriteTokens 和工具调用块的名字，contextTokensOf 计入 cacheWriteTokens', () => {
    const event = parseEvent({
      type: 'assistant/message',
      data: {
        message: { content: [{ type: 'tool-call', id: 'c1', name: 'dnd_roll', arguments: '{}' }] },
        usage: { inputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 5000, outputTokens: 50, reasoningTokens: 7 },
      },
    });
    expect(event).toMatchObject({
      usage: { inputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 5000, outputTokens: 50, reasoningTokens: 7 },
      content: [{ name: 'dnd_roll' }],
    });
    expect(contextTokensOf((event as { usage: Parameters<typeof contextTokensOf>[0] }).usage)).toBe(5350);
    expect(usageLogLine('k', { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 1000, outputTokens: 50 }, []))
      .toBe('im-qqbot: usage key=k input=100 cache=900 cacheWrite=1000 hit=45% output=50 reasoning=0 tools=-');
  });
});

describe('parseStreamFrame', () => {
  it('start 帧归一化为 attempt-start', () => {
    expect(parseStreamFrame(payload({ type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 })))
      .toEqual({ agentId: 'sess-qq', delta: { kind: 'attempt-start', attemptId: 'a1' } });
  });

  it('text-delta chunk 归一化为 text-delta', () => {
    expect(parseStreamFrame(payload({
      type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 1,
      chunk: { type: 'text-delta', index: 0, text: 'hi' },
    }))).toEqual({ agentId: 'sess-qq', delta: { kind: 'text-delta', attemptId: 'a1', text: 'hi' } });
  });

  it.each([
    ['reasoning-delta', { type: 'reasoning-delta', index: 0, text: '思考' }],
    ['tool-call-delta', { type: 'tool-call-delta', index: 1, id: 'c1', argumentsDelta: '{}' }],
    ['block-start', { type: 'block-start', index: 0, blockType: 'text' }],
    ['finish', { type: 'finish', reason: { kind: 'stop' } }],
  ])('忽略非文本 %s chunk', (_name, chunk) => {
    expect(parseStreamFrame(payload({ type: 'chunk', attemptId: 'a1', chunk }))).toBeUndefined();
  });

  it('忽略 end 帧（收尾由 durable assistant/message / turn/end 负责）', () => {
    expect(parseStreamFrame(payload({
      type: 'end', attemptId: 'a1',
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: 3 },
    }))).toBeUndefined();
  });

  it.each([
    ['null', null],
    ['非对象', 'x'],
    ['缺 agent', { frame: { type: 'start', attemptId: 'a1' } }],
    ['缺 agent.id', { agent: {}, frame: { type: 'start', attemptId: 'a1' } }],
    ['缺 frame', { agent: { id: 'sess-qq' } }],
    ['frame 为 null', { agent: { id: 'sess-qq' }, frame: null }],
    ['缺 attemptId', { agent: { id: 'sess-qq' }, frame: { type: 'start' } }],
    ['未知帧类型', { agent: { id: 'sess-qq' }, frame: { type: 'future', attemptId: 'a1' } }],
    ['空 text-delta', { agent: { id: 'sess-qq' }, frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'text-delta', text: '' } } }],
  ])('非法输入返回 undefined：%s', (_name, raw) => {
    expect(parseStreamFrame(raw)).toBeUndefined();
  });
});

describe('parseEvent: tool/result', () => {
  const result = (data: unknown): RawSessionEvent => ({ type: 'tool/result', data: data as Record<string, unknown> });

  it('解析 callId 与 message.isError', () => {
    const raw = result({
      turn: 1,
      step: 1,
      message: { source: { kind: 'tool', callId: 'call-1' }, content: [{ type: 'text', text: 'ok' }], isError: true },
    });

    expect(parseEvent(raw)).toEqual({
      type: 'tool/result',
      callId: 'call-1',
      isError: true,
      error: undefined,
      raw: raw.data,
    });
  });

  it('isError 缺省为 false', () => {
    const event = parseEvent(result({ message: { source: { callId: 'c' }, content: [] } }));

    expect(event?.type === 'tool/result' && event.isError).toBe(false);
  });

  it('缺 callId 返回 undefined', () => {
    expect(parseEvent(result({ message: { content: [] } }))).toBeUndefined();
  });
});

describe('extractTurnError', () => {
  it('识别 blocked 为 TURN_BLOCKED', () => {
    expect(extractTurnError({ kind: 'blocked' })).toEqual({
      code: 'TURN_BLOCKED',
      message: '本轮处理被阻止，未完成。',
    });
  });

  it('非 error/blocked 返回 undefined', () => {
    expect(extractTurnError({ kind: 'completed' })).toBeUndefined();
  });
});
