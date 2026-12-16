import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempDshHome } from '../../tests/dsh-home.ts';
import { clearGroupMemoryCache, readAllGroupMessages, readDirectMessages } from '../features/group-memory.ts';
import { SelfSentIndex } from '../transport/self-sent.ts';
import { createGatewaySenders } from './senders.ts';

describe('gateway/senders', () => {
  beforeEach(() => {
    clearGroupMemoryCache();
    createTempDshHome();
  });

  afterEach(() => {
    clearGroupMemoryCache();
  });

  function makeSetup() {
    const bot = {
      sendMarkdown: vi.fn(async () => ({ id: 'md-1', ext_info: { ref_idx: 'ref-md-1' } })),
      send: vi.fn(async () => ({ id: 'ev-1' })),
      openStream: vi.fn(() => ({ update: vi.fn(async (_s: string) => ({})), complete: vi.fn(async () => ({ id: 'done' })) })),
      sendImage: vi.fn(async () => ({ upload: { file_uuid: 'u-img' }, message: { id: 'img-1', ext_info: { ref_idx: 'ref-img-1' } } })),
      sendVideo: vi.fn(async () => ({ upload: { file_uuid: 'u-vid' }, message: { id: 'vid-1' } })),
      sendVoice: vi.fn(async () => ({ upload: { file_uuid: 'u-voc' }, message: { id: 'voc-1', ext_info: { ref_idx: 'ref-voc-1' } } })),
      sendFile: vi.fn(async () => ({ upload: { file_uuid: 'u-fil' }, message: { id: 'fil-1' } })),
    };
    const selfSent = new SelfSentIndex();
    const recordSpy = vi.spyOn(selfSent, 'record');
    const senders = createGatewaySenders({
      bot: bot as never,
      config: { appId: 'app-test', replyDesire: { names: ['小鱼'] } as never },
      manager: {
        personaStore: {
          current: () => ({ name: '大肥鱼', names: ['肥鱼'] }),
        },
      },
      selfSent,
    });
    return { bot, selfSent, recordSpy, senders };
  }

  it('sendMarkdown 分开保存群消息和私聊，包含当前人设名', async () => {
    const { senders } = makeSetup();

    await senders.sender.sendMarkdown({ scope: 'group', targetId: 'G1', msgId: 'in-1' }, '群里回复');
    await senders.sender.sendMarkdown({ scope: 'c2c', targetId: 'U1', msgId: 'in-2' }, '私聊回复');

    const archived = readAllGroupMessages('app-test', 'G1');
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({
      messageId: 'md-1',
      senderName: '大肥鱼',
      role: 'assistant',
      content: '群里回复',
    });
    expect(readAllGroupMessages('app-test', 'U1')).toEqual([]);
    expect(readDirectMessages('app-test', 'U1')).toMatchObject([{ content: '私聊回复', role: 'assistant', senderName: '大肥鱼' }]);
    senders.dispose();
  });

  it('只归档私聊发送成功的媒体说明和一次流式终帧，失败不记', async () => {
    const { bot, senders } = makeSetup();
    const target = { scope: 'c2c' as const, targetId: 'U1', msgId: 'in' };
    bot.sendMarkdown.mockRejectedValueOnce(new Error('offline'));
    await expect(senders.sender.sendMarkdown(target, '发送失败')).rejects.toThrow('offline');
    const stream = senders.sender.openStream(target);
    await stream.update('首帧');
    await stream.update('最终内容');
    expect(readDirectMessages('app-test', 'U1')).toEqual([]);
    await stream.complete();
    await stream.complete();
    await senders.mediaSender.sendImage(target, { localPath: 'secret.png' }, { content: '配文' });
    expect(readDirectMessages('app-test', 'U1').map(m => m.content)).toEqual(['最终内容', '[图片] 配文']);
    senders.dispose();
  });

  it('私聊流式未成功结束时不归档', async () => {
    const { bot, senders } = makeSetup();
    bot.openStream.mockReturnValueOnce({ update: vi.fn(async () => ({})), complete: vi.fn(async () => { throw new Error('offline'); }) });
    const stream = senders.sender.openStream({ scope: 'c2c', targetId: 'U2', msgId: 'm' });
    await stream.update('未发完');
    await expect(stream.complete()).rejects.toThrow('offline');
    expect(readDirectMessages('app-test', 'U2')).toEqual([]);
    senders.dispose();
  });

  it('mediaSender 记录 selfSent ref_idx 并归档群媒体；rawSendVoice + onSent 不重复归档', async () => {
    const { senders, recordSpy } = makeSetup();

    await senders.mediaSender.sendImage({ scope: 'group', targetId: 'G2' }, { localPath: 'a.png' }, { content: '看图' });
    expect(recordSpy).toHaveBeenCalledWith('ref-img-1', '[图片] 看图');

    // speak-tool 复用 rawSendVoice + onSent: rememberMedia(target, '语音', spoken)(result)
    const voiceRes = await senders.rawSendVoice({ scope: 'group', targetId: 'G2' }, { localPath: 'v.silk' });
    senders.rememberMedia({ scope: 'group', targetId: 'G2' }, '语音', '早安')(voiceRes);
    expect(recordSpy).toHaveBeenCalledWith('ref-voc-1', '[语音] 早安');

    const archived = readAllGroupMessages('app-test', 'G2');
    expect(archived.map((e) => [e.messageId, e.content])).toEqual([
      ['img-1', '[图片] 看图'],
      ['voc-1', '[语音] 早安'],
    ]);
    senders.dispose();
  });
});
