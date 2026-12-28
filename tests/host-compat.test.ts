import { Context } from '@deepseek-ai/cordis';
import * as host from '@deepseek-ai/dsh-agent';
import { expect, it, vi } from 'vitest';
import { QuestionChannel } from '../src/features/question-channel.ts';
import type { Session } from '@deepseek-ai/dsh-session';
import { SessionModelSelection } from '../src/session/session-model-selection.ts';
import type { DshAgent } from '../src/session/types.ts';

// 不引入各版本的问答 UI 和 SessionStore，直接向真实的 Cordis 事件总线派发最小载荷。
function waterfall(ctx: Context, event: string, ...args: unknown[]): unknown {
  return Reflect.apply(ctx.waterfall, ctx, [event, ...args]);
}

it('真实 Cordis 替换问答监听后只派发一次，卸载后仅交给宿主', async () => {
  const ctx = new Context();
  const lookup = vi.fn(() => undefined);
  const channel = new QuestionChannel(
    { findBySessionId: lookup, getSessionRecord: () => undefined },
    { sendMarkdown: vi.fn() },
    { askTimeoutMs: 1000 },
    { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  );
  const fallback = vi.fn(async () => ({ answers: [] }));
  const ask = () => waterfall(ctx, 'user-questions/request', { agent: { id: 'web' }, questions: [] }, fallback);
  try {
    channel.install(ctx);
    channel.install(ctx);
    await ask();
    expect(lookup).toHaveBeenCalledExactlyOnceWith('web');
    channel.uninstall();
    await ask();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(2);
  } finally {
    await ctx.fiber.dispose();
  }
});

// 0.2.2 和 0.4 导出 AgentModel。0.1 通过两条 Cordis 瀑布应用选择。
const AgentModel = Reflect.get(host, 'AgentModel');
it(AgentModel ? '原生 AgentModel 自行记录模型切换' : '旧选择器在释放后移除请求监听', async () => {
  const ctx = new Context();
  const choice = { provider: 'test', model: 'selected', reasoningEffort: 'high' };
  const selection = new SessionModelSelection();
  let pending: host.ModelSelection | null = null;
  const append = vi.fn((_type: string, route: host.ModelSelection) => { pending = route; });
  const session = { id: 's', append } as unknown as Session;
  const model = AgentModel && new AgentModel(() => ({ pending, lastUsed: null }), session, {});
  const agent = { ctx, session, model } as unknown as DshAgent;
  try {
    selection.apply(ctx, agent, choice);
    expect(selection.read(ctx, agent)).toEqual(choice);
    expect(append).toHaveBeenCalledExactlyOnceWith('model/selection', choice);
    if (model) {
      expect(model.current()).toEqual(choice);
      expect([...selection.trackedAgents()]).toEqual([]);
    } else {
      const request = () => waterfall(ctx, 'agent/request', {}, async () => ({}));
      await waterfall(ctx, 'system-prompt/assemble', {}, {}, async () => ({ variables: {} }));
      expect(await request()).toEqual(choice);
      selection.release(agent);
      expect(await request()).toEqual({});
    }
  } finally {
    selection.release(agent);
    await ctx.fiber.dispose();
  }
});
