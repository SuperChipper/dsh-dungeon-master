import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { describe, expect, it, vi } from 'vitest';
import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';
import { ConfigSchema, type ImQQBotConfig } from '../config.ts';
import type { ScopedAgent } from '../features/session-tool-scope.ts';
import { NotesStore } from '../notes/notes-store.ts';
import { NoteMetricsStore } from '../notes/note-metrics.ts';
import type { ReplyTarget } from '../types.ts';
import { createQQBotExtensionBridge, QQBotService, type QQBotSessionRuntime, type QQBotTtsProvider } from './public-service.ts';

function createDeps() {
  const agent = { id: 'agent-1', ctx: { get: () => undefined } };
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
      find: vi.fn((idOrName: string) => (
        idOrName === 'Gemini' || idOrName === '哈基米'
          ? { id: 'Gemini', name: '哈基米', names: ['哈基米', '吉米', '猫猫'], prompt: '你是哈基米' }
          : undefined
      )),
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

  it('修订笔记后本机召回和榜单仅读取，QQ 注入才清除过期自动静音，保留手动静音', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-note-mute-'));
    const ctx = new Context();
    const deps = createDeps();
    const config = ConfigSchema({ cwd: dir, notes: { judge: { enabled: true, muteBelow: 1 } } } as never);
    const notesStore = new NotesStore(dir);
    const noteMetrics = new NoteMetricsStore(join(dir, '.metrics.json'));
    const manager = createSessionManagerHarness({
      config, notesStore, noteMetrics, getEffectiveModel: () => undefined,
      operationRecalls: new Map(), pendingNoteInjections: new Map(),
    });
    const service = new QQBotService(ctx, { manager, config, notesStore, noteMetrics, logger: deps.logger, senders: deps.senders as never });
    const file = '构建.md';
    const heading = '构建步骤';
    try {
      notesStore.save({ file, title: heading, content: '先编译再打包。', triggers: [heading] });
      noteMetrics.recordInjection([{ file, heading, score: 1 }]);
      noteMetrics.recordJudgement([{ file, heading }], [0], { minSamples: 1, muteBelow: 1 }, 1);
      const history = noteMetrics.summary();
      expect(noteMetrics.mutedAt(file, heading)).toBe(1);
      expect((await service.recallLocalNotes(heading))?.text).toContain('先编译再打包');
      expect(manager.noteStats('low', 10)).toContain(heading);
      expect(noteMetrics.summary()).toEqual(history);
      expect(await manager.notesHint(heading, 'c2c', 'peer')).toContain('先编译再打包');
      expect(noteMetrics.mutedAt(file, heading)).toBeUndefined();
      noteMetrics.mute(file, heading, 1);
      expect(await service.recallLocalNotes(heading)).toBeUndefined();
      expect(await manager.notesHint(heading, 'c2c', 'peer')).toBe('');
      expect(noteMetrics.mutedManually(file, heading)).toBe(true);
    } finally {
      await ctx.fiber.dispose();
      noteMetrics.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('formatLocalNotesIndex / recallLocalNotes / formatNotesRecallMessage 仅读共享区与主人私聊区并遵守静音与隔离', async () => {
    const root = new Context();
    const deps = createDeps();
    const notesRoot = mkdtempSync(join(tmpdir(), 'qqbot-svc-notes-'));
    mkdirSync(join(notesRoot, 'chats', 'c2c_owner-1'), { recursive: true });
    mkdirSync(join(notesRoot, 'chats', 'c2c_other-2'), { recursive: true });
    mkdirSync(join(notesRoot, 'chats', 'group_g-1'), { recursive: true });

    writeFileSync(
      join(notesRoot, '共享方法.md'),
      '# 共享构建流程\n\n> 注入：目录 · 何时：发布构建前\n\n先跑 typecheck 再打包。',
      'utf8',
    );
    writeFileSync(
      join(notesRoot, 'chats', 'c2c_owner-1', '主人偏好.md'),
      '# 读者断点审稿法\n\n> 注入：目录 · 何时：审稿文稿时\n\n先找读者第一次会误解的断点。',
      'utf8',
    );
    writeFileSync(
      join(notesRoot, 'chats', 'c2c_owner-1', '技术方案.md'),
      '# 技术方案写法\n\n> 触发词：技术方案\n\n先讲改哪里和改完会怎样。',
      'utf8',
    );
    writeFileSync(
      join(notesRoot, 'chats', 'c2c_other-2', '别人私聊.md'),
      '# 他人秘密\n\n> 注入：目录 · 何时：他人私聊时\n\n绝对不能泄露给本机。',
      'utf8',
    );
    writeFileSync(
      join(notesRoot, 'chats', 'c2c_other-2', '他人方案.md'),
      '# 他人技术方案\n\n> 触发词：技术方案\n\n绝对不能泄露给本机。',
      'utf8',
    );
    writeFileSync(
      join(notesRoot, 'chats', 'group_g-1', '群聊笔记.md'),
      '# 群聊秘密\n\n> 注入：目录 · 何时：群聊时\n\n群私有笔记不应被本机召回。',
      'utf8',
    );
    writeFileSync(
      join(notesRoot, 'chats', 'group_g-1', '群聊方案.md'),
      '# 群聊技术方案\n\n> 触发词：技术方案\n\n群私有笔记不应被本机召回。',
      'utf8',
    );

    const notesStore = new NotesStore(notesRoot);
    const noteMetrics = new NoteMetricsStore(join(notesRoot, '.metrics.json'));
    const service = new QQBotService(root, {
      manager: deps.manager as never,
      senders: deps.senders as never,
      config: { ...deps.config, notes: { enabled: true, root: notesRoot, autoInject: true, injectTopK: 4, injectMaxChars: 800, injectMinCoverage: 0.3 } } as unknown as ImQQBotConfig,
      logger: deps.logger as never,
      notesStore,
      noteMetrics,
    });

    const idxAll = service.formatLocalNotesIndex();
    expect(idxAll).toContain('共享构建流程');
    expect(idxAll).toContain('读者断点审稿法');
    expect(idxAll).not.toContain('他人秘密');
    expect(idxAll).not.toContain('群聊秘密');

    const idxSharedOnly = service.formatLocalNotesIndex({ includeOwnerNotes: false });
    expect(idxSharedOnly).toContain('共享构建流程');
    expect(idxSharedOnly).not.toContain('读者断点审稿法');

    const recall = await service.recallLocalNotes('这个技术方案怎么写');
    expect(recall).toBeDefined();
    expect(recall!.text).toContain('先讲改哪里和改完会怎样');
    expect(recall!.text).not.toContain('绝对不能泄露给本机');
    expect(recall!.text).not.toContain('群私有笔记不应被本机召回');

    const msg = service.formatNotesRecallMessage(recall!.text, recall!.summary);
    expect(msg.source).toMatchObject({ kind: 'qqbot-notes-recall', form: 'notice' });

    // 手动静音后不再被自动召回
    noteMetrics.mute('chats/c2c_owner-1/技术方案.md', '技术方案写法');
    const afterMute = await service.recallLocalNotes('这个技术方案怎么写');
    expect(afterMute?.text ?? '').not.toContain('先讲改哪里和改完会怎样');

    // resolvePersona 与 persona 范围过滤：传 persona 时命中对应人设笔记，不传时不串台
    expect(service.resolvePersona('Gemini', 'c2c')).toEqual({
      id: 'Gemini',
      name: '哈基米',
      names: ['哈基米', '吉米', '猫猫'],
      prompt: '你是哈基米',
    });
    expect(service.resolvePersona('unknown', 'c2c')).toBeUndefined();

    writeFileSync(
      join(notesRoot, '哈基米设定.md'),
      '# 哈基米口癖规则\n\n> 范围：persona=哈基米 · 触发：小笨猫\n\n被叫小笨猫时嘴硬半句。',
      'utf8',
    );
    const notesStoreWithPersona = new NotesStore(notesRoot);
    const serviceWithPersona = new QQBotService(new Context(), {
      manager: deps.manager as never,
      senders: deps.senders as never,
      config: { ...deps.config, notes: { enabled: true, root: notesRoot, autoInject: true, injectTopK: 4, injectMaxChars: 800, injectMinCoverage: 0.3 } } as unknown as ImQQBotConfig,
      logger: deps.logger as never,
      notesStore: notesStoreWithPersona,
      noteMetrics,
    });
    expect(await serviceWithPersona.recallLocalNotes('你是不是小笨猫')).toBeUndefined();
    const personaRecall = await serviceWithPersona.recallLocalNotes('你是不是小笨猫', { persona: 'Gemini' });
    expect(personaRecall?.text).toContain('被叫小笨猫时嘴硬半句');
    noteMetrics.dispose();
  });

  it('暴露通用扩展钩子（registerToolGate/registerGroupTurnHook/registerSilentToolBypass/syncSessionTools/getSessionRuntime）并支持按插件卸载清理', async () => {
    const root = new Context();
    const deps = createDeps();
    const bridge = createQQBotExtensionBridge();
    const runtimeMock = {
      findByAgent: deps.manager.findByAgent,
      getSessionRecord: vi.fn(),
      sessionKey: vi.fn((scope, peerId) => `qqbot:app:${scope}:${peerId}`),
      sessionIdFor: vi.fn(() => 'sid-1'),
      getPersonaSwitchState: vi.fn(() => 'idle' as const),
      isSessionArchived: vi.fn(() => false),
      isCombatAgent: vi.fn(() => false),
      getPersonaId: vi.fn(() => 'dragon'),
      getEffectiveModel: vi.fn(() => ({ provider: 'p', model: 'm' })),
      supportsImageInput: vi.fn(async () => true),
      isPeerBusy: vi.fn(() => false),
      isGroupQueued: vi.fn(() => false),
      listPeerScheduleBindings: vi.fn(() => []),
      resolveScheduleAgent: vi.fn(async (_id, next) => next()),
      silentCapture: {
        armSilentCapture: vi.fn(async () => ({ ok: true, text: 'ok' })),
        clearSilentCapture: vi.fn(),
        isSilentCapturing: vi.fn(() => false),
      },
      onAgentDisposed: (listener: (agent: unknown) => void) => bridge.onAgentDisposed(listener),
    } as unknown as QQBotSessionRuntime;

    const registeredGates = new Map<string, (agent: ScopedAgent) => boolean>();
    const syncSpy = vi.fn();
    const syncAgentSpy = vi.fn();
    bridge.attachToolScope({
      registerToolGate(name, allow) {
        registeredGates.set(name, allow);
        return () => { registeredGates.delete(name); };
      },
      sync: syncSpy,
      syncAgent: syncAgentSpy,
    });

    const service = new QQBotService(root, {
      manager: deps.manager as never,
      senders: deps.senders as never,
      config: deps.config,
      logger: deps.logger as never,
      extensions: bridge,
      runtime: runtimeMock,
    });

    expect(service.getSessionRuntime()).toBe(runtimeMock);

    const onTurn = vi.fn();
    const disposed = vi.fn();
    const disposeGate = service.registerToolGate('ext_tool', (a) => a === deps.agent);
    const onDirectTurn = vi.fn();
    const disposeTurn = service.registerGroupTurnHook({ onTurn, onDirectTurn, isInterruptibleBusy: (p) => p === 'g-busy' });
    const disposeBypass = service.registerSilentToolBypass((a, tool) => a === deps.agent && tool === 'ext_tool');
    const disposeOnDisposed = service.getSessionRuntime().onAgentDisposed(disposed);

    expect(registeredGates.get('ext_tool')?.(deps.agent)).toBe(true);
    expect(registeredGates.get('ext_tool')?.({ ctx: deps.agent.ctx })).toBe(false);
    expect(bridge.groupTurnHooks.isInterruptibleBusy('g-busy')).toBe(true);
    expect(bridge.groupTurnHooks.isInterruptibleBusy('g-other')).toBe(false);
    bridge.groupTurnHooks.onTurn('g-busy');
    expect(onTurn).toHaveBeenCalledWith('g-busy');
    await bridge.groupTurnHooks.onDirectTurn!('direct');
    expect(onDirectTurn).toHaveBeenCalledExactlyOnceWith('direct');
    expect(bridge.isSilentToolAllowed(deps.agent as never, 'ext_tool', {})).toBe(true);
    expect(bridge.isSilentToolAllowed(deps.agent as never, 'other_tool', {})).toBe(false);

    service.syncSessionTools(deps.agent);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    const nonQq = { id: 'non-qq' };
    service.syncSessionTools(nonQq);
    expect(syncAgentSpy).toHaveBeenCalledWith(nonQq);

    bridge.notifyAgentDisposed(deps.agent);
    expect(disposed).toHaveBeenCalledWith(deps.agent);

    disposeGate();
    disposeTurn();
    disposeBypass();
    disposeOnDisposed();

    expect(registeredGates.has('ext_tool')).toBe(false);
    await bridge.groupTurnHooks.onDirectTurn!('direct');
    expect(onDirectTurn).toHaveBeenCalledTimes(1);
    expect(bridge.groupTurnHooks.isInterruptibleBusy('g-busy')).toBe(false);
    expect(bridge.isSilentToolAllowed(deps.agent as never, 'ext_tool', {})).toBe(false);
  });
});
