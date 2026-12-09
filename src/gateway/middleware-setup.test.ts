import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMiddlewareChain, type Middleware, type MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfigSchema } from '../config.ts';
import { appendGroupMessage, readAllGroupMessages } from '../features/group-memory.ts';
import { clearGroupHistory, getHistoryStore, historyGroupKey } from '../features/history-store.ts';
import { handleInbound } from '../transport/inbound.ts';
import { setupMiddlewares } from './middleware-setup.ts';

const appId = '123';
const groupId = 'group-test';
let dir: string | undefined;

afterEach(() => {
  clearGroupHistory(appId, groupId);
  vi.unstubAllEnvs();
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
});

it('群命令只走命令路由，后续入站过滤旧群历史和 QQ 附带上下文里的命令', async () => {
  dir = mkdtempSync(join(tmpdir(), 'qqbot-command-history-'));
  vi.stubEnv('DSH_HOME', dir);
  const middlewares: Middleware[] = [];
  const bot = { appId, use: (mw: Middleware) => middlewares.push(mw), sendText: vi.fn() };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const followup = vi.fn();
  const agent = { followup, whenIdle: async () => {}, session: { id: 'session-1' } };
  const manager = {
    dndService: { active: () => undefined },
    getRunningAgent: () => undefined,
    listHostCommands: () => [{ name: 'host-test' }],
    sessionIdFor: () => agent.session.id,
    sessionKey: () => 'group-session',
    getOrCreate: async () => ({ agent, sessionId: agent.session.id }),
    takeUnsent: () => undefined,
    takeSkippedCalls: () => undefined,
    takeHandoff: async () => undefined,
    takeScheduleMigration: async () => undefined,
    routeDndRecord: async (record: unknown) => record,
    maybeAutoCompact: vi.fn(),
  };
  const config = ConfigSchema({ appId, groupTriggerMode: 'all', historyLimit: 1 } as never);
  setupMiddlewares(bot as never, config, manager as never, logger);

  async function dispatch(content: string, messageId: string, mentioned = true, extra: object = {}) {
    const replyTarget = { scope: 'group', targetId: groupId, msgId: messageId };
    const ctx = {
      bot, replyTarget, state: {}, log: logger, signal: new AbortController().signal,
      stopped: false,
      stop() { this.stopped = true; },
      message: {
        kind: 'group', groupOpenid: groupId, content, messageId, replyTarget,
        senderId: 'user-1', senderName: '小明', timestamp: '2026-12-08T20:00:00+08:00',
        rawEventType: mentioned ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE',
        ...extra,
      },
    } as unknown as MiddlewareContext;
    await runMiddlewareChain(middlewares, ctx);
    if (!ctx.stopped) await handleInbound(ctx, manager as never, config, logger);
  }

  await dispatch('<@!123> /dnd map', 'command');
  expect(bot.sendText).toHaveBeenCalledExactlyOnceWith(expect.anything(), '现在没有进行中的团。');
  await dispatch('/dnd map', 'unmentioned', false);
  expect(followup).not.toHaveBeenCalled();
  expect(readAllGroupMessages(appId, groupId)).toEqual([]);
  expect(await getHistoryStore().list(historyGroupKey(appId, groupId), 10)).toEqual([]);

  for (const [messageId, content] of [['chat', '文件在 /usr/bin/env'], ['legacy', '/host-test once'], ['legacy-map', '/DND map']]) {
    appendGroupMessage(appId, groupId, { messageId: messageId!, senderId: 'user-1', content: content!, timestamp: Date.now() });
  }
  await dispatch('<@!123> 继续刚才的话题', 'next', true, {
    refMsgIdx: 'ref-1',
    msgElements: [{ content: [
      '=== 消息 1 ===', '[消息类型] 引用消息',
      '=== 消息 2 ===', '[消息内容] <@!123> /dnd map',
      '=== 消息 3 ===', '[消息内容] 地图已经发了',
    ].join('\n') }],
  });

  expect(followup).toHaveBeenCalledOnce();
  const text = followup.mock.calls[0]![0].content[0].text;
  expect(text).toContain('文件在 /usr/bin/env');
  expect(text).toContain('地图已经发了');
  expect(text).toContain('继续刚才的话题');
  expect(text).not.toMatch(/\/dnd map|\/host-test/i);
});
