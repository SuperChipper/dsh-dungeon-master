import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMiddlewareChain, type Middleware, type MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfigSchema } from '../config.ts';
import { appendGroupMessage, readAllGroupMessages, readDirectMessages } from '../features/group-memory.ts';
import { clearGroupHistory, getHistoryStore, historyGroupKey } from '../features/history-store.ts';
import { registerFetchFileTool } from '../media/history-files.ts';
import { handleInbound } from '../transport/inbound.ts';
import { getTurnSlot, TurnSteerTracker } from '../transport/turn-steer.ts';
import { setupMiddlewares, type GroupTurnHooks } from './middleware-setup.ts';

// 只替换下载目录与 HTTP 响应；走真实中间件、群记忆、下载器及入站组装。
vi.mock('../media/media-cleaner.ts', () => ({
  get MEDIA_ROOT() { return join(process.env.DSH_HOME!, 'media'); },
}));

const appId = '123';
const groupId = 'group-test';
let dir: string | undefined;

afterEach(() => {
  clearGroupHistory(appId, groupId);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
});

function setupGroup(
  groupTriggerMode: 'mention' | 'all' | 'probability',
  historyLimit = 1,
  extras?: {
    isPeerBusy?: (scope: string, peerId: string) => boolean;
    groupTurnHooks?: GroupTurnHooks;
    maxQueue?: number;
  },
) {
  dir = mkdtempSync(join(tmpdir(), 'qqbot-command-history-'));
  vi.stubEnv('DSH_HOME', dir);
  const middlewares: Middleware[] = [];
  const bot = { appId, use: (mw: Middleware) => middlewares.push(mw), sendText: vi.fn(), sendTyping: vi.fn(async () => {}) };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const followup = vi.fn();
  const agent = { followup, cancel: vi.fn(), whenIdle: vi.fn(async () => {}), session: { id: 'session-1' } };
  const turnSteer = new TurnSteerTracker();
  const tryAnswer = vi.fn(() => false);
  const manager = {
    turnSteer,
    questionChannel: { tryAnswer },
    dndService: { active: () => undefined },
    getRunningAgent: () => undefined,
    isPeerBusy: extras?.isPeerBusy ?? (() => false),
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
  const config = ConfigSchema({ appId, groupTriggerMode, groupReplyProbability: 1, historyLimit, maxQueue: extras?.maxQueue } as never);
  setupMiddlewares(bot as never, config, manager as never, logger, undefined, undefined, extras?.groupTurnHooks);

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
    // 与 SDK 一样让最终消息处理成为链尾，serialMerge 的锁须覆盖整个 Agent 回合。
    await runMiddlewareChain([...middlewares, (m) => handleInbound(m, manager as never, config, logger)], ctx);
    return ctx;
  }
  async function direct(content: string, id: string, extra: object = {}) {
    const target = { scope: 'c2c', targetId: 'user-1', msgId: id };
    const ctx = {
      bot, replyTarget: target, state: {}, log: logger, stopped: false, signal: new AbortController().signal,
      stop() { this.stopped = true; },
      message: { kind: 'c2c', senderId: target.targetId, messageId: id, content, replyTarget: target,
        rawEventType: 'C2C_MESSAGE_CREATE', timestamp: new Date().toISOString(), ...extra },
    } as unknown as MiddlewareContext;
    await runMiddlewareChain(middlewares, ctx);
  }
  return { dispatch, bot, followup, direct, logger, config, turnSteer, agent, tryAnswer };
}

it('整轮插话时 /queue 只排这一条，后续插话看不到排队中的内容，下一轮保留引用', async () => {
  const { dispatch, bot, followup, config, turnSteer, agent, tryAnswer } = setupGroup('all', 10);
  config.turnMessageMode = 'steer';
  config.steerWindowMs = 0;
  let release!: () => void;
  agent.whenIdle.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  const first = dispatch('先处理这个', 'first');
  await vi.waitFor(() => expect(followup).toHaveBeenCalledOnce());
  turnSteer.onStreamStart(agent.session.id);
  tryAnswer.mockClear();
  const queued = dispatch('<@!123> /queue 等会再处理', 'queued', true, {
    refMsgIdx: 'ref-queued',
    msgElements: [{ content: ['=== 消息 1 ===', '[消息类型] 引用消息', '=== 消息 2 ===', '[消息内容] 要引用的原文'].join('\n') }],
  });
  try {
    await vi.waitFor(() => expect(bot.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ msgId: 'queued' }), expect.stringContaining('已排队'),
    ));
    expect(tryAnswer).not.toHaveBeenCalled();
    expect(followup).toHaveBeenCalledOnce();
    const correction = await dispatch('先补充这个', 'steer');
    expect(getTurnSlot(correction)?.role).toBe('steer');
    expect(agent.cancel).toHaveBeenCalledOnce();
    expect(followup).toHaveBeenCalledTimes(2);
    const steered = followup.mock.calls[1]![0].content[0].text;
    expect(steered).toContain('先补充这个');
    expect(steered).not.toMatch(/queue|等会再处理|要引用的原文/);
  } finally {
    release();
  }
  const [, next] = await Promise.all([first, queued]);
  expect(getTurnSlot(next)?.role).toBe('owner');
  expect(followup).toHaveBeenCalledTimes(3);
  const text = followup.mock.calls[2]![0].content[0].text;
  expect(text).toContain('等会再处理');
  expect(text).toContain('要引用的原文');
  expect(text).not.toMatch(/\/queue|补充消息/);
  expect(readAllGroupMessages(appId, groupId).map(row => row.messageId)).toEqual(['first', 'steer']);
  await dispatch('新问题', 'next');
  expect(followup.mock.calls[3]![0].content[0].text).not.toMatch(/先补充这个|先处理这个|等会再处理/);
});

it('/queue 服从群聊点名要求，空闲直接发送，正文中的 /stop 不会被二次解析', async () => {
  const { dispatch, bot, followup, tryAnswer } = setupGroup('all');
  await dispatch('/queue 群里漏了点名', 'unmentioned', false);
  expect(followup).not.toHaveBeenCalled();
  expect(bot.sendText).not.toHaveBeenCalled();
  await dispatch('<@!123> /QUEUE /stop', 'literal');
  expect(bot.sendText).not.toHaveBeenCalled();
  expect(followup).toHaveBeenCalledOnce();
  expect(followup.mock.calls[0]![0].content[0].text).toContain('/stop');
  await dispatch('<@!123> /queue', 'usage');
  expect(bot.sendText).toHaveBeenCalledExactlyOnceWith(expect.anything(), '用法：/queue <消息内容>');
  expect(tryAnswer).not.toHaveBeenCalled();
  expect(readAllGroupMessages(appId, groupId)).toEqual([]);
});

it('排队模式下连发不打断，已排队的普通消息和 /queue 共用容量，队满可见', async () => {
  const { dispatch, bot, followup, config, agent, turnSteer, tryAnswer } = setupGroup('all', 10, { maxQueue: 1 });
  config.turnMessageMode = 'queue';
  let release!: () => void;
  agent.whenIdle.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  const first = dispatch('先处理这个', 'one');
  await vi.waitFor(() => expect(followup).toHaveBeenCalledOnce());
  turnSteer.onStreamStart(agent.session.id);
  const second = dispatch('普通连发', 'two');
  await vi.waitFor(() => expect(tryAnswer).toHaveBeenCalledWith('group', groupId, '普通连发'));
  const overflow = dispatch('<@!123> /queue 不能放进来', 'three');
  try {
    await vi.waitFor(() => expect(bot.sendText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ msgId: 'three' }), expect.stringContaining('已满'),
    ));
    expect(agent.cancel).not.toHaveBeenCalled();
    expect(followup).toHaveBeenCalledOnce();
  } finally {
    release();
  }
  await Promise.all([first, second, overflow]);
  expect(followup).toHaveBeenCalledTimes(2);
  expect(followup.mock.calls[1]![0].content[0].text).toContain('普通连发');
});

it('私聊 /queue 只把正文写入归档，普通答案仍能立即送达', async () => {
  const { direct, tryAnswer } = setupGroup('mention');
  tryAnswer.mockReturnValue(true);
  await direct('/queue 这是下一轮', 'queued-c2c');
  await direct('立即作答', 'answer-c2c');
  expect(tryAnswer).toHaveBeenCalledExactlyOnceWith('c2c', 'user-1', '立即作答');
  expect(readDirectMessages(appId, 'user-1')).toMatchObject([{ messageId: 'queued-c2c', content: '这是下一轮' }]);
});

it.each(['queue', 'steer'] as const)('%s 首条附件下载期间，后发消息和文件不会经群历史提前传入本轮', async mode => {
  const { dispatch, config, followup, tryAnswer, turnSteer, agent } = setupGroup('mention', 10);
  config.turnMessageMode = mode;
  followup.mockImplementation(() => { turnSteer.onStreamStart(agent.session.id); });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const fetcher = vi.fn(async (url: URL) => {
    if (url.pathname === '/first') await blocked;
    return new Response(url.pathname);
  });
  vi.stubGlobal('fetch', fetcher);
  await dispatch('先前的讨论', 'history', false);
  const first = dispatch('先看这份附件', 'first', true, { attachments: [groupFile('首份.pdf', 'first')] });
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
  const second = dispatch('下一轮再看这个', 'second', true, { attachments: [groupFile('排队.pdf', 'second')] });
  try {
    await vi.waitFor(() => expect(tryAnswer).toHaveBeenCalledWith('group', groupId, '下一轮再看这个'));
    expect(fetcher).toHaveBeenCalledOnce();
  } finally {
    release();
  }
  await Promise.all([first, second]);
  const body = followup.mock.calls[0]![0].content[0].text;
  expect(body).toContain('先前的讨论');
  expect(body).not.toMatch(/下一轮再看这个|排队.pdf/);
  expect(followup.mock.calls[1]![0].content[0].text).toMatch(/排队.*\.pdf[\s\S]*下一轮再看这个/);
});

it('私聊归档只记用户原话，不写入同名群归档', async () => {
  const { direct } = setupGroup('mention');
  await direct('跨会话私聊记录', 'private-message');
  expect(readDirectMessages(appId, 'user-1')).toMatchObject([
    { messageId: 'private-message', senderId: 'user-1', content: '跨会话私聊记录' },
  ]);
  expect(readAllGroupMessages(appId, 'user-1')).toEqual([]);
});

it('附件只保存类型占位，不保存地址和文件名；重复推送不重复归档', async () => {
  const { direct } = setupGroup('mention');
  const attachment = { content_type: 'image/png', filename: 'private.png', url: 'https://example.invalid/?sig=private-test' };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  await direct('', 'private-img', { attachments: [attachment] });
  await direct('', 'private-img', { attachments: [attachment] });
  const rows = readDirectMessages(appId, 'user-1');
  expect(rows.map(r => r.content)).toEqual(['[图片]']);
  expect(JSON.stringify(rows)).not.toContain('private-test');
  expect(JSON.stringify(rows)).not.toContain('private.png');
});

function groupFile(filename: string, id: string) {
  return { content_type: 'file', filename, size: 8, url: 'https://8.8.8.8/' + id + '?token=private-test' };
}

it('未点名连发四份材料时不下载，@ 评审时才落盘并交给模型，同名不串件', async () => {
  const { dispatch, followup } = setupGroup('mention', 10);
  const fetcher = vi.fn(async (url: URL) => new Response(url.pathname));
  vi.stubGlobal('fetch', fetcher);
  for (const id of ['a', 'b', 'c', 'd']) {
    await dispatch('', id, false, { attachments: [groupFile('材料.pdf', id)] });
  }
  expect(fetcher).not.toHaveBeenCalled();
  expect(followup).not.toHaveBeenCalled();
  await dispatch('<@!123> 按以下评分标准对上面文档中的课题结题报告材料进行评审打分', 'request');
  expect(fetcher).toHaveBeenCalledTimes(4);
  const body = followup.mock.calls[0]![0].content[0].text;
  const files = readdirSync(join(dir!, 'media'));
  expect(files).toHaveLength(4);
  expect(files.map(name => readFileSync(join(dir!, 'media', name), 'utf8')).sort()).toEqual(['/a', '/b', '/c', '/d']);
  for (const name of files) expect(body).toContain(name);
  expect(body).not.toContain('private-test');
});

function fetchTool({ config, logger }: ReturnType<typeof setupGroup>) {
  const register = vi.fn();
  registerFetchFileTool({ get: () => ({ register }) } as never, config,
    { findByAgent: (agent: unknown) => agent } as never, logger);
  const tool = register.mock.calls[0]![0];
  expect(tool.name).toBe('qqbot_fetch_file');
  return (ref: string, agent: unknown = { scope: 'group', peerId: groupId }): Promise<string> =>
    tool.execute({ ref }, { agent, signal: new AbortController().signal });
}

it('先发两份文档再自然提问：不靠文件关键词，按引用取件且复用自动下载缓存', async () => {
  const group = setupGroup('mention', 2);
  const getFile = fetchTool(group);
  const fetcher = vi.fn(async (url: URL) => new Response(url.pathname));
  vi.stubGlobal('fetch', fetcher);
  await group.dispatch('', 'scheme', false, { attachments: [groupFile('实施方案.docx', 'scheme')] });
  await group.dispatch('', 'plan', false, { attachments: [groupFile('研究计划.docx', 'plan')] });
  await group.dispatch('<@!123> 根据调查研究方案，修改拟订近2年的研究计划', 'ask');
  const body: string = group.followup.mock.calls[0]![0].content[0].text;
  expect(body).toContain('qqbot_fetch_file');
  expect(body).not.toMatch(/private-test|https:\/\/8\.8\.8\.8/);
  const refs = body.match(/qqfile:[a-f0-9]{16}/g)!;
  expect(new Set(refs).size).toBe(2);
  expect(fetcher).not.toHaveBeenCalled();
  const plan = await getFile(refs[1]!);
  expect(readFileSync(plan, 'utf8')).toBe('/plan');
  expect(fetcher).toHaveBeenCalledOnce();
  await group.dispatch('<@!123> 打开研究计划.docx', 'again');
  expect(group.followup.mock.calls[1]![0].content[0].text).toContain(plan);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(readFileSync(await getFile(refs[0]!), 'utf8')).toBe('/scheme');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('取件拒绝跨群、私聊、外部 URL 及未命中引用，同名附件只取指定的那一份', async () => {
  const group = setupGroup('mention');
  const getFile = fetchTool(group);
  const fetcher = vi.fn(async (url: URL) => new Response(url.pathname));
  vi.stubGlobal('fetch', fetcher);
  await group.dispatch('', 'same', false, { attachments: [groupFile('同名.pdf', 'first'), groupFile('同名.pdf', 'second')] });
  await group.dispatch('<@!123> 第二份怎么样', 'ask');
  const body: string = group.followup.mock.calls[0]![0].content[0].text;
  const refs = body.match(/qqfile:[a-f0-9]{16}/g)!;
  expect(new Set(refs).size).toBe(2);
  await expect(getFile(refs[1]!, { scope: 'group', peerId: 'other' })).rejects.toThrow('没有对应');
  await expect(getFile(refs[1]!, { scope: 'c2c', peerId: groupId })).rejects.toThrow('当前 QQ 群');
  await expect(getFile('https://example.invalid/file')).rejects.toThrow('qqfile');
  await expect(getFile('qqfile:0000000000000000')).rejects.toThrow('没有对应');
  expect(fetcher).not.toHaveBeenCalled();
  expect(readFileSync(await getFile(refs[1]!), 'utf8')).toBe('/second');
  expect(fetcher).toHaveBeenCalledOnce();
});

it('一次闲聊推进历史游标后仍能找回压缩包，不重复注入旧对话或下载', async () => {
  const { dispatch, followup } = setupGroup('mention', 10);
  const fetcher = vi.fn(async () => new Response('archive'));
  vi.stubGlobal('fetch', fetcher);
  await dispatch('', 'archive', false, { attachments: [groupFile('作业.zip', 'zip')] });
  await dispatch('<@!123> 今天天气如何', 'chat');
  expect(fetcher).not.toHaveBeenCalled();
  await dispatch('<@!123> 看看刚发的压缩包', 'ask');
  await dispatch('<@!123> 再读一下作业.zip', 'again');
  expect(fetcher).toHaveBeenCalledOnce();
  const [name] = readdirSync(join(dir!, 'media'));
  for (const call of followup.mock.calls.slice(1)) {
    expect(call[0].content[0].text).toContain(name);
    expect(call[0].content[0].text).not.toMatch(/private-test|今天天气如何/);
  }
});

it('文件超限、链接缺失或 HTTP 出错时说明原因，其余文件仍可读，签名不进上下文', async () => {
  const { dispatch, followup } = setupGroup('mention', 10);
  const fetcher = vi.fn(async (url: URL) => url.pathname === '/bad'
    ? new Response(null, { status: 403 }) : new Response('ok'));
  vi.stubGlobal('fetch', fetcher);
  await dispatch('', 'batch', false, { attachments: [
    { ...groupFile('过大.zip', 'big'), size: 300 * 1024 * 1024 },
    { ...groupFile('缺链接.doc', 'none'), url: '' },
    groupFile('过期.pdf', 'bad'),
    { ...groupFile('还能读.pdf', 'ok'), content_type: 'application/pdf' },
  ] });
  await dispatch('<@!123> 看看上面的文件', 'ask');
  expect(fetcher).toHaveBeenCalledTimes(2);
  const body = followup.mock.calls[0]![0].content[0].text;
  expect(body).toMatch(/过大.zip.*超过下载上限/);
  expect(body).toMatch(/缺链接.doc.*未提供下载链接/);
  expect(body).toMatch(/过期.pdf.*HTTP 403/);
  expect(body).toMatch(/还能读.pdf.*还能读_.*\.pdf/);
  expect(body).not.toContain('private-test');
});

it('按名找文件时不串群、不因同 URL 重复下载，也不在未命中时拿其他文件替代', async () => {
  const { dispatch, followup } = setupGroup('mention', 10);
  const fetcher = vi.fn(async () => new Response('ok'));
  vi.stubGlobal('fetch', fetcher);
  appendGroupMessage(appId, 'other-group', {
    messageId: 'f', senderId: 'user-1', content: '', timestamp: Date.now(), files: [groupFile('隔壁.pdf', 'other')],
  });
  await dispatch('', 'f1', false, { attachments: [groupFile('文档.pdf', 'doc'), groupFile('无关.zip', 'other')] });
  await dispatch('', 'f2', false, { attachments: [groupFile('文档.pdf', 'doc')] });
  await dispatch('<@!123> 打开隔壁.pdf', 'no');
  expect(fetcher).not.toHaveBeenCalled();
  expect(followup.mock.calls[0]![0].content[0].text).toContain('没有找到对应附件');
  await dispatch('<@!123> 打开文档.pdf', 'yes');
  expect(fetcher).toHaveBeenCalledOnce();
  expect(readdirSync(join(dir!, 'media'))[0]).toMatch(/^文档_.*\.pdf$/);
});

it.each(['current', 'quoted'])('已有 %s 附件时只下载当次指定文件', async mode => {
  const { dispatch, followup } = setupGroup('mention', 10);
  const fetcher = vi.fn(async () => new Response('ok'));
  vi.stubGlobal('fetch', fetcher);
  await dispatch('', 'old', false, { attachments: [groupFile('旧.pdf', 'old')] });
  const attachments = [groupFile('当前.zip', 'current')];
  await dispatch('<@!123> 看看这个文件', 'now', true, mode === 'current'
    ? { attachments } : { refMsgIdx: 'ref', msgElements: [{ content: '', attachments }] });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(followup.mock.calls[0]![0].content[0].text).toMatch(/当前_.*\.zip/);
  expect(followup.mock.calls[0]![0].content[0].text).not.toContain('[近期群文件]');
});

it.each([
  ['<@all> 集合', []],
  ['<@everyone> <@other> 集合', [{ scope: 'single', is_you: false }]],
  ['<qqbot-at-everyone /> 集合', []],
  ['集合', [{ scope: 'all', is_you: true }]],
] as const)('仅 @ 模式：全体通知不唤醒，保留历史：%s', async (content, mentions) => {
  const { dispatch, followup } = setupGroup('mention');
  const ctx = await dispatch(content, 'notice', true, { mentions });
  expect(ctx.state.mention).toMatchObject({ wasMentioned: false, shouldAnswer: false });
  expect(followup).not.toHaveBeenCalled();
  expect(readAllGroupMessages(appId, groupId)).toMatchObject([{ content }]);
});

it.each([
  ['<@all> <@!123> 在吗', []],
  ['<@bot> <@all> 在吗', [{ scope: 'all' }, { scope: 'single', member_openid: 'bot', is_you: true }]],
  ['讨论一下 @全体成员', []],
] as const)('保留混合点名和普通 AT 事件：%s', async (content, mentions) => {
  const { dispatch, followup } = setupGroup('mention');
  await dispatch(content, 'direct', true, { mentions });
  expect(followup.mock.calls[0]![0].content[0].text).toContain('(@you)');
});

it('全体通知仍能随机冒泡，但不标记单独点名', async () => {
  const { dispatch, followup } = setupGroup('probability');
  const ctx = await dispatch('<@all> 集合', 'random');
  expect(ctx.state.mention).toMatchObject({ wasMentioned: false, implicit: true });
  const text = followup.mock.calls[0]![0].content[0].text;
  expect(text).toContain('@全体成员 集合');
  expect(text).not.toContain('(@you)');
});

it('全部回复模式也不把全体通知当成点名命令', async () => {
  const { dispatch, bot, followup } = setupGroup('all');
  await dispatch('<@all> /dnd map', 'broadcast-command', true, { mentions: [{ scope: 'all', is_you: true }] });
  expect(bot.sendText).not.toHaveBeenCalled();
  expect(followup).not.toHaveBeenCalled();
});

it('群命令只走命令路由，后续入站过滤旧群历史和 QQ 附带上下文里的命令', async () => {
  const { dispatch, bot, followup } = setupGroup('all');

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

it('私聊入站等待本侧静默任务收尾，不触发群聊钩子', async () => {
  const onTurn = vi.fn(), onDirectTurn = vi.fn(async (_peer: string) => {});
  const { direct, dispatch } = setupGroup('mention', 1, {
    groupTurnHooks: { onTurn, onDirectTurn, isInterruptibleBusy: () => false },
  });
  await direct('在吗', 'direct-hook');
  expect(onDirectTurn).toHaveBeenCalledExactlyOnceWith('user-1');
  expect(onTurn).not.toHaveBeenCalled();
  await dispatch('在吗', 'group-hook');
  expect(onTurn).toHaveBeenCalledExactlyOnceWith(groupId);
  expect(onDirectTurn).toHaveBeenCalledTimes(1);
});

it('可打断的后台忙期不饿死群聊概率触发，并在入站通过门控后触发 onTurn', async () => {
  let interruptible = false;
  const onTurn = vi.fn();
  const { dispatch, followup } = setupGroup('probability', 1, {
    isPeerBusy: () => true,
    groupTurnHooks: {
      onTurn,
      isInterruptibleBusy: () => interruptible,
    },
  });

  await dispatch('普通忙期不插嘴', 'busy-hard', false);
  expect(followup).not.toHaveBeenCalled();
  expect(onTurn).not.toHaveBeenCalled();

  interruptible = true;
  await dispatch('可打断后台忙期允许接话', 'busy-interruptible', false);
  expect(followup).toHaveBeenCalledOnce();
  expect(onTurn).toHaveBeenCalledExactlyOnceWith(groupId);
});
