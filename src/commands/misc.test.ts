import { slashCommand } from '@tencent-connect/qqbot-nodejs';
import { describe, expect, it, vi } from 'vitest';
import type { ImQQBotConfig } from '../config.ts';
import { buildCommandList } from './index.ts';
import type { CommandDeps } from './types.ts';

function setup(manager: Pick<CommandDeps['manager'], 'getRunningAgent'>) {
  const config = { textChunkLimit: 1500 } as ImQQBotConfig;
  const commands = buildCommandList({ manager: manager as CommandDeps['manager'], config });
  return slashCommand({ autoHelp: false, commands }).middleware;
}

function makeContext(content: string, kind: 'c2c' | 'group' = 'c2c') {
  const replyTarget = { scope: kind, targetId: kind === 'group' ? 'group-1' : 'user-1' };
  const bot = { sendText: vi.fn(), sendMarkdown: vi.fn() };
  const ctx = {
    message: {
      kind,
      content,
      senderId: 'user-1',
      ...(kind === 'group' ? { groupOpenid: 'group-1', rawEventType: 'GROUP_AT_MESSAGE_CREATE' } : {}),
    },
    state: {},
    replyTarget,
    bot,
    log: { error: vi.fn() },
    stop: vi.fn(),
  };
  return { ctx: ctx as never, bot, replyTarget };
}

describe('/stop', () => {
  it.each([
    ['c2c', 'user-1', '/stop'],
    ['group', 'group-1', '<@!123> /stop'],
  ] as const)('从 %s 命令入口取消当前会话的轮次并保留排队消息', async (kind, peerId, content) => {
    const cancel = vi.fn();
    const getRunningAgent = vi.fn<CommandDeps['manager']['getRunningAgent']>();
    getRunningAgent.mockReturnValue({ cancel } as NonNullable<ReturnType<typeof getRunningAgent>>);
    const routeCommand = setup({ getRunningAgent });
    const { ctx, bot, replyTarget } = makeContext(content, kind);
    const next = vi.fn();

    await routeCommand(ctx, next);

    expect(getRunningAgent).toHaveBeenCalledExactlyOnceWith(kind, peerId);
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'user' }, { keepInbox: true });
    expect(bot.sendText).toHaveBeenCalledWith(replyTarget, '已请求停止当前轮次 ⛔');
    expect(next).not.toHaveBeenCalled();
  });

  it('当前会话空闲时给出提示', async () => {
    const routeCommand = setup({ getRunningAgent: () => undefined });
    const { ctx, bot, replyTarget } = makeContext('/stop');

    await routeCommand(ctx, vi.fn());

    expect(bot.sendText).toHaveBeenCalledWith(replyTarget, '当前没有进行中的对话轮次');
  });

  it('在 /bot-help 展示 /stop', async () => {
    const routeCommand = setup({ getRunningAgent: () => undefined });
    const { ctx, bot, replyTarget } = makeContext('/bot-help');

    await routeCommand(ctx, vi.fn());

    expect(bot.sendMarkdown).toHaveBeenCalledWith(replyTarget, expect.stringContaining('<qqbot-cmd-input text="/stop"'));
  });
});
