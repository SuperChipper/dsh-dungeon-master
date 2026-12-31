import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpeakConfig } from '../config.ts';
import type { QQBotSessionInfo, QQBotTtsProvider } from '../gateway/public-service.ts';
import type { ChatScope } from '../types.ts';
import { registerSpeakTool, toSpeechText, type RegisterSpeakToolOptions } from './speak-tool.ts';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

describe('toSpeechText', () => {
  it('代码块整段丢掉，行内 code 只留内容', () => {
    const out = toSpeechText('跑这个 ```bash\nnpm run build\n``` 还有 `git status` 也行');
    expect(out).not.toContain('npm run build');
    expect(out).toContain('git status');
  });

  it('markdown 符号和换行抹平', () => {
    expect(toSpeechText('**重点**来了\n下一行')).toBe('重点 来了，下一行');
  });

  it('链接换成「链接」两个字，md 链接只留标题', () => {
    expect(toSpeechText('看 https://example.com/a 这个')).toBe('看 链接 这个');
    expect(toSpeechText('[文档](https://example.com)')).toBe('文档');
  });

  it('纯代码没有可念的内容', () => {
    expect(toSpeechText('```python\nprint(1)\n```')).toBe('');
  });
});

describe('registerSpeakTool', () => {
  let root: string;
  const execFileMock = vi.mocked(execFile);
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'speak-tool-'));
    vi.stubGlobal('fetch', fetchMock.mockImplementation(async () => new Response(new Uint8Array(2048), {
      status: 200,
      headers: { 'content-type': 'audio/mpeg' },
    })));
    execFileMock.mockImplementation(((_file: string, args: string[], _options: unknown, callback: Function) => {
      writeFileSync(args.at(-1)!, Buffer.alloc(2048));
      callback(null, '', '');
    }) as never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function register(options: {
    bound?: boolean;
    personaId?: string;
    scope?: ChatScope;
    personaVoiceId?: string;
    defaultVoiceId?: string;
    speak?: Partial<SpeakConfig>;
    credentialKeys?: Record<string, string>;
    externalProviders?: QQBotTtsProvider[];
    toolOptions?: RegisterSpeakToolOptions;
  } = {}) {
    type ToolDef = {
      execute(args: unknown, exec: { signal: AbortSignal; agent?: unknown }): Promise<Record<string, unknown>>;
      output: { render(args: unknown, value: unknown): Array<{ type: string; text?: string }> };
    };
    let tool: ToolDef | undefined;
    const ctx = {
      get: (name: string) => {
        if (name === 'tools') return { register: (def: ToolDef) => { tool = def; } };
        if (name === 'credentials' && options.credentialKeys !== undefined) {
          return {
            resolve: async (ref: string) => {
              const value = options.credentialKeys?.[ref];
              return value === undefined ? undefined : { value };
            },
          };
        }
        return undefined;
      },
    };
    const sendVoice = vi.fn(async () => ({ upload: { file_uuid: 'voice-file' }, message: { id: 'voice-message' } }));
    const agent = Object.freeze({ preset: 'unrelated preset' });
    const peerId = 'origin';
    const scope = options.scope ?? 'group';
    const record = {
      sessionKey: `qqbot:app:${scope}:${peerId}`,
      peerId,
      scope,
      agent,
      replyTarget: { scope, targetId: peerId },
    };
    const findByAgent = vi.fn((ref: unknown) => (options.bound && ref === agent ? record : undefined));
    const currentId = vi.fn(() => options.personaId ?? 'default');
    const current = vi.fn(() => (
      options.personaId && options.personaId !== 'default'
        ? { id: options.personaId, name: options.personaId, names: [], prompt: 'p', ...(options.personaVoiceId ? { voiceId: options.personaVoiceId } : {}) }
        : undefined
    ));
    const defaultPersona = vi.fn(() => (
      options.defaultVoiceId ? { id: 'default', name: 'default', names: [], prompt: 'p', voiceId: options.defaultVoiceId } : undefined
    ));
    const resolveSession = (a: unknown): QQBotSessionInfo | undefined => (
      options.bound && a === agent
        ? {
            sessionKey: record.sessionKey,
            scope,
            peerId,
            personaId: options.personaId ?? 'default',
            ...(options.personaVoiceId || options.defaultVoiceId
              ? { personaVoiceId: options.personaId && options.personaId !== 'default' ? options.personaVoiceId : options.defaultVoiceId }
              : {}),
            isOwner: false,
            isAdmin: false,
          }
        : undefined
    );
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const config = {
      cwd: root,
      tmpDir: root,
      speak: {
        enabled: true,
        voice: 'zh-CN-XiaoyiNeural',
        rate: '+8%',
        maxChars: 1500,
        command: '',
        ...options.speak,
      },
    };

    registerSpeakTool(
      ctx as never,
      { sendVoice },
      { findByAgent, personaStore: { currentId, current, defaultPersona, list: () => [current()].filter(Boolean) }, ffmpegPath: 'ffmpeg' } as never,
      config as never,
      logger as never,
      {
        envFiles: [],
        getExternalProviders: () => options.externalProviders ?? [],
        resolveSession,
        ...options.toolOptions,
      },
    );

    return {
      tool: tool!,
      agent,
      sendVoice,
      logger,
      exec: (args: unknown, boundAgent: unknown = options.bound ? agent : undefined) =>
        tool!.execute(args, { signal: new AbortController().signal, agent: boundAgent }),
    };
  }

  it('默认 edge 模式调用 edge-tts 并发送语音泡，同时触发 onSent 回调', async () => {
    const onSent = vi.fn();
    const h = register({ bound: true, toolOptions: { onSent } });
    const res = await h.exec({ text: '大家好，我是肥鱼！' });

    expect(res).toMatchObject({
      backend: 'edge-tts',
      voice: 'zh-CN-XiaoyiNeural',
      target: 'group:origin',
      fileUuid: 'voice-file',
      messageId: 'voice-message',
    });
    expect(h.sendVoice).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledWith(
      { scope: 'group', targetId: 'origin' },
      '大家好，我是肥鱼！',
      expect.objectContaining({ upload: { file_uuid: 'voice-file' } }),
    );
  });

  it('校验 text / maxChars / role / style 参数边界', async () => {
    const h = register({ bound: true, speak: { maxChars: 10 } });
    await expect(h.exec({ text: '   ' })).rejects.toThrow('不能为空');
    await expect(h.exec({ text: '```js\n1\n```' })).rejects.toThrow('没有可朗读的内容');
    await expect(h.exec({ text: '一二三四五六七八九十超长' })).rejects.toThrow('超过上限 10 字');
    await expect(h.exec({ text: '你好', role: 'dragon' })).rejects.toThrow('请省略 `role`');
    await expect(h.exec({ text: '你好', style: '   ' })).rejects.toThrow('单行语气描述');
    await expect(h.exec({ text: '你好', style: '第一行\n第二行' })).rejects.toThrow('不能包含换行符');
    await expect(h.exec({ text: '你好', style: '气'.repeat(201) })).rejects.toThrow('最多 200');
  });

  it('mode=openai 按人设映射请求 /audio/speech，支持 credentials 凭证与 wav 转 mp3', async () => {
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(1024), {
      status: 200,
      headers: { 'content-type': 'audio/wav' },
    }));
    const h = register({
      bound: true,
      personaId: 'white-dragon',
      credentialKeys: { MY_TTS_KEY: 'sk-cred-123' },
      speak: {
        mode: 'openai',
        endpoint: 'https://tts.example.com/v1',
        apiKeyEnv: 'MY_TTS_KEY',
        model: 'FunAudioLLM/CosyVoice2-0.5B',
        roleVoices: { 'white-dragon': 'voice-dragon' },
        speed: 1.15,
      },
    });

    const res = await h.exec({ text: '霜息准备就绪' });
    expect(res).toMatchObject({ backend: 'openai', voice: 'openai:voice-dragon' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://tts.example.com/v1/audio/speech');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-cred-123');
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'FunAudioLLM/CosyVoice2-0.5B',
      input: '霜息准备就绪',
      voice: 'voice-dragon',
      response_format: 'mp3',
      speed: 1.15,
    });
    // audio/wav 经 ffmpeg 转码
    expect(execFileMock).toHaveBeenCalledWith(
      'ffmpeg',
      expect.arrayContaining(['-codec:a', 'libmp3lame']),
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('mode=webhook 发送 tts/v1 协议头与上下文，支持 200 二进制音频与 X-TTS-Provider 标签', async () => {
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(1024), {
      status: 200,
      headers: { 'content-type': 'audio/mpeg', 'x-tts-provider': 'custom-gsv' },
    }));
    const h = register({
      bound: true,
      personaId: 'feiyu',
      personaVoiceId: 'v-feiyu-md',
      speak: {
        roleVoices: { feiyu: 'old-role-mapping' },
        mode: 'webhook',
        endpoint: 'http://127.0.0.1:8765/tts',
        apiKey: 'wh-secret',
        speed: 1.05,
      },
    });

    const res = await h.exec({ text: '喂——听见没有！', lang: 'zh', style: '放开嗓子喊出来' });
    expect(res).toMatchObject({ backend: 'webhook', voice: 'custom-gsv' });
    expect(execFileMock).not.toHaveBeenCalled();

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:8765/tts');
    const headers = init?.headers as Record<string, string>;
    expect(headers['X-QQBot-Protocol']).toBe('tts/v1');
    expect(headers.Authorization).toBe('Bearer wh-secret');
    expect(JSON.parse(String(init?.body))).toEqual({
      text: '喂——听见没有！',
      personaId: 'feiyu',
      voice: 'v-feiyu-md',
      lang: 'zh',
      style: '放开嗓子喊出来',
      rate: '+8%',
      speed: 1.05,
      context: { scope: 'group', peerId: 'origin' },
    });
  });

  it('mode=webhook 返回 204 跳过或 JSON 时按 fallbackToEdge 决定回退或报错', async () => {
    // 204 跳过 + fallbackToEdge=true → 退回 edge-tts
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const h1 = register({
      bound: true,
      speak: { mode: 'webhook', endpoint: 'http://127.0.0.1:8765/tts', fallbackToEdge: true },
    });
    const r1 = await h1.exec({ text: '回退测试' });
    expect(r1).toMatchObject({ backend: 'edge-tts', voice: 'zh-CN-XiaoyiNeural' });

    // 返回 JSON 路径 → 拒绝（安全边界：禁止 localPath），且 fallbackToEdge=false 直接报错
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ localPath: '/etc/passwd' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const h2 = register({
      bound: true,
      speak: { mode: 'webhook', endpoint: 'http://127.0.0.1:8765/tts', fallbackToEdge: false },
    });
    await expect(h2.exec({ text: '禁止路径' })).rejects.toThrow('不支持返回 JSON 路径');
  });

  it('外部 Cordis TTS Provider 优先级高于内置模式，支持跳过、报错回退与 localPath 输出', async () => {
    const extAudioPath = join(root, 'ext-voice.mp3');
    writeFileSync(extAudioPath, Buffer.alloc(1024));
    const order: string[] = [];

    const skipProvider: QQBotTtsProvider = {
      id: 'skip-first',
      priority: 200,
      synthesize: async () => {
        order.push('skip-first');
        return undefined;
      },
    };
    const failProvider: QQBotTtsProvider = {
      id: 'fail-second',
      priority: 150,
      synthesize: async () => {
        order.push('fail-second');
        throw new Error('upstream 503');
      },
    };
    const winProvider: QQBotTtsProvider = {
      id: 'local-third',
      priority: 100,
      synthesize: async (req) => {
        order.push(`local-third:${req.personaId}`);
        return { localPath: extAudioPath, format: 'mp3', label: 'elevenlabs:feiyu' };
      },
    };

    const h = register({
      bound: true,
      personaId: 'feiyu',
      speak: { mode: 'openai', endpoint: 'https://unused.example/v1' },
      externalProviders: [skipProvider, failProvider, winProvider],
    });
    const res = await h.exec({ text: '外部插件优先' });

    expect(order).toEqual(['skip-first', 'fail-second', 'local-third:feiyu']);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res).toMatchObject({ backend: 'local-third', voice: 'elevenlabs:feiyu' });
    // 外部插件返回的 localPath 属于外部，不应被 qqbot_speak 误删
    expect(existsSync(extAudioPath)).toBe(true);
    expect(h.tool.output.render({}, res)[0]!.text).toContain('local-third（elevenlabs:feiyu）');
  });

  it.each(['c2c','group'])('Web 指定人设时按 %s 目标解析文档音色，返回结果不回显音色值', async (scope) => {
    const synth = vi.fn(async () => ({ audio: Buffer.alloc(1024), format: 'mp3' as const }));
    const h = register({ bound: false, personaId: 'Demo', personaVoiceId: 'deepseek:synthetic',
      externalProviders: [{ id: 'demo', synthesize: synth }] });
    const res = await h.exec({ text: '合成回归', role: 'demo', target: scope + ':test' }, undefined);
    expect(synth).toHaveBeenCalledWith(expect.objectContaining({ personaVoiceId: 'deepseek:synthetic' }));
    expect(JSON.stringify(res)).not.toContain('synthetic');
  });
  it.each([
    ['persona-demo', 'manual', 'manual'],
    ['  ', undefined, 'role-mapping'],
    ['persona-demo', undefined, 'demo'],
  ])('外部 TTS 无标签，按实际选用的音色回显（人设 %s，指定 %s）', async (personaVoiceId, voice, expected) => {
    const synthesize = vi.fn(async () => ({ audio: Buffer.alloc(1024), format: 'mp3' as const }));
    const h = register({ bound: true, personaId: 'demo', personaVoiceId,
      speak: { roleVoices: { demo: 'role-mapping' } }, externalProviders: [{ id: 'ext', synthesize }] });
    const result = await h.exec({ text: '音色检查', voice });
    expect(synthesize).toHaveBeenCalledWith(expect.objectContaining({ voice: voice || personaVoiceId?.trim() || 'role-mapping' }));
    expect(result.voice).toBe(expected);
  });

  it('非 QQ 会话允许传 role + target 调用外部 Provider', async () => {
    const synth = vi.fn(async () => ({ audio: Buffer.alloc(1024), format: 'mp3' as const, label: 'role-ok' }));
    const h = register({
      bound: false,
      externalProviders: [{ id: 'ext', synthesize: synth }],
    });
    const res = await h.exec({ text: '来自 Web 的测试', role: 'feiyu', target: 'c2c:user-1' }, undefined);
    expect(res).toMatchObject({ backend: 'ext', voice: 'role-ok', target: 'c2c:user-1' });
    expect(synth).toHaveBeenCalledWith(expect.objectContaining({
      personaId: 'feiyu',
      role: 'feiyu',
    }));
  });
});
