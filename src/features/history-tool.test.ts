import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { createTempDshHome } from '../../tests/dsh-home.ts';
import { registerHistorySearchTool } from './history-tool.ts';
import { appendDirectMessage, clearGroupMemoryCache, listMemoryChats } from './group-memory.ts';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

interface Executed {
  name: string;
  execute(args: unknown, ctx: { agent?: unknown }): Promise<Record<string, unknown>>;
}

function setup(
  entries: Array<{ id: string; senderId?: string; name?: string; role?: 'assistant'; content: string; ts: number }>,
  peerId = 'G1',
  resolve = (_agent: unknown) => ({ scope: 'group', peerId }),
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
  const ctx = {
    get: (name: string) => name === 'tools'
      ? { register: (def: Executed) => { registered.push(def); return () => {}; } }
      : undefined,
  } as unknown as Context;
  const manager = { findByAgent: resolve };
  registerHistorySearchTool(ctx, 'app1', manager as never, logger);
  return registered[0]!;
}

describe('qqbot_history_search', () => {
  it('换 session 后同私聊可检索，群、同名群、其他人、其他应用和全量搜索均不可见', async () => {
    const tool = setup([{ id: 'g', content: '公开记录', ts: Date.now() }], 'same',
      agent => agent as { scope: string; peerId: string });
    const now = Date.now();
    const entry = { messageId: 'p', content: '私聊 暗号', timestamp: now, senderId: 'same' };
    appendDirectMessage('app1', 'same', entry);
    appendDirectMessage('app2', 'same', { ...entry, content: '其他应用' });
    appendDirectMessage('app1', 'other', { ...entry, senderId: 'other', content: '另一个人' });
    clearGroupMemoryCache();
    const me = { agent: { scope: 'c2c', peerId: 'same', sessionId: 'new' } };
    const group = { agent: { scope: 'group', peerId: 'same' } };
    const other = { agent: { scope: 'c2c', peerId: 'other' } };
    expect(listMemoryChats('app1')).toEqual(['same']);
    expect(await tool.execute({}, me)).toMatchObject({ count: 1, message: expect.stringContaining('私聊 暗号') });
    expect((await tool.execute({ query: '暗号 私聊', chat: 'same' }, me)).count).toBe(1);
    expect((await tool.execute({}, group)).message).toContain('公开记录');
    for (const ctx of [me, other, group, {}]) {
      expect((await tool.execute({ chat: '*', query: '暗号' }, ctx)).count).toBe(0);
      if (ctx !== me) {
        expect((await tool.execute({ query: '暗号' }, ctx)).count).toBe(0);
        expect((await tool.execute({ query: '暗号', chat: 'same' }, ctx)).count).toBe(0);
      }
    }
    expect(logger.info.mock.calls.flat().join(' ')).not.toContain('暗号');
  });

  it('按关键词命中，多个词必须全部出现', async () => {
    const tool = setup([
      { id: 'm1', name: '薯条', content: '大肥鱼那个模拟盘跑起来了吗', ts: Date.UTC(2026, 10, 4, 2) },
      { id: 'm2', name: '鱼', content: '跑起来了，五个策略', ts: Date.UTC(2026, 10, 4, 3) },
    ]);

    const hit = await tool.execute({ query: '模拟盘' }, {});
    expect(hit.count).toBe(1);
    expect(String(hit.message)).toContain('薯条');

    const miss = await tool.execute({ query: '模拟盘 不存在的词' }, {});
    expect(miss.count).toBe(0);
  });

  it('时间范围和发言人能过滤', async () => {
    const tool = setup([
      { id: 'm1', name: '薯条', content: '第一天的消息', ts: new Date(2026, 9, 1, 10).getTime() },
      { id: 'm2', name: '小克', content: '第二天的消息', ts: new Date(2026, 10, 4, 10).getTime() },
    ]);

    const bySender = await tool.execute({ sender: '小克' }, {});
    expect(bySender.count).toBe(1);

    const byRange = await tool.execute({ since: '2026-10-15' }, {});
    expect(byRange.count).toBe(1);
    expect(String(byRange.message)).toContain('第二天的消息');
  });

  it('limit 取最新的若干条并标记截断', async () => {
    const entries = Array.from({ length: 5 }, (_, i) => ({
      id: `m${i}`, name: 'u', content: `第 ${i} 条`, ts: new Date(2026, 10, 4, 9 + i).getTime(),
    }));
    const tool = setup(entries);

    const out = await tool.execute({ limit: 2 }, {});
    expect(out.count).toBe(2);
    expect(out.truncated).toBe(true);
    expect(String(out.message)).toContain('第 4 条');
  });

  it('日期写错要报可读的错', async () => {
    const tool = setup([]);
    await expect(tool.execute({ since: '10月4日' }, {})).rejects.toThrow(/YYYY-MM-DD/);
  });

  it('支持按人设名、bot、自己检索 bot 归档发言，并统一显示发送者', async () => {
    const tool = setup([
      { id: 'u1', name: '薯条', content: '昨天定啥了', ts: new Date(2026, 10, 4, 10).getTime() },
      { id: 'b1', senderId: '__self__', name: '大肥鱼', role: 'assistant', content: '周六晚上八点开团', ts: new Date(2026, 10, 4, 10, 5).getTime() },
      { id: 'b2', senderId: '__self__', role: 'assistant', content: '我记得很清楚', ts: new Date(2026, 10, 4, 10, 10).getTime() },
    ]);

    const byPersona = await tool.execute({ sender: '大肥鱼' }, {});
    expect(byPersona.count).toBe(1);
    expect(String(byPersona.message)).toContain('大肥鱼(bot)：周六晚上八点开团');

    const byBot = await tool.execute({ sender: 'bot' }, {});
    expect(byBot.count).toBe(2);
    expect(String(byBot.message)).toContain('bot：我记得很清楚');

    const bySelf = await tool.execute({ sender: '自己' }, {});
    expect(bySelf.count).toBe(2);
  });
});
