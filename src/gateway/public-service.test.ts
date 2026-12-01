import { Context } from '@deepseek-ai/cordis';
import { describe, expect, it, vi } from 'vitest';
import type { ImQQBotConfig } from '../config.ts';
import type { ReplyTarget } from '../types.ts';
import { QQBotService, type QQBotTtsProvider } from './public-service.ts';

function createDeps() {
  const agent = { id: 'agent-1' };
  const record = {
    sessionKey: 'qqbot:app:c2c:owner-1',
    scope: 'c2c' as const,
    peerId: 'owner-1',
    replyTarget: { scope: 'c2c', targetId: 'owner-1', msgId: 'msg-1', receivedAt: Date.now() } satisfies ReplyTarget,
  };
  const manager = {
    findByAgent: vi.fn((a: unknown) => (a === agent ? record : undefined)),
    personaStore: {
      currentId: vi.fn(() => 'dragon'),
      current: vi.fn(() => ({ id: 'dragon', name: '肥龙', names: [], prompt: 'p', voiceId: 'v-dragon' })),
      defaultPersona: vi.fn(() => ({ id: 'default', name: '肥鱼', names: [], prompt: 'p', voiceId: 'v-default' })),
    },
  };
  const rememberMediaCb = vi.fn();
  const senders = {
    sender: { sendMarkdown: vi.fn(async () => ({ id: 'txt-1' })) },
    mediaSender: {
      sendImage: vi.fn(async () => ({ upload: { file_uuid: 'img-u' }, message: { id: 'img-m' } })),
      sendVideo: vi.fn(async () => ({ upload: { file_uuid: 'vid-u' }, message: { id: 'vid-m' } })),
      sendFile: vi.fn(async () => ({ upload: { file_uuid: 'file-u' }, message: { id: 'file-m' } })),
    },
    rawSendVoice: vi.fn(async () => ({ upload: { file_uuid: 'voc-u' }, message: { id: 'voc-m' } })),
    rememberMedia: vi.fn(() => rememberMediaCb),
  };
  const config = {
    ownerOpenid: 'owner-1',
    adminOpenids: ['admin-1'],
    cwd: 'C:/workspace',
  } as unknown as ImQQBotConfig;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { agent, record, manager, senders, rememberMediaCb, config, logger };
}

describe('QQBotService (ctx.qqbot)', () => {
  it('通过 Cordis Service 暴露 ctx.qqbot，支持伴生插件 inject = ["qqbot"] 挂载与自动注销', async () => {
    const root = new Context();
    const deps = createDeps();
    let mountedService: QQBotService | undefined;

    // 即使伴生插件先于 im-qqbot 注册，inject=['qqbot'] 也会在 QQBotService 提供后自动生效
    const companion = root.plugin({
      name: 'companion-test',
      inject: ['qqbot'],
      apply(ctx) {
        mountedService = ctx.qqbot;
        ctx.effect(() => ctx.qqbot.registerTtsProvider({
          id: 'companion-tts',
          priority: 120,
          synthesize: async () => undefined,
        }));
      },
    });
    expect(mountedService).toBeUndefined();

    const providerFiber = root.plugin((ctx) => {
      new QQBotService(ctx, {
        manager: deps.manager as never,
        senders: deps.senders as never,
        config: deps.config,
        logger: deps.logger as never,
        paths: { mediaDir: '/m', tmpDir: '/t', cwd: '/w' },
      });
    });

    await providerFiber.await();
    await companion.await();

    expect(mountedService).toBeInstanceOf(QQBotService);
    expect(mountedService?.paths).toEqual({ mediaDir: '/m', tmpDir: '/t', cwd: '/w' });
    expect(mountedService?.listTtsProviders()).toEqual([{ id: 'companion-tts', priority: 120 }]);

    // 卸载伴生插件后 effect 自动清理注册的 TTS Provider
    await companion.dispose();
    expect(mountedService?.listTtsProviders()).toEqual([]);

    // 卸载提供者后 ctx.qqbot 自动撤销
    await providerFiber.dispose();
    expect(root.get('qqbot')).toBeUndefined();
  });

  it('resolveSession 返回只读会话与人设/权限信息，未知 agent 返回 undefined', () => {
    const root = new Context();
    const deps = createDeps();
    const service = new QQBotService(root, {
      manager: deps.manager as never,
      senders: deps.senders as never,
      config: deps.config,
      logger: deps.logger as never,
    });

    expect(service.resolveSession(undefined)).toBeUndefined();
    expect(service.resolveSession({ id: 'other' })).toBeUndefined();
    expect(service.resolveSession(deps.agent)).toEqual({
      sessionKey: 'qqbot:app:c2c:owner-1',
      scope: 'c2c',
      peerId: 'owner-1',
      personaId: 'dragon',
      personaVoiceId: 'v-dragon',
      isOwner: true,
      isAdmin: true,
    });
  });

  it('registerTtsProvider 按优先级降序、同优先级按注册顺序排列，同名覆盖且旧 disposer 幂等不误删新项', () => {
    const root = new Context();
    const deps = createDeps();
    const service = new QQBotService(root, {
      manager: deps.manager as never,
      senders: deps.senders as never,
      config: deps.config,
      logger: deps.logger as never,
    });

    expect(() => service.registerTtsProvider({ id: ' ', synthesize: async () => undefined })).toThrow('非空 id');

    const pLow: QQBotTtsProvider = { id: 'low', priority: 20, synthesize: async () => undefined };
    const pDefaultA: QQBotTtsProvider = { id: 'a', synthesize: async () => undefined };
    const pDefaultB: QQBotTtsProvider = { id: 'b', synthesize: async () => undefined };
    const pHigh: QQBotTtsProvider = { id: 'high', priority: 200, synthesize: async () => undefined };

    const disposeA1 = service.registerTtsProvider(pDefaultA);
    service.registerTtsProvider(pLow);
    service.registerTtsProvider(pHigh);
    service.registerTtsProvider(pDefaultB);

    expect(service.listTtsProviders()).toEqual([
      { id: 'high', priority: 200 },
      { id: 'a', priority: 100 },
      { id: 'b', priority: 100 },
      { id: 'low', priority: 20 },
    ]);

    // 同名覆盖后，调用旧 disposer 不应删掉新注册项
    const disposeA2 = service.registerTtsProvider({ id: 'a', priority: 150, synthesize: async () => undefined });
    disposeA1();
    expect(service.listTtsProviders().map((p) => p.id)).toEqual(['high', 'a', 'b', 'low']);
    disposeA2();
    expect(service.listTtsProviders().map((p) => p.id)).toEqual(['high', 'b', 'low']);
  });

  it('sendVoice/sendImage/sendVideo/sendFile/sendText 支持 agent、显式 { scope, peerId } 与字符串目标', async () => {
    const root = new Context();
    const deps = createDeps();
    const service = new QQBotService(root, {
      manager: deps.manager as never,
      senders: deps.senders as never,
      config: deps.config,
      logger: deps.logger as never,
    });

    await expect(service.sendVoice(deps.agent, '/tmp/a.mp3', { spokenText: 'hello' })).resolves.toEqual({
      fileUuid: 'voc-u',
      messageId: 'voc-m',
    });
    expect(deps.senders.rawSendVoice).toHaveBeenCalledWith(deps.record.replyTarget, { localPath: '/tmp/a.mp3' });
    expect(deps.senders.rememberMedia).toHaveBeenCalledWith(deps.record.replyTarget, '语音', 'hello');
    expect(deps.rememberMediaCb).toHaveBeenCalledTimes(1);

    await expect(service.sendVideo({ scope: 'group', peerId: 'g-async' }, '/tmp/mv.mp4', { caption: '唱好了' })).resolves.toEqual({
      fileUuid: 'vid-u',
      messageId: 'vid-m',
    });
    expect(deps.senders.mediaSender.sendVideo).toHaveBeenCalledWith(
      { scope: 'group', targetId: 'g-async' },
      { localPath: '/tmp/mv.mp4' },
      { content: '唱好了' },
    );

    await expect(service.sendFile('c2c:u-9', '/tmp/song.mp3', { fileName: 'song.mp3', caption: '音频' })).resolves.toEqual({
      fileUuid: 'file-u',
      messageId: 'file-m',
    });
    expect(deps.senders.mediaSender.sendFile).toHaveBeenCalledWith(
      { scope: 'c2c', targetId: 'u-9' },
      { localPath: '/tmp/song.mp3' },
      { fileName: 'song.mp3', content: '音频' },
    );

    await expect(service.sendImage('group:g-1', '/tmp/p.png')).resolves.toEqual({ fileUuid: 'img-u', messageId: 'img-m' });
    await service.sendText({ scope: 'c2c', peerId: 'u-1' }, 'done');
    expect(deps.senders.sender.sendMarkdown).toHaveBeenCalledWith({ scope: 'c2c', targetId: 'u-1' }, 'done');

    await expect(service.sendText('invalid-target', 'hi')).rejects.toThrow('无效的发送目标字符串');
    await expect(service.sendText({ id: 'unknown-agent' }, 'hi')).rejects.toThrow('无法从该 agent 解析 QQ 会话');
  });
});
