import { afterEach, describe, expect, it, vi } from 'vitest';
import { encode } from 'silk-wasm';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';
import { ConfigSchema } from '../config.ts';
import { pcmToWav } from '../media/asr.ts';
import { attachmentProcessor } from '../middleware/attachment.ts';
import type { RawAttachment } from '../types.ts';
import { handleInbound } from './inbound.ts';
import { setTurnSlot } from './turn-steer.ts';

const wav = pcmToWav(new Uint8Array(48_000), 24_000);
const voice: RawAttachment = {
  content_type: 'audio/silk', filename: 'private-name.amr', size: 123,
  url: 'https://8.8.8.8/original?sign=private', voice_wav_url: 'https://8.8.8.8/wav?sign=private',
  asr_refer_text: 'QQ识别结果',
};
const asrUrl = 'https://asr.example/v1/audio/transcriptions';
const live = { provider: 'live', model: 'selected' };
const previous = { provider: 'old', model: 'previous' };
const limits = { maxBytes: 2 ** 31, inlineMaxBytes: 0, supportsFilesApi: false, videoRead: 'client' };

function setup() {
  const config = ConfigSchema({
    appId: 'test', provider: 'default', model: 'default-model',
    asr: { enabled: true, mode: 'openai', baseUrl: 'https://asr.example/v1', apiKey: 'test' },
  } as never);
  const controller = new AbortController();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const requests: string[] = [];
  const fetcher = vi.fn(async (url: URL | string, init?: RequestInit) => {
    requests.push(String(url));
    if (String(url) === asrUrl) {
      expect((init?.body as FormData).get('file')).toMatchObject({ name: 'voice.wav', size: wav.length });
      return Response.json({ text: '在线转写' });
    }
    return new Response(new Uint8Array(wav));
  });
  vi.stubGlobal('fetch', fetcher);
  const saveFile = vi.fn(async ({ data, name }: { data: Uint8Array; name: string }) =>
    ({ attachmentId: 'stored', name, bytes: data.byteLength }));
  const llm = {
    resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text', 'audio'] })),
    nativeMediaLimits: vi.fn(() => limits),
  };
  const services: Record<string, unknown> = { llm, attachments: { saveFile } };
  const agent = {
    session: { id: 'session', requestHeader: () => ({ config: previous }) },
    model: { current: () => live, select: vi.fn() },
    followup: vi.fn(), whenIdle: async () => {}, cancel: vi.fn(),
  };
  const record = { agent, scope: 'c2c', peerId: 'sender', sessionKey: 'key', sessionId: agent.session.id };
  const stageNoteRecall = vi.fn();
  const manager = createSessionManagerHarness({
    ctx: { get: (key: string) => services[key] }, config, logger, stageNoteRecall,
    getOrCreate: vi.fn(async () => record), sessions: new Map([['key', record]]),
    takeScheduleMigration: async () => undefined, maybeAutoCompact: vi.fn(),
  });
  const ctx = {
    signal: controller.signal, state: {},
    message: { kind: 'c2c', senderId: record.peerId, messageId: 'm1', content: '', timestamp: '2026-01-01' },
  } as unknown as MiddlewareContext;
  async function send(attachments = [voice], content = '') {
    Object.assign(ctx.message, { attachments, content });
    await attachmentProcessor(config, logger)(ctx, async () => {
      expect(fetcher).not.toHaveBeenCalled();
      await handleInbound(ctx, manager, config, logger);
    });
    return agent.followup.mock.calls[0]?.[0];
  }
  return { send, config, services, agent, stageNoteRecall, llm, saveFile, requests, fetcher, controller, ctx };
}

afterEach(() => vi.unstubAllGlobals());

describe('QQ 语音经过附件中间件和实际会话路由再决定直传或转写', () => {
  it('只有语音也能开轮，按刚切换的模型直传 WAV，忽略 QQ 识别结果，消息和召回条件里都没有敏感链接', async () => {
    const { send, llm, saveFile, requests, stageNoteRecall, controller, config } = setup();
    config.vision.native = true;
    const message = await send();
    expect(llm.resolveModelInfo).toHaveBeenCalledWith(live.provider, live.model, controller.signal);
    expect(requests).toEqual([voice.voice_wav_url]);
    expect(saveFile).toHaveBeenCalledOnce();
    expect(saveFile.mock.calls[0]![0].name).toBe('voice.wav');
    expect(wav.equals(saveFile.mock.calls[0]![0].data)).toBe(true);
    expect(message.role).toBe('user');
    expect(message.content.at(-1)).toEqual({
      type: 'file', attachment: { attachmentId: 'stored', name: 'voice.wav', bytes: wav.length },
    });
    expect(JSON.stringify(message)).not.toMatch(/QQ识别结果|ASR|未转写|private|https:|base64|图片/);
    expect(stageNoteRecall).toHaveBeenCalledWith(message.id, expect.objectContaining({ query: '' }));
  });

  it('宿主只声明模型支持 audio 但无法传递 FileBlock 时，保留 QQ 识别结果', async () => {
    const { send, services, llm, requests } = setup();
    services.llm = { resolveModelInfo: llm.resolveModelInfo };
    const message = await send();
    expect(requests).toHaveLength(0);
    expect(message.content).toEqual([{ type: 'text', text: '[Voice message] QQ识别结果' }]);
  });

  it('关闭在线转写也会直传。WAV 链接失效时本地解码 SILK，插话携带同一条消息的文字和原声', async () => {
    const { send, ctx, config, saveFile, fetcher, agent } = setup();
    config.asr.enabled = false;
    const silk = await encode(wav, 0);
    fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(new Uint8Array(silk.data)));
    const steer = vi.fn(async (_agent, _message, _signal, submitted) => submitted());
    setTurnSlot(ctx, { role: 'steer', target: { ownerAgent: agent, isRunning: () => true, whenIdle: agent.whenIdle, steer } });
    await send([{ ...voice, content_type: 'voice' }], '再听一遍');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(saveFile.mock.calls[0]![0].name).toBe('voice.wav');
    expect(Buffer.from(saveFile.mock.calls[0]![0].data).subarray(0, 4).toString()).toBe('RIFF');
    expect(agent.followup).not.toHaveBeenCalled();
    const { content } = steer.mock.calls[0]![1];
    expect(content[0].text).toMatch(/补充消息[\s\S]*再听一遍/);
    expect(content.at(-1).type).toBe('file');
  });

  it.each(['text', 'native-disabled', 'media-disabled'] as const)('%s 按原设置优先使用 QQ 文本，完全不下载', async mode => {
    const { send, config, llm, requests, saveFile } = setup();
    if (mode === 'text') llm.resolveModelInfo.mockResolvedValue({ inputModalities: ['text'] });
    if (mode === 'native-disabled') config.asr.native = false;
    if (mode === 'media-disabled') config.media.enabled = false;
    const message = await send();
    expect(requests).toEqual([]);
    expect(saveFile).not.toHaveBeenCalled();
    expect(message.content).toEqual([{ type: 'text', text: '[Voice message] QQ识别结果' }]);
  });

  it.each(['save-failed', 'too-large', 'no-store', 'no-audio'] as const)('%s 缺少 QQ 文本时只下载一次，在线转写一次', async mode => {
    const { send, llm, requests, saveFile, services } = setup();
    if (mode === 'save-failed') saveFile.mockRejectedValueOnce(new Error('storage unavailable'));
    if (mode === 'too-large') llm.nativeMediaLimits.mockReturnValue({ ...limits, maxBytes: wav.length - 1 });
    if (mode === 'no-store') delete services.attachments;
    if (mode === 'no-audio') llm.resolveModelInfo.mockRejectedValueOnce(new Error('unknown route'));
    const message = await send([{ ...voice, asr_refer_text: undefined }]);
    expect(requests).toEqual([voice.voice_wav_url, asrUrl]);
    expect(message.content).toEqual([{ type: 'text', text: '[Voice message] 在线转写' }]);
    if (mode !== 'save-failed') expect(saveFile).not.toHaveBeenCalled();
  });

  it('混合语音按条回退，保留原序，只有失败的那一条使用 QQ 文本，同一轮只查一次能力', async () => {
    const { send, saveFile, stageNoteRecall, llm, requests } = setup();
    saveFile.mockRejectedValueOnce(new Error('busy'));
    const message = await send([voice, { ...voice, asr_refer_text: '不应出现' }], '请比较');
    expect(llm.resolveModelInfo).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(2);
    expect(message.content[0].text).toBe('请比较\n[Voice message] QQ识别结果\n[语音#2]');
    expect(message.content.filter((b: { type: string }) => b.type === 'file')).toHaveLength(1);
    expect(stageNoteRecall).toHaveBeenCalledWith(message.id, expect.objectContaining({ query: '请比较\nQQ识别结果' }));
  });

  it('伪造的音频不能直传，关闭在线转写后只说明无法读取', async () => {
    const { send, config, fetcher, saveFile } = setup();
    config.asr.enabled = false;
    fetcher.mockResolvedValue(new Response('not audio'));
    const message = await send([{ ...voice, filename: 'fake.mp3', voice_wav_url: '', asr_refer_text: '' }]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(saveFile).not.toHaveBeenCalled();
    expect(message.content[0].text).toContain('未能读取');
    expect(JSON.stringify(message)).not.toContain('sign=');
  });

  it('附件保存时取消，不再调用第三方或提交迟到的消息', async () => {
    const { send, saveFile, controller, requests, agent } = setup();
    saveFile.mockImplementationOnce(async () => { controller.abort(); throw Error('cancelled'); });
    await send([{ ...voice, asr_refer_text: '' }]);
    expect(requests).toEqual([voice.voice_wav_url]);
    expect(agent.followup).not.toHaveBeenCalled();
  });
});
