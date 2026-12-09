import { slashCommand } from '@tencent-connect/qqbot-nodejs';
import { describe, expect, it, vi } from 'vitest';
import type { ImQQBotConfig } from '../config.ts';
import { AUTO_STEER_CANCEL_REASON, TurnSteerTracker } from '../transport/turn-steer.ts';
import { buildCommandList } from './index.ts';
import type { CommandDeps } from './types.ts';

function setup(manager: Pick<CommandDeps['manager'], 'getRunningAgent'> & Partial<CommandDeps['manager']>) {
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
    signal: new AbortController().signal,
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
    expect(bot.sendMarkdown).toHaveBeenCalledWith(replyTarget, expect.stringContaining('<qqbot-cmd-input text="/steer"'));
  });
});

describe('/steer', () => {
  function makeRunningTurn() {
    const agent = { status: 'running', followup: vi.fn(), cancel: vi.fn(), steer: vi.fn(), session: { id: 's1' } };
    const turnSteer = new TurnSteerTracker();
    const manager = { getRunningAgent: () => agent as never, findByAgent: () => undefined, turnSteer };
    return { agent, turnSteer, routeCommand: setup(manager) };
  }

  it('生成中打断旧输出，仅提交补充内容', async () => {
    const { agent, turnSteer, routeCommand } = makeRunningTurn();
    turnSteer.onStreamStart(agent.session.id);
    const { ctx, bot, replyTarget } = makeContext('/steer 改成三点');
    const next = vi.fn();

    await routeCommand(ctx, next);

    expect(agent.cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'hook', reason: AUTO_STEER_CANCEL_REASON }, { keepInbox: true });
    expect(agent.followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: [{ type: 'text', text: '[补充消息] 改成三点' }],
    }));
    expect(agent.steer).not.toHaveBeenCalled();
    expect(bot.sendText).toHaveBeenCalledWith(replyTarget, '已提交补充内容');
    expect(next).not.toHaveBeenCalled();
  });

  it('工具执行中投递到下一步边界', async () => {
    const { agent, turnSteer, routeCommand } = makeRunningTurn();
    turnSteer.onSessionEvent(agent.session.id, { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call' }] } } });
    const { ctx } = makeContext('/steer 查完给个摘要');

    await routeCommand(ctx, vi.fn());

    expect(agent.steer).toHaveBeenCalledOnce();
    expect(agent.cancel).not.toHaveBeenCalled();
    expect(agent.followup).not.toHaveBeenCalled();
  });

  it('准备阶段原轮次结束时提示用户，原指令不自动开新轮', async () => {
    const { agent, turnSteer, routeCommand } = makeRunningTurn();
    turnSteer.markSubmitting(agent.session.id);
    const { ctx, bot, replyTarget } = makeContext('/steer 改成三点');

    const running = routeCommand(ctx, vi.fn());
    turnSteer.onSessionEvent(agent.session.id, { type: 'turn/end', data: {} });
    await running;

    expect(agent.cancel).not.toHaveBeenCalled();
    expect(agent.followup).not.toHaveBeenCalled();
    expect(agent.steer).not.toHaveBeenCalled();
    expect(bot.sendText).toHaveBeenCalledWith(replyTarget, '原轮次已结束，请直接发送补充内容。');
  });

  it.each([
    ['/steer', '用法：/steer <补充内容>'],
    ['/steer 改成三点', '当前没有进行中的对话轮次'],
  ])('空参数或空闲时提示用户（%s）', async (content, reply) => {
    const routeCommand = setup({ getRunningAgent: () => undefined });
    const { ctx, bot, replyTarget } = makeContext(content);

    await routeCommand(ctx, vi.fn());

    expect(bot.sendText).toHaveBeenCalledExactlyOnceWith(replyTarget, reply);
  });
});
