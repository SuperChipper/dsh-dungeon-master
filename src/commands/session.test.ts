import { describe, it, expect, vi } from 'vitest';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import type { ImQQBotConfig } from '../config.ts';
import type { SessionManager, CompactOutcome, UnarchiveOutcome } from '../session/index.ts';
import { buildCommandList } from './index.ts';
import { compactCommand, unarchiveCommand } from './session.ts';

function makeCmdCtx(): MiddlewareContext {
  return {
    message: { kind: 'c2c', senderId: 'user-1', content: '' },
    command: { name: 'unarchive', raw: '' },
  } as unknown as MiddlewareContext;
}

describe('commands/session', () => {
  it('buildCommandList 注册 /unarchive（别名 /restore）', () => {
    const deps = {
      manager: { unarchive: vi.fn(), compact: vi.fn() } as unknown as SessionManager,
      config: { appId: 'app-1' } as unknown as ImQQBotConfig,
    };
    const list = buildCommandList(deps);
    const cmd = list.find((c) => Array.isArray(c.name) && c.name.includes('unarchive'));
    expect(cmd).toBeDefined();
    expect(cmd?.name).toEqual(['unarchive', 'restore']);
    expect(cmd?.category).toBe('agent');
  });

  it.each<[UnarchiveOutcome, string]>([
    ['ok', '✅ 已恢复这条对话，接着说就行。刚才没处理的那条消息需要重发一次。'],
    ['not-archived', '这条对话没有被归档，直接发消息就能继续。'],
    ['no-session', '还没有开始过对话，直接发消息就能聊。'],
    ['failed', '⚠️ 没能恢复这条对话。请在 DSH 的「已归档」里恢复它，然后再试。'],
  ])('/unarchive 覆盖 %s 状态文案', async (outcome, expected) => {
    const unarchive = vi.fn(async () => outcome);
    const cmd = unarchiveCommand({
      manager: { unarchive } as unknown as SessionManager,
      config: {} as unknown as ImQQBotConfig,
    });
    const reply = await cmd.handler(makeCmdCtx());
    expect(unarchive).toHaveBeenCalledWith('c2c', 'user-1');
    expect(reply).toBe(expected);
  });

  it.each<[CompactOutcome, string]>([
    [{ ok: false, reason: 'archived' }, '这条对话已归档，暂时不能压缩。先恢复它（/unarchive），或直接开一段新对话（/new）。'],
    [{ ok: false, reason: 'in-use' }, '这条对话正被另一个窗口使用，暂时不能压缩。等那边关掉后再试。'],
  ])('/compact 覆盖 %o 提示文案', async (outcome, expected) => {
    const compact = vi.fn(async () => outcome);
    const cmd = compactCommand({
      manager: { compact } as unknown as SessionManager,
      config: {} as unknown as ImQQBotConfig,
    });
    const reply = await cmd.handler(makeCmdCtx());
    expect(reply).toBe(expected);
  });
});
