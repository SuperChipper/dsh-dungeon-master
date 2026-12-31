import { describe, it, expect, vi } from 'vitest';
import { boundedRecall, inboundOperations, noteRevisionKey, operationQueryTerms, RecallTurnState, toolOperationEvidence } from './operation-recall.ts';

describe('operation recall', () => {
  it.each([['failed', '失败'], ['partial', '部分完成']])('将图搜图 %s 视为未完成，排除诊断文字', (status, outcome) => {
    const result = toolOperationEvidence('qqbot_reverse_image', {
      isError: false, value: { status, found: false, text: 'trace.moe HTTP 429' },
    });
    expect(result?.incomplete).toBe(true);
    expect(result?.facts).toContain('结果:' + outcome);
    expect(result?.query).toBe('');
  });

  it('正常无匹配和转写截断分别标注', () => {
    const none = toolOperationEvidence('qqbot_reverse_image', { value: { status: 'no_match', found: false } });
    expect(none?.incomplete).toBe(false);
    expect(none?.facts).toContain('结果:无匹配');
    const part = toolOperationEvidence('qqbot_transcribe', { value: { text: 'first', partial: true } });
    expect(part?.incomplete).toBe(true);
    expect(part?.query).toBe('first');
  });
  it.each(['看完再随便回一句', '帮我从头看到尾', '请完整看一遍', '看完这个视频', '看完整个视频', '整条看完',
    '这个给我看完', '看完以后你觉得怎么样？', '看完，不要总结', '看完不用总结', '不用总结直接看完', '看完这段视频就好', '把这个视频完整看完', 'watch the whole thing'])('requires full coverage: %s', text => {
    expect(inboundOperations(text + ' https://b23.tv/test', [])).toContain('media.video.full');
  });
  it.each(['随手分享', '看看', '你看完了吗？', '不用看完，随便看看', '只看前两分钟', '我看完了', '不用完整看一遍',
    '你能看视频吗', '看完没', '有兴趣就看完', '你自己判断要不要看完', '【看完你就懂了】-哔哩哔哩', '看完前两分钟', '只看完前两分钟', '我已经看完了'])('does not force continuation: %s', text => {
    expect(inboundOperations(text + ' https://b23.tv/test', [])).not.toContain('media.video.full');
  });
  it('keeps non-video requests outside media review and recognizes video-only follow-ups', () => {
    expect(inboundOperations('请看完论文再改', [])).toEqual([]);
    expect(inboundOperations('看完再说', [])).toContain('media.video.full');
    expect(inboundOperations('看完', ['video/mp4'])).toContain('media.video.full');
  });
  it('detects media without requiring model names and keeps ordinary chat empty', () => {
    expect(inboundOperations('https://b23.tv/example', [])).toContain('media.video.inspect');
    expect(inboundOperations('你好', [])).toEqual([]);
    expect(inboundOperations('这是谁', ['image'])).toEqual(['media.image.inspect', 'media.image.origin']);
    expect(operationQueryTerms(['media.video.inspect'])).toContain('视频');
  });
  it('uses media text for content recall, not arbitrary shell or tool arguments', () => {
    expect(toolOperationEvidence('pwsh', { value: { text: 'private' } })).toBeUndefined();
    const evidence = toolOperationEvidence('qqbot_describe_video', { value: { text: '鲸娘拿Claude工牌', transcribed: true } });
    expect(evidence?.query).toContain('Claude');
    expect(evidence?.incomplete).toBe(false);
  });
  it('classifies errors without copying secret-bearing raw diagnostics', () => {
    const evidence = toolOperationEvidence('qqbot_transcribe', { isError: true, error: { message: '缺少凭证 fake-secret', code: 'ERR' } });
    expect(evidence?.operations).toContain('credentials.resolve.missing');
    expect(JSON.stringify(evidence)).not.toContain('fake-secret');
  });
  it('转写续转只按明确缺少凭证的诊断召回，不把转写内容和 HTTP 状态误认成缺密钥', () => {
    const value = { partial: true, incompleteReason: 'chunk_failed', text: '本段讨论了凭证与 API key' };
    for (const chunkError of ['HTTP 401', 'HTTP 403', 'HTTP 429', '转写超时', '未配置转写凭证']) {
      const evidence = toolOperationEvidence('qqbot_transcribe', { value: { ...value, chunkError } })!;
      expect(evidence.operations.includes('credentials.resolve.missing')).toBe(chunkError === '未配置转写凭证');
      expect(evidence.query).toBe(value.text);
    }
  });
  it('partial, truncated and missing speech retain coverage facts, while extract frame mode is not flagged incomplete', () => {
    const evidence = toolOperationEvidence('qqbot_describe_video', { value: { partial: true, analyzedStart: 0, analyzedEnd: 30, transcribed: false } });
    expect(evidence?.incomplete).toBe(true);
    expect(evidence?.facts.join(' ')).toContain('0–30秒');

    const frames = toolOperationEvidence('qqbot_describe_video', {
      value: { mode: 'extract', frames: 2, extractedFrames: [{ timestamp: 1 }, { timestamp: 2 }], text: 'Original video duration: 10s.' },
    });
    expect(frames?.operations).toEqual(['media.video.frames']);
    expect(frames?.incomplete).toBe(false);

    const nativeVideo = toolOperationEvidence('qqbot_describe_video', {
      value: { mode: 'native', transcribed: false, text: '[Bilibili] 标题：纯画面短片', analyzedStart: 0, analyzedEnd: 12 },
    });
    expect(nativeVideo?.operations).toEqual(['media.video.inspect']);
    expect(nativeVideo?.incomplete).toBe(false);

    const textOnly = toolOperationEvidence('qqbot_describe_video', {
      value: { mode: 'text', transcribed: false, text: '[Bilibili] 标题：评论区测试' },
    });
    expect(textOnly?.operations).toEqual(['media.video.inspect']);
    expect(textOnly?.incomplete).toBe(false);

    const readAudio = toolOperationEvidence('read_media', {
      value: { mediaKind: 'audio', text: 'audio/wav audio, 4096 bytes' },
    });
    expect(readAudio?.operations).toEqual(['media.audio.transcribe']);
    expect(readAudio?.incomplete).toBe(false);
  });
  it('content revision changes dedup identity', () => {
    expect(noteRevisionKey({ file: 'a', heading: 'b', text: 'one' })).not.toBe(noteRevisionKey({ file: 'a', heading: 'b', text: 'two' }));
  });
  it('serializes concurrent recall commits and continues after failure', async () => {
    const state = new RecallTurnState('q', []); const order: number[] = [];
    const a = state.serialize(async () => { order.push(1); throw new Error('x'); });
    const b = state.serialize(async () => { order.push(2); });
    await expect(a).rejects.toThrow('x'); await b;
    expect(order).toEqual([1, 2]);
  });
  it('bounded read returns no late content and aborts promptly', async () => {
    vi.useFakeTimers();
    try {
      const result = boundedRecall(new Promise<string>(() => {}), 10);
      await vi.advanceTimersByTimeAsync(10); expect(await result).toBeUndefined();
      const abort = new AbortController();
      const pending = boundedRecall(new Promise<string>(() => {}), 1000, abort.signal);
      abort.abort(); expect(await pending).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
});
