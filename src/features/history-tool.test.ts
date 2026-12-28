import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { createTempDshHome } from '../../tests/dsh-home.ts';
import { registerHistorySearchTool } from './history-tool.ts';
import { appendDirectMessage, appendGroupMessage, clearGroupMemoryCache, listMemoryChats } from './group-memory.ts';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

interface Executed {
  name: string;
  execute(args: unknown, ctx: { agent?: unknown }): Promise<Record<string, unknown>>;
}

const ownerRpc = { kind: 'user', rpcId: 'test-request', principal: { kind: 'owner' } };
const turn = (source: object) => [{ type: 'turn/start' }, { type: 'user/message', data: { source } }];
function caller(id: string, events = turn({ kind: 'user' }), header: object = {}) {
  return { agent: { session: { id, header, snapshotEvents: () => events } } };
}
const web = caller('local', turn(ownerRpc));
const me = caller('direct');
const other = caller('other');
const group = caller('group');
const owner = caller('owner');
const ownerChild = caller('ownerChild', turn(ownerRpc), { parentSession: 'owner' });
const viewer = caller('shared', turn({ ...ownerRpc, principal: { kind: 'share-viewer' } }));

function setup(
  entries: Array<{ id: string; senderId?: string; name?: string; role?: 'assistant'; content: string; ts: number }>,
  peerId = 'G1',
  extra: ReturnType<typeof caller>[] = [],
  ownerOpenid = 'owner',
): Executed {
  const memory = join(createTempDshHome(), 'qqbot-memory');
  mkdirSync(memory, { recursive: true });
  const lines = entries.map((e) => JSON.stringify({
    messageId: e.id,
    senderId: e.senderId ?? `openid-${e.name ?? 'u'}`,
    ...(e.name !== undefined ? { senderName: e.name } : {}),
    ...(e.role !== undefined ? { role: e.role } : {}),
    content: e.content,
    timestamp: e.ts,
  }));
  writeFileSync(join(memory, `app1-${peerId}.jsonl`), `${lines.join('\n')}\n`, 'utf8');

  const registered: Executed[] = [];
  const agents = [web, me, other, group, owner, ownerChild, viewer, ...extra].map(x => x.agent);
  const ctx = {
    get: (name: string) => name === 'tools'
      ? { register: (def: Executed) => { registered.push(def); return () => {}; } }
      : name === 'agents' ? { get: (id: string) => agents.find(a => a.session.id === id) } : undefined,
  } as unknown as Context;
  const records = [
    { agent: me.agent, scope: 'c2c', peerId },
    { agent: other.agent, scope: 'c2c', peerId: 'other' },
    { agent: group.agent, scope: 'group', peerId },
    ...[owner, ownerChild, viewer].map(({ agent }) => ({ agent, scope: 'c2c', peerId: 'owner' })),
  ].map(r => ({ ...r, sessionId: r.agent.session.id }));
  const manager = {
    findByAgent: (agent: unknown) => records.find(r => r.agent === agent),
    findBySessionId: (id: string) => id === 'retired' ? records[0] : records.find(r => r.sessionId === id),
  };
  registerHistorySearchTool(ctx, 'app1', manager as never, logger, { ownerOpenid });
  return registered[0]!;
}

describe('qqbot_history_search', () => {
  it('换 session 后同私聊可检索，群、同名群、其他人、其他应用和全量搜索均不可见', async () => {
    const tool = setup([{ id: 'g', content: '公开记录', ts: Date.now() }], 'same');
    const now = Date.now();
    const entry = { messageId: 'p', content: '私聊 暗号', timestamp: now, senderId: 'same' };
    appendDirectMessage('app1', 'same', entry);
    appendDirectMessage('app2', 'same', { ...entry, content: '其他应用' });
    appendDirectMessage('app1', 'other', { ...entry, senderId: 'other', content: '另一个人' });
    clearGroupMemoryCache();
    expect(listMemoryChats('app1')).toEqual(['same']);
    expect(await tool.execute({}, me)).toMatchObject({ count: 1, message: expect.stringContaining('私聊 暗号') });
    expect((await tool.execute({ query: '暗号 私聊', chat: 'same' }, me)).count).toBe(1);
    expect((await tool.execute({ regex: '^私聊\\s+暗号$' }, me)).count).toBe(1);
    expect((await tool.execute({ regex: '另一个人|其他应用' }, me)).count).toBe(0);
    expect((await tool.execute({}, group)).message).toContain('公开记录');
    for (const ctx of [me, other, group, owner, web, {}]) {
      expect((await tool.execute({ regex: '暗号', chat: '*' }, ctx)).count).toBe(0);
      expect((await tool.execute({ chat: '*', query: '暗号' }, ctx)).count).toBe(0);
      if (ctx !== me) {
        expect((await tool.execute({ regex: '暗号', chat: 'same' }, ctx)).count).toBe(0);
        expect((await tool.execute({ query: '暗号' }, ctx)).count).toBe(0);
        expect((await tool.execute({ query: '暗号', chat: 'same' }, ctx)).count).toBe(0);
      }
    }
    expect(logger.info.mock.calls.flat().join(' ')).not.toContain('暗号');
  });

  it('QQ 按真实绑定隔离群。主人私聊和本地主人可跨群，但不能跨私聊', async () => {
    const tool = setup([{ id: 'a', content: 'alpha', ts: Date.now() }]);
    appendGroupMessage('app1', 'G2', { messageId: 'b', senderId: 's', content: 'bravo', timestamp: Date.now() });
    appendDirectMessage('app1', 'other', { messageId: 'c', senderId: 'other', content: 'private', timestamp: Date.now() });
    expect((await tool.execute({}, group)).message).toContain('alpha');
    expect((await tool.execute({ chat: 'G1' }, group)).count).toBe(1);
    expect((await tool.execute({}, other)).message).toContain('private');
    for (const who of [group, other, me]) {
      for (const chat of ['G2', ' G2 ', '*', ' * ']) {
        const r = await tool.execute({ chat, regex: '.', ownerOpenid: 'other', agent: owner.agent }, who);
        expect(r).toMatchObject({ count: 0, truncated: false });
        expect(r.message).not.toContain('bravo');
      }
    }
    for (const who of [owner, web]) {
      expect((await tool.execute({ chat: 'G2', regex: 'bravo' }, who)).count).toBe(1);
      expect((await tool.execute({ chat: '*' }, who)).count).toBe(2);
      expect((await tool.execute({ chat: 'other' }, who)).count).toBe(0);
    }
    expect((await tool.execute({}, web)).count).toBe(2);
  });

  it('拒绝未绑定来源、伪造身份、子代理、访客 RPC、过期请求和定时器', async () => {
    const untrusted = [
      caller('unknown'), caller('retired', turn(ownerRpc)), caller('visitor', turn({ ...ownerRpc, principal: { kind: 'share-viewer' } })),
      caller('timer', turn({ kind: 'schedule' })), caller('sub', turn(ownerRpc), { delegationDepth: 1 }),
      caller('done', [...turn(ownerRpc), { type: 'turn/end' }]), caller('old', [...turn(ownerRpc), { type: 'turn/start' }]),
    ];
    const legacy = caller('legacy', turn({ kind: 'user', rpcId: 'test-rpc' }));
    const tool = setup([{ id: 'a', content: 'alpha', ts: Date.now() }], 'G1', [...untrusted, legacy]);
    appendDirectMessage('app1', 'owner', { messageId: 'u', senderId: 'owner', content: 'private', timestamp: Date.now() });
    expect((await tool.execute({ chat: '*' }, legacy)).count).toBe(1);
    expect((await tool.execute({}, owner)).count).toBe(1);
    for (const who of [...untrusted, ownerChild, viewer, {}, caller('local', turn(ownerRpc)), caller('owner', turn(ownerRpc))]) {
      for (const chat of [undefined, 'G1', '*', 'owner']) {
        expect((await tool.execute({ chat }, who)).count).toBe(0);
      }
    }
    await expect(tool.execute({ chat: ['*'] }, group)).rejects.toThrow(/chat/);
  });

  it('主人未配置时不开放跨群，群与主人同名时也不视为主人', async () => {
    const tool = setup([{ id: 'a', content: 'alpha', ts: Date.now() }], 'owner', [], '');
    expect((await tool.execute({ chat: '*' }, owner)).count).toBe(0);
    const named = setup([{ id: 'a', content: 'alpha', ts: Date.now() }], 'owner');
    expect((await named.execute({ chat: '*' }, group)).count).toBe(0);
  });

  it('按关键词命中，多个词必须全部出现', async () => {
    const tool = setup([
      { id: 'm1', name: '薯条', content: '大肥鱼那个模拟盘跑起来了吗', ts: Date.UTC(2026, 10, 4, 2) },
      { id: 'm2', name: '鱼', content: '跑起来了，五个策略', ts: Date.UTC(2026, 10, 4, 3) },
    ]);

    const hit = await tool.execute({ query: '模拟盘' }, web);
    expect(hit.count).toBe(1);
    expect(String(hit.message)).toContain('薯条');

    const miss = await tool.execute({ query: '模拟盘 不存在的词' }, web);
    expect(miss.count).toBe(0);
  });

  it('正则可跨段检索，组合发言人、日期和关键词，长消息展示实际命中位置', async () => {
    const now = new Date(2026, 10, 20, 13, 45).getTime();
    const tool = setup([
      { id: '1', name: '甲', content: '配置 ' + '很长'.repeat(180) + 'PhD\n申请 2027', ts: now },
      { id: '2', name: '甲', content: '配置 PhD 申请 2027', ts: now - 86400000 },
      { id: '3', name: '乙', content: '配置 博士 申请 2027', ts: now },
      { id: '4', name: '甲', content: '博士 申请 2027', ts: now },
      { id: '5', name: '甲', content: '配置 这个是 a.b', ts: now },
      { id: '6', name: '甲', content: '配置 这个是 aXb', ts: now },
    ]);
    const result = await tool.execute({ query: '配置', regex: '(phd|博士)\\s+申请 \\d{4}$', sender: '甲', since: '2026-11-20' }, web);
    expect(result.count).toBe(1);
    expect(result.message).toContain('PhD\n申请 2027');
    expect((await tool.execute({ query: 'a.b' }, web)).count).toBe(1);
    expect((await tool.execute({ regex: 'a.b' }, web)).count).toBe(2);
    expect((await tool.execute({ regex: 'a.b', limit: 1 }, web))).toMatchObject({ truncated: true, count: 1, message: expect.stringContaining('aXb') });
    expect(logger.info.mock.calls.flat().join(' ')).not.toContain('phd|博士');
  });

  it('正则异常不返回无条件结果，慢表达式不阻塞其他搜索', async () => {
    const tool = setup([{ id: 's', content: 'a'.repeat(160) + '!', ts: Date.now() }]);
    for (const regex of ['[', ' ', 'x'.repeat(257), true]) {
      await expect(tool.execute({ regex }, web)).rejects.toThrow(/正则/);
    }
    const slow = tool.execute({ regex: '^(a+)+$' }, web);
    const fast = await tool.execute({ query: '!' }, web);
    expect(fast.count).toBe(1);
    await expect(slow).rejects.toThrow(/超时/);
  });

  it('时间范围和发言人能过滤', async () => {
    const tool = setup([
      { id: 'm1', name: '薯条', content: '第一天的消息', ts: new Date(2026, 9, 1, 10).getTime() },
      { id: 'm2', name: '小克', content: '第二天的消息', ts: new Date(2026, 10, 4, 10).getTime() },
    ]);

    const bySender = await tool.execute({ sender: '小克' }, web);
    expect(bySender.count).toBe(1);

    const byRange = await tool.execute({ since: '2026-10-15' }, web);
    expect(byRange.count).toBe(1);
    expect(String(byRange.message)).toContain('第二天的消息');
  });

  it('limit 取最新的若干条并标记截断', async () => {
    const entries = Array.from({ length: 5 }, (_, i) => ({
      id: `m${i}`, name: 'u', content: `第 ${i} 条`, ts: new Date(2026, 10, 4, 9 + i).getTime(),
    }));
    const tool = setup(entries);

    const out = await tool.execute({ limit: 2 }, web);
    expect(out.count).toBe(2);
    expect(out.truncated).toBe(true);
    expect(String(out.message)).toContain('第 4 条');
  });

  it('日期写错要报可读的错', async () => {
    const tool = setup([]);
    await expect(tool.execute({ since: '10月4日' }, web)).rejects.toThrow(/YYYY-MM-DD/);
  });

  it('支持按人设名、bot、自己检索 bot 归档发言，并统一显示发送者', async () => {
    const tool = setup([
      { id: 'u1', name: '薯条', content: '昨天定啥了', ts: new Date(2026, 10, 4, 10).getTime() },
      { id: 'b1', senderId: '__self__', name: '大肥鱼', role: 'assistant', content: '周六晚上八点开团', ts: new Date(2026, 10, 4, 10, 5).getTime() },
      { id: 'b2', senderId: '__self__', role: 'assistant', content: '我记得很清楚', ts: new Date(2026, 10, 4, 10, 10).getTime() },
    ]);

    const byPersona = await tool.execute({ sender: '大肥鱼' }, web);
    expect(byPersona.count).toBe(1);
    expect(String(byPersona.message)).toContain('大肥鱼(bot)：周六晚上八点开团');

    const byBot = await tool.execute({ sender: 'bot' }, web);
    expect(byBot.count).toBe(2);
    expect(String(byBot.message)).toContain('bot：我记得很清楚');

    const bySelf = await tool.execute({ sender: '自己' }, web);
    expect(bySelf.count).toBe(2);
  });
});
