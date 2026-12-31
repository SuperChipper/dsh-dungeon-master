import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { IMAGE_GEN_DEFAULTS, type ImQQBotConfig } from '../../config.ts';
import type { DshAgent, SessionRecord } from '../../session/index.ts';
import { createSessionManagerHarness } from '../../../tests/session-manager-harness.ts';
import { createToolHost } from '../../gateway/tool-host.ts';
import {
  canUseImageGen,
  IMAGE_GEN_TOOL_NAME,
  registerImageGenTool,
  validateImageGenSize,
} from './image-gen-tool.ts';
import { registerSendFileTool } from '../../media/send-file-tool.ts';
import { createToolGuard, hasFullToolAccess } from '../../shared/tool-guard.ts';
import { computeSessionDeniedTools } from '../../features/session-tool-scope.ts';
import { resolveTmpDir } from '../../media/tmp-dir.ts';
import { nodeHostResolver } from '../../transport/attachment.ts';

const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 2)]);

interface RegisteredTool {
  name: string;
  parameters: { properties: Record<string, unknown> };
  output: { schema: { properties: Record<string, unknown> }; render(args: unknown, value: unknown): Array<{ type: string; text: string }> };
  execute(args: unknown, exec: { signal: AbortSignal; agent?: unknown }): Promise<Record<string, unknown>>;
}

const dirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'imagegen-test-'));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function setup(options: {
  imageGen?: Partial<ImQQBotConfig['imageGen']>;
  fullAccess?: boolean;
  caller?: SessionRecord;
  credentialValue?: string;
} = {}) {
  const workDir = makeTmp();
  const config = {
    cwd: workDir,
    tmpDir: '',
    sendFile: { restrictPaths: true, extraRoots: [] },
    ownerOpenid: 'OWNER',
    fileAccess: { sensitivePaths: [join(workDir, 'secrets')] },
    toolAccess: { enabled: true, fullAccessGroups: [], fullAccessUsers: [], readRoots: [] },
    imageGen: {
      ...IMAGE_GEN_DEFAULTS,
      enabled: true,
      apiKey: 'sk-img-test',
      ...options.imageGen,
    },
  } as unknown as ImQQBotConfig;

  let registered: RegisteredTool | undefined;
  const ctx = {
    get: (name: string) => {
      if (name === 'tools') return { register: (def: RegisteredTool) => { registered = def; } };
      if (name === 'credentials') {
        return {
          resolve: async () => options.credentialValue === undefined ? undefined : { value: options.credentialValue },
        };
      }
      return undefined;
    },
  } as unknown as Context;

  const agent = {} as DshAgent;
  const manager = createSessionManagerHarness({
    config,
    toolAccess: { isFullAccess: () => options.fullAccess ?? true },
    findByAgent: (a: unknown) => (a === agent ? options.caller : undefined),
  });

  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  registerImageGenTool(ctx, createToolHost(config, manager).host, config, logger);
  return { workDir, config, tool: registered!, agent, manager, logger };
}

describe('validateImageGenSize', () => {
  it('接受 auto 与 256..3840 内的 16 倍数宽高', () => {
    expect(validateImageGenSize('auto')).toEqual({ ok: true, normalized: 'auto' });
    expect(validateImageGenSize('AUTO')).toEqual({ ok: true, normalized: 'auto' });
    expect(validateImageGenSize('1024x1024')).toEqual({ ok: true, normalized: '1024x1024' });
    expect(validateImageGenSize('1536x864')).toEqual({ ok: true, normalized: '1536x864' });
    expect(validateImageGenSize('3840x1280')).toEqual({ ok: true, normalized: '3840x1280' });
  });

  it('拒绝非 16 倍数、越界和比例失衡尺寸', () => {
    expect(validateImageGenSize('500x500').ok).toBe(false);
    expect(validateImageGenSize('128x128').ok).toBe(false);
    expect(validateImageGenSize('4096x1024').ok).toBe(false);
    expect(validateImageGenSize('3072x512').ok).toBe(false);
    expect(validateImageGenSize('wide').ok).toBe(false);
  });
});

describe('canUseImageGen', () => {
  const cfg = { imageGen: { ...IMAGE_GEN_DEFAULTS, enabled: true, allowAllGroups: false, allowedGroups: ['G_OK'] } };

  it('仅放行本机会话、完全权限会话、allowedGroups 或 allowAllGroups', () => {
    expect(canUseImageGen(undefined, cfg)).toBe(true);
    expect(canUseImageGen({ scope: 'c2c', peerId: 'OWNER' }, cfg, () => true)).toBe(true);
    expect(canUseImageGen({ scope: 'c2c', peerId: 'STRANGER' }, cfg, () => false)).toBe(false);
    expect(canUseImageGen({ scope: 'group', peerId: 'G_NO' }, cfg, () => false)).toBe(false);
    expect(canUseImageGen({ scope: 'group', peerId: 'G_OK' }, cfg, () => false)).toBe(true);
    expect(canUseImageGen({ scope: 'group', peerId: 'G_ANY' }, { imageGen: { ...cfg.imageGen, allowAllGroups: true } }, () => false)).toBe(true);
  });
});

describe('qqbot_image_gen', () => {
  it('生成 GIF：不指定帧参数时交给上游决定，原样存盘', async () => {
    const gif = readFileSync(new URL('../../media/fixtures/animated-two-frames.gif', import.meta.url));
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ data: [{ b64_json: gif.toString('base64') }] }));
    vi.stubGlobal('fetch', fetchMock);
    const { tool } = setup();
    const out = await tool.execute({
      prompt: 'loop', output_format: 'gif',
    }, { signal: new AbortController().signal });
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(body).toMatchObject({ output_format: 'gif', size: 'auto' });
    expect(body).not.toHaveProperty('frame_count');
    expect(body).not.toHaveProperty('frame_duration_ms');
    expect(out.files).toEqual([expect.stringMatching(/.gif$/)]);
    expect(readFileSync((out.files as string[])[0]!)).toEqual(gif);
  });

  it.each([false, true])('GIF 帧数和时长透传（参考图=%s）', async (edit) => {
    const gif = readFileSync(new URL('../../media/fixtures/animated-two-frames.gif', import.meta.url));
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ data: [{ b64_json: gif.toString('base64') }] }));
    vi.stubGlobal('fetch', fetchMock);
    const { tool, workDir } = setup();
    const ref = join(workDir, 'ref.png');
    writeFileSync(ref, PNG_BYTES);
    await tool.execute({
      prompt: 'blink', images: edit ? [ref] : [], size: '256x256',
      output_format: 'gif', frame_count: 2, frame_duration_ms: 80,
    }, { signal: new AbortController().signal });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url.endsWith(edit ? '/images/edits' : '/images/generations')).toBe(true);
    if (edit) {
      const form = init.body as FormData;
      expect(form.get('output_format')).toBe('gif');
      expect(form.get('frame_count')).toBe('2');
      expect(form.get('frame_duration_ms')).toBe('80');
      expect(form.get('size')).toBe('256x256');
    } else {
      expect(JSON.parse(init.body as string)).toMatchObject({
        output_format: 'gif', frame_count: 2, frame_duration_ms: 80, size: '256x256',
      });
    }
  });

  it.each([
    { output_format: 'gif', frame_count: 1 }, { output_format: 'gif', frame_count: 17 },
    { output_format: 'gif', frame_count: 2.5 }, { output_format: 'gif', frame_duration_ms: 19 },
    { output_format: 'png', frame_count: 2 }, { frame_duration_ms: 80 },
  ])('请求前拦截无效动画参数 %j', async (args) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(setup().tool.execute({ prompt: 'loop', ...args }, { signal: new AbortController().signal }))
      .rejects.toThrow(/frame_count|frame_duration_ms/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['PNG', PNG_BYTES.toString('base64')],
    ['单帧 GIF', 'R0lGODlhAQABAIAAAExpcf8AACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFCgAAACwAAAAAAQABAAACAkwBADs='],
  ])('请求动图却返回%s 时拒绝无效结果', async (_kind, b64_json) => {
    vi.stubGlobal('fetch', async () => Response.json({ data: [{ b64_json }] }));
    const { tool } = setup();
    await expect(tool.execute({
      prompt: 'loop', output_format: 'gif',
    }, { signal: new AbortController().signal })).rejects.toThrow(/多帧 GIF/);
  });

  it('文生图默认用 gpt-image-2.6-sunburst，支持 variant=standard、complexity 和 transparent 纠偏', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ data: [{ b64_json: PNG_BYTES.toString('base64'), revised_prompt: 'refined' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const { tool, workDir } = setup();
    expect(tool.name).toBe(IMAGE_GEN_TOOL_NAME);

    const out1 = await tool.execute({
      prompt: 'chibi dragon mascot',
      background: 'transparent',
      output_format: 'jpeg',
      complexity: 'high',
      size: '1536x864',
      quality: 'xhigh',
    }, { signal: new AbortController().signal });

    const [url1, init1] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url1).toBe('https://api.openai.com/v1/images/generations');
    const body1 = JSON.parse(init1.body as string);
    expect(body1).toEqual({
      model: 'gpt-image-2.6-sunburst',
      prompt: 'chibi dragon mascot',
      n: 1,
      size: '1536x864',
      quality: 'xhigh',
      background: 'transparent',
      output_format: 'png',
      complexity: 'high',
    });
    const files1 = out1.files as string[];
    expect(files1).toHaveLength(1);
    expect(files1[0]).toContain(join(workDir, 'tmp', 'imagegen'));
    expect(existsSync(files1[0]!)).toBe(true);
    expect(readFileSync(files1[0]!)).toEqual(PNG_BYTES);
    expect(out1).not.toHaveProperty('sent');
    expect(out1).not.toHaveProperty('target');

    // variant=standard 不传空 complexity
    await tool.execute({
      prompt: 'sketch',
      variant: 'standard',
    }, { signal: new AbortController().signal });
    const body2 = JSON.parse((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body as string);
    expect(body2.model).toBe('gpt-image-2.6');
    expect('complexity' in body2).toBe(false);
  });

  it('参考图编辑：单图传 image + mask，多图传 image[]，兼容同源 url 回落下载', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith('/images/edits')) {
        return new Response(
          JSON.stringify({ data: [{ url: 'https://relay.example.com/files/result.png' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(PNG_BYTES, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { tool, workDir } = setup({ imageGen: { baseUrl: 'https://relay.example.com/v1/' } });
    const ref1 = join(workDir, 'ref1.jpg');
    const ref2 = join(workDir, 'ref2.png');
    const mask = join(workDir, 'mask.png');
    writeFileSync(ref1, JPEG_BYTES);
    writeFileSync(ref2, PNG_BYTES);
    writeFileSync(mask, PNG_BYTES);

    // 单图 + mask → 字段名为 image + mask
    const singleOut = await tool.execute({
      prompt: 'replace background',
      images: [ref1],
      mask,
    }, { signal: new AbortController().signal });
    const [editUrl1, editInit1] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(editUrl1).toBe('https://relay.example.com/v1/images/edits');
    const form1 = editInit1.body as FormData;
    expect(form1.getAll('image')).toHaveLength(1);
    expect(form1.getAll('image[]')).toHaveLength(0);
    expect(form1.get('mask')).toBeTruthy();
    expect(existsSync((singleOut.files as string[])[0]!)).toBe(true);

    // 多图 → 字段名为 image[]，不传 mask
    await tool.execute({
      prompt: 'combine character and pose',
      images: [ref1, ref2],
    }, { signal: new AbortController().signal });
    const form2 = (fetchMock.mock.calls[2] as unknown as [string, RequestInit])[1].body as FormData;
    expect(form2.getAll('image[]')).toHaveLength(2);
    expect(form2.getAll('image')).toHaveLength(0);

    // 多图带 mask 被拒
    await expect(tool.execute({
      prompt: 'invalid',
      images: [ref1, ref2],
      mask,
    }, { signal: new AbortController().signal })).rejects.toThrow(/mask/);
  });

  it('受限群不需要终端权限即可生成，独立发回当前群；拒绝未授权群、越界文件和跨群投递', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ data: [{ b64_json: PNG_BYTES.toString('base64') }] }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const deniedRecord = { scope: 'group', peerId: 'G_DENY', replyTarget: { scope: 'group', targetId: 'G_DENY', msgId: '1', receivedAt: Date.now() } } as unknown as SessionRecord;
    const deniedSetup = setup({ fullAccess: false, caller: deniedRecord, imageGen: { allowedGroups: ['G_ALLOW'] } });
    await expect(deniedSetup.tool.execute({ prompt: 'hi' }, { signal: new AbortController().signal, agent: deniedSetup.agent }))
      .rejects.toThrow(/未开通生图权限/);
    expect(fetchMock).not.toHaveBeenCalled();

    const allowedRecord = { scope: 'group', peerId: 'G_ALLOW', replyTarget: { scope: 'group', targetId: 'G_ALLOW', msgId: '2', receivedAt: Date.now() } } as unknown as SessionRecord;
    const allowedSetup = setup({ fullAccess: false, caller: allowedRecord, imageGen: { allowedGroups: ['G_ALLOW'] } });

    const { tool, config, manager, logger, agent, workDir } = allowedSetup;
    const exec = { agent, signal: new AbortController().signal };
    const isFullAccess = (s: SessionRecord) => hasFullToolAccess(s, config);
    const denied = computeSessionDeniedTools(allowedRecord, config, s => hasFullToolAccess(s, config));
    expect(denied).toContain('pwsh');
    expect(denied).not.toContain('qqbot_send_file');
    expect(denied).not.toContain('qqbot_image_gen');
    const guard = createToolGuard({ config, cwd: workDir, roots: [resolveTmpDir(config)],
      findSession: () => allowedRecord, isFullAccess: s => hasFullToolAccess(s, config) });
    expect(isFullAccess(allowedRecord)).toBe(false);
    expect(guard({ agent, name: 'pwsh', arguments: {} })).toBeTruthy();
    const generated = await tool.execute({ prompt: 'hi', send: false }, exec);
    const args = { file_path: (generated.files as string[])[0] };
    expect(guard({ agent, name: 'qqbot_send_file', arguments: args })).toBeUndefined();
    expect(guard({ agent, name: 'qqbot_send_file', arguments: { file_path: join(workDir, 'other.png') } })).toBeTruthy();
    let send!: RegisteredTool;
    const ctx = { get: () => ({ register: (d: RegisteredTool) => { send = d; } }) } as unknown as Context;
    const sendImage = vi.fn(async () => ({ upload: { file_uuid: 'u' }, message: { id: 'm' } }));
    registerSendFileTool(ctx, { sendImage, sendFile: vi.fn(), sendVoice: vi.fn(), sendVideo: vi.fn() }, manager, config, logger);
    await expect(send.execute({ ...args, target: 'group:other' }, exec)).rejects.toThrow(/当前会话/);
    await expect(send.execute(args, exec)).resolves.toMatchObject({ status: 'sent', target: 'group:G_ALLOW' });
    expect(sendImage).toHaveBeenCalledTimes(1);
    expect(sendImage).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'G_ALLOW' }),
      { localPath: args.file_path }, undefined, exec.signal);
  });

  it('不再声明发送参数，旧直发请求在计费前退出', async () => {
    const { tool } = setup();
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    for (const prop of ['send', 'target', 'caption']) expect(tool.parameters.properties).not.toHaveProperty(prop);
    for (const prop of ['sent', 'target']) expect(tool.output.schema.properties).not.toHaveProperty(prop);
    for (const legacy of [{ send: true }, { caption: '旧调用' }, { target: 'group:g' }]) {
      await expect(tool.execute({ prompt: 'hi', ...legacy }, { signal: new AbortController().signal }))
        .rejects.toThrow(/qqbot_send_file/);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('同一毫秒两个请求并发下载同格式图片时，各自保留文件和内容', async () => {
    const { tool } = setup({ imageGen: { baseUrl: 'https://relay.example.com/v1' } });
    const pending: Array<() => void> = [];
    const images = [PNG_BYTES, Buffer.concat([PNG_BYTES, Buffer.from([2])])];
    vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
      if (String(url).endsWith('/images/generations')) {
        const { prompt } = JSON.parse(String(init.body));
        return Response.json({ data: [{ url: 'https://relay.example.com/' + prompt + '.png' }] });
      }
      // 确认两个请求均已分配文件序号，才让下载返回。
      await new Promise<void>((resolve) => {
        pending.push(resolve);
        if (pending.length === 2) pending.forEach(done => done());
      });
      return new Response(images[String(url).endsWith('/0.png') ? 0 : 1]);
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    try {
      const results = await Promise.all(images.map((_, i) =>
        tool.execute({ prompt: String(i) }, { signal: new AbortController().signal })));
      const paths = results.map(r => (r.files as string[])[0]!);
      expect(new Set(paths).size).toBe(2);
      expect(paths.map(file => readFileSync(file))).toEqual(images);
    } finally {
      clock.mockRestore();
    }
  });

  it('b64_json 按解码后的 50MB 上限检查，超限项不影响同批其他图片', async () => {
    const { tool } = setup();
    const oversized = 'AAAA'.repeat(Math.ceil((50 * 1024 * 1024 + 1) / 3));
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ data: [{ b64_json: oversized }, { b64_json: PNG_BYTES.toString('base64') }] }),
    }));
    const result = await tool.execute({ prompt: 'batch', n: 2 }, { signal: new AbortController().signal });
    expect(result).toMatchObject({ partial: true, errors: [expect.stringMatching(/第 1 张.*50MB/)] });
    expect((result.files as string[]).map(file => readFileSync(file))).toEqual([PNG_BYTES]);
  });

  it('同源与外域下载使用相同上限，下载不携带生图密钥，超限不影响其余文件', async () => {
    const { tool } = setup({ imageGen: { baseUrl: 'https://relay.example.org/v1' } });
    vi.spyOn(nodeHostResolver, 'lookup').mockResolvedValue(['8.8.8.8']);
    const fetchMock = vi.fn(async (url: string | URL, init: RequestInit) => {
      if (init.method === 'POST') return Response.json({ data: [
        { url: 'https://relay.example.org/large' }, { url: 'https://cdn.example.org/large' },
        { url: 'https://relay.example.org/good' },
      ] });
      return String(url).endsWith('good') ? new Response(PNG_BYTES)
        : new Response('small', { headers: { 'content-length': '52428801' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await tool.execute({ prompt: 'test', n: 3 }, { signal: new AbortController().signal });
    expect(result).toMatchObject({ partial: true, errors: [expect.stringMatching(/第 1 张.*50MB/), expect.stringMatching(/第 2 张.*50MB/)] });
    expect(result.files).toHaveLength(1);
    expect(fetchMock.mock.calls[0]![1].redirect).toBe('error');
    for (const [, init] of fetchMock.mock.calls.slice(1)) {
      expect(init.redirect).toBe('manual');
      expect(new Headers(init.headers).has('authorization')).toBe(false);
    }
  });

  it('部分输出损坏时保留前后已保存的文件，明确未获取的项', async () => {
    const good = { b64_json: PNG_BYTES.toString('base64') };
    const invalid = { b64_json: Buffer.from('<html>service error</html>').toString('base64') };
    const request = vi.fn(async () => Response.json({ data: [good, invalid, good] }));
    vi.stubGlobal('fetch', request);
    const { tool } = setup();
    const result = await tool.execute({ prompt: 'hi', n: 4 }, { signal: new AbortController().signal });
    expect(result).toMatchObject({ partial: true, requested: 4, errors: [expect.stringMatching(/第 2 张.*图片格式/), expect.stringContaining('只返回 3')] });
    expect((result.files as string[]).map(file => readFileSync(file))).toEqual([PNG_BYTES, PNG_BYTES]);
    expect(tool.output.render({}, result)[0]!.text).toContain('不要整批重试');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('网络中断、限流和异常响应给出下一步，不回显原始内容或自动重试', async () => {
    const request = vi.fn().mockRejectedValueOnce(Error('private detail'))
      .mockResolvedValueOnce(new Response('private detail', { status: 429 }))
      .mockResolvedValueOnce(new Response('private detail'));
    vi.stubGlobal('fetch', request);
    const { tool } = setup();
    for (const hint of [/连接中断.*勿自动重新生成/, /429.*稍后再试/, /格式错误.*勿自动重新生成/]) {
      const result = tool.execute({ prompt: 'hi' }, { signal: new AbortController().signal });
      await expect(result).rejects.toThrow(hint);
      await expect(result).rejects.not.toThrow(/private detail/);
    }
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('支持通过 credentials 服务解析 apiKeyEnv，且 pre-aborted 不解析凭证', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ data: [{ b64_json: PNG_BYTES.toString('base64') }] }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const { tool } = setup({ imageGen: { apiKey: '', apiKeyEnv: 'OPENAI_CUSTOM' }, credentialValue: 'sk-from-creds' });
    const abort = new AbortController();
    abort.abort();
    await expect(tool.execute({ prompt: 'hi' }, { signal: abort.signal })).rejects.toBe(abort.signal.reason);
    expect(fetchMock).not.toHaveBeenCalled();

    await tool.execute({ prompt: 'hi' }, { signal: new AbortController().signal });
    const headers = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer sk-from-creds');
  });
});
