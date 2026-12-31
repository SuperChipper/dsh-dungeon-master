import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionManagerHarness, sessionSignal } from '../../tests/session-manager-harness.ts';
import { personaCommand } from '../commands/persona.ts';
import { newCommand } from '../commands/session.ts';
import { PersonaHandoffStore } from '../features/persona-handoff.ts';
import { PersonaSwitch } from '../features/persona-switch.ts';
import { appendGroupMessage, readHistoryCursor, readGroupMessagesAfter, writeHistoryCursor } from '../features/group-memory.ts';
import type { SessionEventLike } from './types.ts';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(scope: 'group' | 'c2c' = 'group') {
  const dir = mkdtempSync(join(tmpdir(), 'qq-restart-'));
  dirs.push(dir);
  vi.stubEnv('DSH_HOME', dir);
  const key = `qqbot:app:${scope}:peer`;
  const handoffs = new PersonaHandoffStore(dir);
  const source: SessionEventLike[] = Array.from({ length: 8 }, (_, i) => ({
    type: 'user/message', seq: i, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '原话-' + i }] },
  }));
  let active = 'original';
  let persona = 'p';
  const remembered = new Map([['p', active], ['q', 'old-q']]);
  let preset = 'old';
  const logs = new Map<string, SessionEventLike[]>([[active, source]]);
  logs.set('old-q', [{ type: 'user/message', seq: 0, data: { content: '过时的 Q 话题' } }]);
  const handle = (id: string, events: SessionEventLike[]) => ({
    agent: {
      id, status: 'idle', ctx: { get: () => undefined, on: vi.fn(() => () => {}) },
      session: {
        id, snapshotEvents: () => events, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
        append: (type: string, data: Record<string, unknown>) => events.push({ type, data, seq: events.length }),
        get surface() {
          const hidden = new Set(events.flatMap(e => e.type === 'compaction/summary' ? e.data?.shadowedSeqs as number[] : []));
          return { nodes: events.filter(e => ['user/message','assistant/message','tool/result'].includes(e.type) && !hidden.has(e.seq!)).map(e => e.seq!) };
        },
      },
      runMaintenance: async (fn: (signal: AbortSignal) => Promise<string>) => fn(new AbortController().signal),
      send: vi.fn((message, target, wake) => {
        expect([target, wake]).toEqual(['next-step', false]);
        events.push({ type: 'agent/inbox/spliced', seq: events.length, data: { inserted: [message] } });
      }),
      cancel: vi.fn(),
    },
    dispose: vi.fn(async () => {}),
  });
  const create = vi.fn(async ({ sessionId }) => {
    const events: SessionEventLike[] = [];
    logs.set(sessionId, events);
    return handle(sessionId, events);
  });
  const resume = vi.fn(async ({ resumeSessionId }) => {
    const events = logs.get(resumeSessionId);
    if (!events) throw new Error('session not found');
    return handle(resumeSessionId, events);
  });
  const stream = vi.fn(async function* (_request: { system: string; messages: { content: { text: string }[] }[] }) {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '早期工作摘要' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const failSummary = () => stream.mockImplementationOnce(async function* () { throw new Error('offline'); });
  const compactNow = vi.fn();
  const services = new Map<string, unknown>([
    ['agentPresets', { resolve: async (id: string) => ({ id }), mount: vi.fn() }],
    ['llm', { stream }], ['compaction', { compactNow }],
  ]);
  const make = () => createSessionManagerHarness({
    config: { appId: 'app' },
    ctx: { get: (name: string) => services.get(name) }, agents: { get: vi.fn(), create, resume },
    personaStore: { handoffs, currentId: () => persona, list: () => [],
      sessionFor: (_peer: string, who: string) => remembered.get(who),
      rememberSession: (_peer: string, who: string, id: string) => remembered.set(who, id),
      select: (_peer: string, who: string) => { persona = who; },
    },
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    modelResolver: {
      getSessionId: () => active, setSessionId: (_key: string, id: string) => { active = id; },
      getPreset: () => preset, setPreset: (_key: string, id: string) => { preset = id; },
      getEffectiveRoute: () => ({ provider: 'p', model: 'm' }), getOverride: vi.fn(), getResumeRoute: vi.fn(), setOverride: vi.fn(),
    },
  });
  const manager = make();
  const open = (m = manager) => m.getOrCreate(scope, 'peer', 'owner', { scope, targetId: 'peer' });
  const run = (raw = '') => newCommand({ manager } as never).handler({
    message: { kind: scope, senderId: scope === 'group' ? 'owner' : 'peer', groupOpenid: 'peer' }, command: { raw },
  } as never);
  const swap = (who: string) => manager.switchPersona('peer', who, scope);
  const say = (text: string) => {
    const events = logs.get(active)!;
    for (const e of [...events]) {
      if (e.type !== 'agent/inbox/spliced') continue;
      for (const msg of e.data?.inserted as Record<string, unknown>[]) {
        if (!events.some(item => item.type === 'user/message' && item.data === msg)) {
          events.push({ type: 'user/message', seq: events.length, data: msg });
        }
      }
    }
    events.push({ type: 'user/message', seq: events.length, data: { content: text, source: { kind: 'user' } } });
  };
  const inbox = () => logs.get(active)!.flatMap(e => e.type === 'agent/inbox/spliced'
    ? (e.data?.inserted as { content: { text: string }[] }[]).map(m => m.content[0]!.text) : []);
  const rebind = (id: string) => { active = id; };
  return { manager, make, key, failSummary, open, run, handoffs, source, create, resume, compactNow, stream, logs, current: () => active, rebind, swap, say, inbox, services };
}

function addLongHistory(h: ReturnType<typeof fixture>) {
  for (let i = 0; i < 20; ++i) {
    const content = '首段证据-' + i + 'a'.repeat(11_000) + '尾部证据-' + i;
    h.source.push({ type: 'tool/result', seq: h.source.length, data: { message: { content } } });
  }
}

describe('私聊交接和重开', () => {
  it.each(['inbound', 'compact'])('切到冷态人设后重载，Web 先打开历史，%s 首用前同步目标模型', async first => {
    const h = fixture('c2c');
    await h.open();
    expect(await h.swap('q')).toBe('ok');
    const manager = h.make();
    const route = { provider: 'own', model: 'target' };
    vi.spyOn(manager['modelResolver'], 'getEffectiveRoute').mockReturnValue(route);
    const { agent } = await h.resume({ resumeSessionId: h.current() });
    vi.mocked(manager['agents'].get).mockReturnValue(agent as never);
    const history = h.logs.get(h.current())!;
    expect(history.some(e => e.type === 'model/selection')).toBe(false);
    if (first === 'compact') {
      h.compactNow.mockImplementationOnce(() => {
        expect(history.at(-1)).toMatchObject({ type: 'model/selection', data: route });
        return null;
      });
      expect(await manager.compact('c2c', 'peer')).toMatchObject({ ok: true });
      expect(h.compactNow).toHaveBeenCalledOnce();
    }
    await h.open(manager);
    expect(history.filter(e => e.type === 'model/selection').map(e => e.data)).toEqual([route]);
  });

  it('临时恢复后压缩锁已被占用，不修改选模历史', async () => {
    const h = fixture('c2c');
    vi.spyOn(h.manager['modelResolver'], 'getEffectiveRoute').mockReturnValue({ provider: 'new', model: 'new' });
    const resume = h.resume.getMockImplementation()!;
    h.resume.mockImplementationOnce(async args => {
      h.manager['transitions'].compacting.add(h.key);
      return resume(args);
    });
    expect(await h.manager.compact('c2c', 'peer')).toEqual({ ok: false, reason: 'busy' });
    expect(h.source.some(e => e.type === 'model/selection')).toBe(false);
    expect(h.compactNow).not.toHaveBeenCalled();
  });

  it('/new 冷恢复只提取内容，摘要使用当前人设路由，旧历史不追加选模', async () => {
    const h = fixture('c2c');
    const route = { provider: 'current', model: 'summary' };
    vi.spyOn(h.manager['modelResolver'], 'getEffectiveRoute').mockReturnValue(route);
    h.source.push({ type: 'tool/result', seq: 8, data: { message: { content: '补充材料' } } });
    await h.run();
    await vi.waitFor(() => expect(h.stream.mock.calls[0]?.[0]).toMatchObject(route));
    expect(h.source.some(e => e.type === 'model/selection')).toBe(false);
  });

  it('只把接收边界之后的聊天交给中文五节摘要，保留来源，忽略旧人格历史', async () => {
    const h = fixture('c2c');
    const summarize = vi.fn();
    h.services.set('compaction', { compactNow: h.compactNow, summarize });
    await h.open(); h.say('开始修交接');
    expect(await h.swap('q')).toBe('ok');
    await h.open(); h.say('刚刚的纠正');
    expect(await h.swap('p')).toBe('ok');
    const request = h.stream.mock.calls.at(-1)?.[0];
    expect(request?.system).toContain('用中文按以下顺序写五节');
    expect(request?.system).toContain('旧人格的身份、口癖');
    const body = request?.messages[0]?.content[0]?.text;
    expect(body).not.toContain('过时的 Q 话题');
    expect(body).toContain('刚刚的纠正');
    const { fromPersona, at, cursor } = h.handoffs.read(h.key).latest!;
    expect(fromPersona).toBe('q');
    expect(cursor.sessionId).toBe('old-q');
    expect(body).toContain(JSON.stringify({ fromPersona, at, cursor }));
    expect(summarize).not.toHaveBeenCalled();
    expect(h.compactNow).not.toHaveBeenCalled();
  });

  it('读取已有宿主摘要，无需发请求；切人设时仅作为背景重新整理', async () => {
    const h = fixture('c2c');
    h.source.push({ type: 'compaction/summary', seq: 8, data: {
      summary: [{ type: 'text', text: '## Primary Request and Intent' }], shadowedSeqs: [0, 1],
    } });
    await h.run();
    expect(h.stream).not.toHaveBeenCalled();
    expect(await h.swap('q')).toBe('ok');
    expect(h.stream).toHaveBeenCalledOnce();
    expect(JSON.stringify(h.stream.mock.calls[0])).toContain('## Primary Request and Intent');
    expect(h.handoffs.read(h.key).latest?.summary).toBe('早期工作摘要');
  });

  it('私聊摘要和旧句柄释放尚未完成时，健康的新会话已收到定时任务；换人设提示重试', async () => {
    const h = fixture('c2c');
    const old = await h.open();
    const summary = sessionSignal();
    const dispose = sessionSignal();
    vi.mocked(old.handle.dispose).mockImplementationOnce(() => dispose.promise);
    const edit = vi.fn(async () => ({ id: 'job' }));
    h.services.set('schedule', { edit, catalog: async () => [{
      id: 'job', status: 'active', sessionId: 'original',
      record: { kind: 'every', everySeconds: 600, title: '任务', prompt: '继续' },
    }] });
    vi.spyOn(h.manager, 'probeSessionHealth').mockResolvedValue('ok');
    h.source.push({ type: 'tool/result', seq: 8, data: { message: { content: 'old-tool-unique-data' } } });
    h.stream.mockImplementationOnce(async function* () {
      await summary.promise;
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '新摘要' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    try {
      await h.run();
      await vi.waitFor(() => expect(edit).toHaveBeenCalledExactlyOnceWith({
        id: 'job', action: 'update', patch: { target: { kind: 'session', sessionId: h.current() } },
      }));
      expect(old.handle.dispose).toHaveBeenCalledOnce();
      expect(await h.swap('q')).toBe('restart-pending');
      expect(h.handoffs.read(h.key).pending).toBeUndefined();
      await h.open();
      expect(h.inbox()[0]).toContain('原话-7');
      expect(h.stream.mock.calls[0]?.[0]).not.toHaveProperty('purpose', 'compaction');
    } finally { dispose.resolve(); summary.resolve(); }
    await vi.waitFor(() => expect(h.handoffs.read(h.key).window?.summary).toBe('新摘要'));
    expect(await h.swap('q')).toBe('ok');
    const retry = JSON.stringify(h.stream.mock.calls.at(-1)?.[0]?.messages);
    expect(retry).toContain('新摘要');
    expect(retry).not.toContain('old-tool-unique-data');
  });

  it('/new 后首次聊天前后都说明在补摘要，失败后不自动切换，手动重试可切', async () => {
    const h = fixture('c2c');
    const { manager } = h;
    manager.personaSwitch = new PersonaSwitch(manager, manager.personaStore!, { sendMarkdown: vi.fn() }, {} as never, console);
    const cmd = personaCommand({ manager } as never);
    const switchBack = () => cmd.handler({ message: { kind: 'c2c', senderId: 'peer' }, command: { raw: '默认' } } as never);
    const summary = sessionSignal();
    h.source.push({ type: 'tool/result', seq: 8, data: { message: { content: '待整理' } } });
    h.stream.mockImplementationOnce(async function* () { await summary.promise; throw new Error('offline'); });
    await h.run();
    const id = h.current();
    try {
      const notice = await switchBack();
      expect(notice).toContain('/new');
      expect(notice).not.toContain('正在回复');
      await h.open(); h.say('1');
      expect(await switchBack()).toBe(notice);
    } finally {
      summary.resolve();
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(h.current()).toBe(id);
    expect(h.stream).toHaveBeenCalledOnce();
    expect(await switchBack()).toContain('已切换到「默认」');
  });
});

describe('/new 交接', () => {
  it('空白后没有新对话，连续普通重开和重载仍保留同一群历史边界', async () => {
    const h = fixture();
    const add = (messageId: string) => appendGroupMessage('app', 'peer', { messageId, senderId: 'u', content: messageId, timestamp: Date.now() });
    add('before');
    await h.run('blank');
    add('after');
    await h.run();
    await h.make().startNewSession('group', 'peer', { handoff: true });
    const cursor = readHistoryCursor('app', 'peer');
    expect(cursor).toEqual({ sessionId: h.current(), messageId: 'before' });
    expect(readGroupMessagesAfter('app', 'peer', 10, cursor?.messageId).map(m => m.messageId)).toEqual(['after']);
  });

  it.each(['resume', 'create'])('会话 %s 尚未完成时重开返回忙，不能写入下一代的绑定', async mode => {
    const h = fixture();
    if (mode === 'create') await h.run();
    const expected = h.current();
    const gate = sessionSignal();
    const entering = sessionSignal();
    const open = mode === 'create' ? h.create : h.resume;
    const original = open.getMockImplementation()!;
    open.mockImplementationOnce(async opts => {
      entering.resolve();
      await gate.promise;
      return original(opts);
    });
    const pending = h.open();
    await entering.promise;
    try {
      expect(await h.run(mode === 'create' ? '' : 'blank')).toContain('尚未重开');
      expect(h.current()).toBe(expected);
    } finally { gate.resolve(); }
    expect((await pending).sessionId).toBe(expected);
    expect(await h.run('blank')).toContain('已开启空白会话');
    expect((await h.open()).sessionId).not.toBe(expected);
    expect(h.inbox()).toEqual([]);
  });

  it('挂载前再次核对偏好绑定，释放异步恢复出来的过期句柄', async () => {
    const h = fixture();
    const resume = h.resume.getMockImplementation()!;
    const dispose = vi.fn(async () => {});
    h.resume.mockImplementationOnce(async opts => {
      const loaded = await resume(opts);
      h.rebind('other');
      return { ...loaded, dispose };
    });
    await expect(h.open()).rejects.toMatchObject({ code: 'session-busy' });
    expect(dispose).toHaveBeenCalledOnce();
    expect(h.manager.size).toBe(0);
    expect((await h.open()).sessionId).toBe('other');
  });

  it('手动压缩占用维护阶段时普通与空白重开都返回忙', async () => {
    const h = fixture();
    const old = await h.open();
    const gate = sessionSignal();
    h.compactNow.mockImplementationOnce(async () => { await gate.promise; return null; });
    const compact = h.manager.compact('group', 'peer');
    try {
      await vi.waitFor(() => expect(h.compactNow).toHaveBeenCalledOnce());
      expect(old.agent.status).toBe('idle');
      expect(await h.run()).toContain('尚未重开');
      expect(await h.run('blank')).toContain('尚未重开');
      expect(old.agent.cancel).not.toHaveBeenCalled();
    } finally { gate.resolve(); await compact; }
    expect(await h.run()).toContain('已开启新会话');
  });

  it.each(['重开', '重试切换'])('切换被新消息中断后%s，修正不被自己的失败批次和接收水位吞掉', async action => {
    const h = fixture();
    await h.open();
    h.stream.mockImplementationOnce(async function* () {
      h.say('快照之后的纠正');
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '过期摘要' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    expect(await h.swap('q')).toBe('busy');
    expect(h.handoffs.delivery(h.key, 'p', 'original', true)).toBeUndefined();
    if (action === '重开') {
      await h.run(); await h.open();
      expect(h.inbox()).toHaveLength(1);
      expect(h.inbox()[0]).toContain('快照之后的纠正');
      expect(h.inbox()[0]?.match(/原话-7/g)).toHaveLength(1);
    } else {
      await h.open();
      expect(h.handoffs.read(h.key).covered.original).toBeUndefined();
      h.say('继续');
      expect(await h.swap('q')).toBe('ok');
      const request = JSON.stringify(h.stream.mock.calls.at(-1));
      expect(request).toContain('快照之后的纠正');
      // 上轮完成的前缀已成草稿，只需再读新增的纠正。
      expect(request).toContain('过期摘要');
      expect(JSON.stringify(h.stream.mock.calls).match(/原话-7/g)).toHaveLength(1);
      await h.open();
      expect(h.inbox()[0]).toContain('快照之后的纠正');
    }
  });

  it.each(['重开再换人设', '换人设再重开'])('%s 仍保留模型遗漏的工具任务号，空白重开清除任务号', async order => {
    const h = fixture();
    h.source.push({ type: 'tool/call', seq: 8, data: { callId: 'c1', name: 'pwsh' } },
      { type: 'tool/result', seq: 9, data: { message: { callId: 'c1', content: 'Job ID: job-123, status: running' } } });
    if (order === '重开再换人设') {
      await h.run();
      await vi.waitFor(() => expect(h.handoffs.read(h.key).window?.summary).toBe('早期工作摘要'));
      expect(h.handoffs.read(h.key).window?.tasks?.[0]?.id).toBe('job-123');
      expect(await h.swap('q')).toBe('ok');
    } else {
      expect(await h.swap('q')).toBe('ok');
      await h.open(); h.say('继续');
      expect(h.inbox()[0]).toContain('job-123');
      await h.run();
    }
    await h.open();
    expect(h.inbox()[0]).toContain('job-123');
    await h.run('blank'); await h.open(); h.say('新话题');
    await h.swap('p'); await h.open();
    expect(h.inbox().join('')).not.toContain('job-123');
  });

  it('摘要失败后无新增消息重开仍保留不完整标记，空白重开后不再提示', async () => {
    const h = fixture();
    h.source.push({ type: 'tool/result', seq: 8, data: { message: { content: '待整理' } } });
    h.failSummary();
    await h.run(); await h.open();
    expect(h.handoffs.read(h.key).window?.incomplete).toBe(true);
    await h.run(); await h.open(h.make());
    expect(h.inbox()[0]).toContain('摘要未完成');
    await h.run('blank');
    expect(h.handoffs.read(h.key).window).toBeUndefined();
  });

  it('长摘要首段已完成，新增一句滚动窗口再重开，只用原路由续写剩余部分', async () => {
    const h = fixture();
    await h.open();
    for (let i = 8; i < 25; i++) h.say('原话-' + i);
    addLongHistory(h);
    const gate = sessionSignal();
    h.stream.mockImplementationOnce(async function* () {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '首段草稿' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }).mockImplementationOnce(async function* () {
      await gate.promise;
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '过期的第二段' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    try {
      await h.run();
      await vi.waitFor(() => expect(h.stream).toHaveBeenCalledTimes(2));
      await h.open(); h.say('追加纠正');
      await h.manager.setModelOverride('group', 'peer', { provider: 'other', model: 'other' });
      await h.run();
      await vi.waitFor(() => expect(h.handoffs.read(h.key).window?.summary).toBe('早期工作摘要'));
      expect(h.stream).toHaveBeenCalledTimes(3);
      expect(h.stream.mock.calls[2]?.[0]).toMatchObject({ provider: 'p', model: 'm' });
      const last = JSON.stringify(h.stream.mock.calls[2]);
      expect(last).toContain('首段草稿');
      expect(last).toContain('尾部证据-19');
      expect(last).toContain('追加纠正');
      expect(last).not.toContain('首段证据-0');
    } finally { gate.resolve(); }
    await h.open();
    expect(h.handoffs.read(h.key).window?.incomplete).toBeUndefined();
    expect(h.inbox().join('')).not.toMatch(/过期的第二段|摘要未完成/);
  });

  it('宿主只压掉旧前缀时，窗口、保底和模型输入均保留未压掉的人设摘要', async () => {
    const h = fixture();
    const seed = h.handoffs.begin(h.key, 'q', { cursor: { sessionId: 'old-q', event: 9 }, transcript: '旧背景', recent: '换人设时的原话' });
    h.handoffs.complete(h.key, seed.id, 'PERSONA_SUM');
    await h.open(); h.say('当前窗口尾部');
    h.source.push({ type: 'compaction/summary', seq: h.source.length, data: {
      compactionId: 'compact-a', summary: [{ type: 'text', text: 'HOST_SUM' }], shadowedSeqs: [0, 1, 2, 3, 4, 5, 6, 7],
    } });
    h.source.push({ type: 'user/message', seq: h.source.length, data: {
      source: { kind: 'compact-checkpoint', compactionId: 'compact-a' }, content: 'HOST_SUM',
    } });
    h.source.push({ type: 'tool/result', seq: h.source.length, data: { message: { content: '工具证据' } } });
    h.failSummary();
    await h.run(); await h.open();
    const fallback = h.inbox().join('');
    const stored = h.handoffs.read(h.key).window?.summary ?? '';
    for (const text of [stored, fallback, JSON.stringify(h.stream.mock.calls[0])]) {
      expect(text.match(/PERSONA_SUM/g)).toHaveLength(1);
      expect(text.match(/HOST_SUM/g)).toHaveLength(1);
    }
    expect(fallback).toContain('当前窗口尾部');
    expect(fallback).not.toContain('原话-0');
  });

  it('首份摘要未完成时，新工具回合后重开也保留窗口之外的旧证据', async () => {
    const h = fixture();
    const { promise: gate, resolve: complete } = sessionSignal();
    h.stream.mockImplementationOnce(async function* () {
      await gate;
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '过期的迟到结果' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    await h.open();
    for (let i = 8; i < 25; i++) h.say('原话-' + i);
    await h.run(); await h.open();
    expect(h.inbox().join('')).not.toContain('原话-0');
    h.say('中间回合的新决定');
    const events = h.logs.get(h.current())!;
    events.push({ type: 'tool/result', seq: events.length, data: { message: { content: '新的工具证据' } } });
    try {
      await h.run();
      await h.open();
      const second = JSON.stringify(h.stream.mock.calls[1]);
      expect(second).toContain('原话-0');
      expect(second.match(/原话-24/g)).toHaveLength(1);
      expect(second).toContain('中间回合的新决定');
      expect(second).toContain('新的工具证据');
      expect(second.indexOf('原话-0')).toBeLessThan(second.indexOf('中间回合的新决定'));
    } finally { complete(); }
    await h.open();
    expect(h.inbox().join('')).not.toContain('过期的迟到结果');
  });

  it('先 /new 后立即切人设，首句前也能交出原话，切回时不再补发旧交接', async () => {
    const h = fixture();
    await h.run();
    expect(await h.swap('q')).toBe('ok');
    await h.open();
    expect(h.inbox().join('')).toContain('原话-7');
    expect(h.handoffs.read(h.key).restarts?.p).toBeUndefined();
    h.say('Q 刚说的');
    await h.swap('p');
    await h.open();
    expect(h.inbox()).toHaveLength(1);
    expect(h.inbox()[0]).toContain('Q 刚说的');
    expect(h.inbox()[0]).toContain('原话-7');
  });

  it('刚切人设即 /new，过时的目标历史不能覆盖新话题', async () => {
    const h = fixture();
    await h.open();
    await h.swap('q');
    await h.run();
    await h.open();
    const text = h.inbox().join('\n');
    expect(text).toContain('原话-7');
    expect(text.lastIndexOf('原话-7')).toBeGreaterThan(text.lastIndexOf('过时的 Q 话题'));
    expect(text.match(/原话-7/g)).toHaveLength(1);
  });

  it('两次重开中间产生新消息，滚动最近 20 条，不传嵌套的交接正文', async () => {
    const h = fixture();
    await h.open();
    for (let i = 8; i < 19; i++) h.say('原话-' + i);
    await h.run();
    await h.open();
    h.say('新话-A'); h.say('新话-B');
    h.failSummary();
    await h.run();
    await h.open();
    const text = h.inbox().join('\n');
    expect(text).not.toContain('原话-0');
    expect(text).toContain('原话-1');
    expect(text).toContain('原话-18');
    expect(text).toContain('新话-B');
    expect(text.match(/user\/message #/g)).toHaveLength(20);
    expect(text.match(/上一段会话的交接/g)).toHaveLength(1);
  });

  it('blank 后切出再切回，不恢复旧人设会话或把旧共同摘要送进新摘要', async () => {
    const h = fixture();
    const seed = h.handoffs.begin(h.key, 'q', { cursor: { sessionId: 'old-q', event: 1 }, transcript: '旧记录', recent: '旧原文' });
    h.handoffs.complete(h.key, seed.id, '空白以前的绝密材料');
    await h.run('blank'); await h.open(); h.say('现在的新决定');
    await h.swap('q'); await h.open();
    expect(h.current()).not.toBe('old-q');
    expect(JSON.stringify(h.stream.mock.calls)).not.toContain('空白以前的绝密材料');
    expect(h.inbox().join('')).toContain('现在的新决定');
    h.say('接着聊'); await h.swap('p'); await h.open();
    expect(JSON.stringify(h.logs.get(h.current()))).not.toMatch(/旧原文|过时的 Q 话题|空白以前的绝密材料/);
  });

  it('等待长摘要时首句可用，完成后只补摘要，补充不能重复', async () => {
    const h = fixture();
    const { promise: gate, resolve: done } = sessionSignal();
    h.stream.mockImplementationOnce(async function* () {
      await gate;
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '后来补充的要点' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    h.source.push({ type: 'tool/result', seq: 8, data: { message: { content: '依据' } } });
    await h.run();
    const first = h.open();
    try {
      await vi.waitFor(() => expect(h.inbox().join('')).toContain('原话-7'), { timeout: 500 });
      await first;
    } finally { done(); }
    await vi.waitFor(async () => { await h.open(); expect(h.inbox().join('')).toContain('后来补充的要点'); });
    await h.open();
    expect(h.inbox().join('').match(/后来补充的要点/g)).toHaveLength(1);
    expect(h.inbox().join('').match(/原话-7/g)).toHaveLength(1);
  });

  it('旧档恢复异常不换会话，不推进群游标', async () => {
    const h = fixture();
    writeHistoryCursor('app', 'peer', { sessionId: 'original', messageId: 'read' });
    h.resume.mockRejectedValueOnce(new Error('read failed'));
    expect(await h.run()).toContain('尚未重开');
    expect(h.current()).toBe('original');
    expect(readHistoryCursor('app', 'peer')?.sessionId).toBe('original');
  });

  it('已归档的会话没有交接时保留群游标，让新会话正常回灌群背景', async () => {
    const h = fixture();
    writeHistoryCursor('app', 'peer', { sessionId: 'original', messageId: 'read' });
    vi.spyOn(h.manager, 'isSessionArchived').mockReturnValue(true);
    await h.run();
    expect(h.current()).not.toBe('original');
    expect(h.resume).not.toHaveBeenCalled();
    expect(readHistoryCursor('app', 'peer')?.sessionId).toBe('original');
  });

  it('跨重载继续滚动，摘要失败也保留前一份背景摘要和两段原话', async () => {
    const h = fixture();
    h.source.push({ type: 'compaction/summary', seq: 8, data: { summary: [{ type: 'text', text: '原始摘要' }], shadowedSeqs: [0] } });
    await h.run(); await h.open(); h.say('新消息');
    const messages = h.logs.get(h.current())!;
    messages.push({ type: 'tool/result', seq: messages.length, data: { message: { content: '触发摘要' } } });
    h.stream.mockImplementationOnce(async function* () { throw new Error('synthetic failure'); });
    const reloaded = h.make();
    await reloaded.startNewSession('group', 'peer', { handoff: true });
    await h.open(reloaded);
    const text = h.inbox().join('');
    expect(text).toContain('原始摘要');
    expect(text).toContain('原话-7');
    expect(text).toContain('新消息');
    expect(text).not.toContain('原话-0');
  });

  it('空白重开取消旧任务，旧摘要即使晚到也不能回写', async () => {
    const h = fixture();
    const { promise: gate, resolve: done } = sessionSignal();
    h.stream.mockImplementationOnce(async function* () {
      await gate;
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '应作废的旧结果' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    h.source.push({ type: 'tool/result', seq: 8, data: { message: { content: '触发' } } });
    await h.run(); await h.open();
    await h.run('blank'); done();
    await h.open(); await h.open();
    expect(h.inbox()).toEqual([]);
    expect(h.handoffs.read(h.key).window).toBeUndefined();
    expect(h.handoffs.read(h.key).restarts).toBeUndefined();
  });

  it('重开后首句前进入跑团，停团后不能补发已作废交接', async () => {
    const h = fixture();
    await h.run();
    Object.assign(h.manager, { dndService: { active: () => ({}) } });
    await h.open();
    Object.assign(h.manager, { dndService: undefined });
    await h.open();
    expect(h.inbox()).toEqual([]);
  });

  it('更换预设只建立新会话，短对话无需模型；交接不嵌进用户消息、不重复投递', async () => {
    const h = fixture();
    const old = await h.open();
    await h.manager.setPresetOverride('group', 'peer', 'new-preset');
    expect(await h.run()).toContain('近期原话');
    const record = await h.open();
    expect(record.sessionId).not.toBe(old.sessionId);
    expect(h.create.mock.calls[0]![0].meta.agentPreset).toBe('new-preset');
    expect(h.create.mock.calls[0]![0].seed).toBeUndefined();
    const data = JSON.stringify(h.logs.get(h.current()));
    expect(data).toContain('qqbot-session-handoff');
    expect(data).toContain('原话-0');
    expect(data).toContain('原话-7');
    await h.open();
    expect(record.agent.send).toHaveBeenCalledOnce();
    expect(h.source).toHaveLength(8);
    expect(h.compactNow).not.toHaveBeenCalled();
    expect(h.stream).not.toHaveBeenCalled();
  });

  it('来源已回收，重开后首句前又重载，仍从磁盘接到一次原文', async () => {
    const h = fixture();
    await h.run();
    expect(h.resume.mock.calls[0]![0].resumeSessionId).toBe('original');
    const reloaded = h.make();
    const record = await h.open(reloaded);
    expect(record.agent.send).toHaveBeenCalledOnce();
    expect(JSON.stringify(h.logs.get(h.current()))).toContain('原话-7');
    expect(h.handoffs.read(h.key).restarts?.p).toBeUndefined();
    await h.open(h.make());
    expect(h.logs.get(h.current())).toHaveLength(1);
  });

  it('超过 20 条时沿用交接摘要并带原话，不改旧会话', async () => {
    const h = fixture();
    for (let i = 8; i < 25; i++) h.source.push({ type: 'user/message', seq: i, data: { content: '原话-' + i } });
    await h.run();
    await h.open();
    const data = JSON.stringify(h.logs.get(h.current()));
    expect(data).toContain('早期工作摘要');
    expect(data).toContain('原话-24');
    expect(data).not.toContain('原话-0');
    expect(h.stream).toHaveBeenCalledOnce();
    expect(h.compactNow).not.toHaveBeenCalled();
    expect(h.source).toHaveLength(25);
  });

  it('摘要失败仍保留上次摘要与当前原话；工具数据不能冒充用户原话', async () => {
    const h = fixture();
    h.failSummary();
    h.source.push({ type: 'compaction/summary', seq: 8, data: { summary: [{ type: 'text', text: '旧摘要' }], shadowedSeqs: [0] } },
      { type: 'tool/result', seq: 9, data: { message: { content: '私有工具结果' } } });
    await h.run();
    await h.open();
    const data = JSON.stringify(h.logs.get(h.current()));
    expect(data).toContain('旧摘要');
    expect(data).toContain('原话-7');
    expect(data).toContain('摘要未完成');
    expect(data).not.toMatch(/原话-0|私有工具结果/);
  });

  it('blank 不投递旧人设、原文或旧群历史，但不删除群档、也不挡重开后新消息', async () => {
    const h = fixture();
    const a = h.handoffs.begin(h.key, 'other', { cursor: { sessionId: 'prev', event: 2 }, transcript: '交接内容', recent: '旧原话' });
    h.handoffs.complete(h.key, a.id, '旧人设记忆');
    const add = (messageId: string) => appendGroupMessage('app', 'peer', { messageId, senderId: 'u', content: messageId, timestamp: Date.now() });
    add('before');
    await h.run('blank');
    add('after');
    await h.open(h.make());
    expect(h.logs.get(h.current())).toEqual([]);
    expect(h.handoffs.read(h.key).latest?.summary).toBe('旧人设记忆');
    const cursor = readHistoryCursor('app', 'peer')!;
    expect(cursor.sessionId).toBe(h.current());
    expect(readGroupMessagesAfter('app', 'peer', 14, cursor.messageId).map(x => x.messageId)).toEqual(['after']);
    expect(readGroupMessagesAfter('app', 'peer', 14, undefined)).toHaveLength(2);
    expect(h.stream).not.toHaveBeenCalled();
  });

  it('blank 后普通重开不能复活旧人格交接，后续新版本仍然可接收', async () => {
    const h = fixture();
    const seed = (text: string) => {
      const a = h.handoffs.begin(h.key, 'other', { cursor: { sessionId: 'other', event: 1 }, transcript: text, recent: '' });
      h.handoffs.complete(h.key, a.id, text);
    };
    seed('空白前旧事实');
    await h.run('blank');
    await h.open();
    await h.run();
    await h.open();
    expect(h.logs.get(h.current())).toEqual([]);
    seed('重开后新版本');
    await h.open();
    expect(JSON.stringify(h.logs.get(h.current()))).toContain('重开后新版本');
  });

  it('连续重开仍领取同一次尚未完成的摘要，不重复生成', async () => {
    const h = fixture();
    const { promise: gate, resolve: complete } = sessionSignal();
    h.stream.mockImplementationOnce(async function* () {
      await gate;
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '延迟送达的摘要' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    h.source.push({ type: 'tool/result', seq: 9, data: { message: { content: '生成摘要的依据' } } });
    await h.run();
    await h.run();
    complete();
    await h.open();
    expect(JSON.stringify(h.logs.get(h.current()))).toContain('延迟送达的摘要');
    expect(h.stream).toHaveBeenCalledOnce();
  });

  it('普通重开沿用群已读游标；紧接 blank 不可领取前一份交接', async () => {
    const h = fixture();
    writeHistoryCursor('app', 'peer', { sessionId: 'original', messageId: 'read' });
    await h.run();
    expect(readHistoryCursor('app', 'peer')).toEqual({ sessionId: h.current(), messageId: 'read' });
    await h.run('blank');
    await h.open();
    expect(h.logs.get(h.current())).toEqual([]);
  });

  it('忙碌时普通重开不丢掉进行中的工作，活动团不生成聊天交接', async () => {
    const h = fixture();
    const old = await h.open();
    Object.assign(old.agent, { status: 'running' });
    expect(await h.run()).toContain('尚未重开');
    expect(h.current()).toBe('original');
    Object.assign(old.agent, { status: 'idle' });
    Object.assign(h.manager, { dndService: { active: () => ({}) } });
    await h.run();
    expect(h.handoffs.read(h.key).restarts?.p).toBeUndefined();
    expect(h.stream).not.toHaveBeenCalled();
  });
});
