import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';
import { apply, Config, inject } from '../index.ts';
import { SessionToolScope } from '../features/session-tool-scope.ts';
import { resetRecentSends } from '../media/send-file-tool.ts';
import { FanartSeenStore } from '../plugins/image/fanart/seen.ts';
import { bootstrapGateway } from './index.ts';
import { registerGatewayTools } from './media-tools.ts';
import type { GatewaySenders } from './senders.ts';

// 保留包入口、实际工具装配、可见性、文件发送和投递通知，隔离扫码、持久化和网络。
vi.mock('../setup/index.ts', () => ({ registerBoundCredentialRoutes: vi.fn() }));
vi.mock('../shared/file-log.ts', () => ({ installFileLog: vi.fn() }));
vi.mock('../media/ffmpeg.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../media/ffmpeg.ts')>(), locateFfmpeg: async () => undefined,
}));
vi.mock('./index.ts', () => ({ bootstrapGateway: vi.fn(), createConnectionStatus: vi.fn() }));

it('旧 profile 从包根装配图像工具，保留群权限、发送去重与配文回执', async () => {
  const root = new Context();
  const cwd = mkdtempSync(join(tmpdir(), 'qqbot-bundle-'));
  vi.stubEnv('DSH_HOME', cwd);
  vi.stubEnv('DSH_PROFILE_DIR', cwd);
  writeFileSync(join(cwd, 'package.json'), '{}');
  onTestFinished(async () => {
    await root.fiber.dispose();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetRecentSends();
    rmSync(cwd, { recursive: true, force: true });
  });
  const config = Config({ cwd, appId: 'test', appSecret: 'fixture', ownerOpenid: 'owner',
    vision: { enabled: false }, video: { enabled: false }, speak: { enabled: false },
    fanart: { enabled: true, proxy: 'http://localhost:8888' }, imageGen: { enabled: true },
    reverseImage: { enabled: true },
  } as never);
  type Tool = { name: string; execute(input: object, exec: object): Promise<unknown> };
  const tools = new Map<string, Tool>();
  class Registry extends Service {
    constructor(ctx: Context) { super(ctx, 'tools'); }
    register(tool: Tool) {
      expect(tools.has(tool.name)).toBe(false);
      tools.set(tool.name, tool);
      this.ctx.effect(() => () => { tools.delete(tool.name); });
    }
  }
  await root.plugin(Registry);
  await root.plugin(ctx => { ctx.provide('agents', {}); });
  const restrict = vi.fn(() => vi.fn());
  const agent = { ctx: { get: () => ({ restrict, get: (name: string) => tools.get(name) }) } };
  const record = { agent, scope: 'group' as const, peerId: 'g', sessionKey: 'k', sessionId: 'session',
    replyTarget: { scope: 'group', targetId: 'g' } };
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const isFullAccess = () => false;
  const scope = new SessionToolScope({ config, logger, isFullAccess });
  const manager = createSessionManagerHarness({ config, sessions: new Map([['k', record]]),
    toolAccess: { isFullAccess }, sessionToolScope: scope });
  scope.sync(record);
  const recordSentCaption = vi.fn();
  const mark = vi.spyOn(FanartSeenStore.prototype, 'mark').mockImplementation(() => {});
  const sendImage = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue({ upload: { file_uuid: 'ok' } });
  const senders = { mediaSender: { sendImage } } as unknown as GatewaySenders;
  vi.mocked(bootstrapGateway).mockImplementationOnce(async (ctx, _agents, resolved, _logger, _connection, mountTools) => {
    await registerGatewayTools({ ctx, config: resolved, manager, senders, recordSentCaption, logger, mountTools });
  });
  const parent = await root.plugin({ inject, apply: ctx => apply(ctx, config) });
  expect([...tools.keys()]).toEqual(expect.arrayContaining(['qqbot_image_gen', 'qqbot_fanart', 'qqbot_reverse_image']));
  expect(restrict).toHaveBeenCalledWith({ deny: ['qqbot_image_gen'] });
  const exec = { agent, signal: new AbortController().signal };
  const generate = () => tools.get('qqbot_image_gen')!.execute({ prompt: '' }, exec);
  await expect(generate()).rejects.toThrow('未开通');
  config.imageGen.allowedGroups = ['g'];
  await expect(generate()).rejects.toThrow('prompt');

  const candidates = join(cwd, 'tmp', 'fanart');
  mkdirSync(candidates, { recursive: true });
  const send = (id: number) => {
    const file_path = join(candidates, `pixiv-${id}.jpg`);
    return tools.get('qqbot_send_file')!.execute({ file_path, caption: 'preview' }, exec);
  };
  for (const id of [1, 2]) writeFileSync(join(candidates, `pixiv-${id}.jpg`), 'fixture');
  await expect(send(1)).resolves.toMatchObject({ status: 'unknown' });
  expect(mark).not.toHaveBeenCalled();
  await expect(send(2)).resolves.toMatchObject({ status: 'sent' });
  await expect(send(2)).resolves.toMatchObject({ status: 'duplicate' });
  expect(mark).toHaveBeenCalledExactlyOnceWith('pixiv', '2');
  expect(recordSentCaption).toHaveBeenCalledExactlyOnceWith('session', 'preview');
  await parent.dispose();
  expect(tools.size).toBe(0);
});
