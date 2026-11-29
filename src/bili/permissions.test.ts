import { describe, expect, it } from 'vitest';
import type { ImQQBotConfig } from '../config.ts';
import { biliPermission } from './permissions.ts';
import { registerBiliAuthTool } from './tools.ts';
import type { BiliClient } from './client.ts';

const config = { ownerOpenid: 'owner', adminOpenids: ['admin'] } as ImQQBotConfig;

describe('Bilibili auth permission', () => {
  it('扫码和登录轮询仅限主人/管理员私聊，普通群聊和普通私聊拒绝，本地 Web 放行', () => {
    expect(biliPermission({ scope: 'group', peerId: 'group' }, 'login', config).allowed).toBe(false);
    expect(biliPermission({ scope: 'group', peerId: 'owner' }, 'login', config).allowed).toBe(false);
    expect(biliPermission({ scope: 'c2c', peerId: 'member' }, 'login', config).allowed).toBe(false);
    expect(biliPermission({ scope: 'c2c', peerId: 'owner' }, 'login', config).allowed).toBe(true);
    expect(biliPermission({ scope: 'c2c', peerId: 'admin' }, 'login', config).allowed).toBe(true);
    expect(biliPermission({ scope: 'c2c', peerId: 'owner' }, 'login', {} as ImQQBotConfig).allowed).toBe(false);
    expect(biliPermission(undefined, 'login', config).allowed).toBe(true);
  });

  it('普通群聊无法通过 qqbot_bili_auth 生成二维码或轮询登录', async () => {
    type Tool = { name: string; execute(args: unknown, ctx: { signal: AbortSignal; agent?: unknown }): Promise<unknown> };
    const definitions = new Map<string, Tool>();
    const record = { scope: 'group', peerId: 'group' };
    registerBiliAuthTool({ register: (value) => { const tool = value as Tool; definitions.set(tool.name, tool); } }, {
      client: {} as unknown as BiliClient,
      logger: { info: () => {}, warn: () => {} },
      permission: () => biliPermission(record, 'login', config),
    });
    expect([...definitions.keys()]).toEqual(['qqbot_bili_auth']);
    const context = { signal: new AbortController().signal, agent: {} };
    await expect(definitions.get('qqbot_bili_auth')!.execute({ action: 'login' }, context)).rejects.toThrow('扫码登录只能');
    await expect(definitions.get('qqbot_bili_auth')!.execute({ action: 'check', qrcodeKey: 'test' }, context)).rejects.toThrow('扫码登录只能');
  });
});
