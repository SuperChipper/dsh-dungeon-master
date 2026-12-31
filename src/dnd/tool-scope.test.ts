import { describe, expect, it, vi } from 'vitest';
import { DndToolScope, hiddenDndTools, PAUSED_DND_TOOLS, type DndToolLevel } from '../plugins/dnd/tool-scope.ts';
import { CONSULT_FALLBACK_READONLY_TOOLS, CONSULT_READONLY_TOOLS, type DndToolDefinition, type DndToolView } from './tool-views.ts';

const ALL = ['dnd_roll', 'dnd_check', 'dnd_chronicle', 'dnd_prepare', 'dnd_end', 'dnd_lookup', 'dnd_character', 'dnd_resource', 'dnd_move'];

function setup(initial: DndToolLevel, options: { restrict?: boolean; fail?: boolean } = {}) {
  let level = initial;
  const service = {
    active: () => (level === 'active' ? {} : undefined),
    saved: () => (level === 'paused' ? {} : undefined),
  };
  /** 当前生效的各条限制（deny 名单） */
  const live: string[][] = [];
  const restrict = vi.fn((filter: { deny: readonly string[] }) => {
    if (options.fail === true) throw new Error('unknown tool name');
    const entry = [...filter.deny];
    live.push(entry);
    return () => { live.splice(live.indexOf(entry), 1); };
  });
  const agent = { ctx: { get: () => (options.restrict === false ? {} : { restrict }) } };
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const scope = new DndToolScope(service, ALL, logger as never);
  const record = { sessionKey: 'k', agent };
  return { scope, record, restrict, live, logger, set: (next: DndToolLevel) => { level = next; } };
}

describe('hiddenDndTools', () => {
  it('没团档全藏，停团可查账本、备团和写卡，开团全部可见', () => {
    expect(hiddenDndTools('none', ALL)).toEqual(ALL);
    expect(hiddenDndTools('active', ALL)).toEqual([]);
    expect(hiddenDndTools('paused', ALL)).toEqual(['dnd_roll', 'dnd_check', 'dnd_move']);
    for (const name of PAUSED_DND_TOOLS) expect(hiddenDndTools('paused', ALL)).not.toContain(name);
  });
});

describe('DndToolScope', () => {
  it('新会话没开团：一次把全部跑团工具藏起来；状态没变不重复操作', () => {
    const { scope, record, restrict, live } = setup('none');
    scope.sync(record);
    scope.sync(record);
    expect(restrict).toHaveBeenCalledTimes(1);
    expect(live).toEqual([ALL]);
  });

  it('开团后撤掉限制，停团后只留停团用的，再开团又全部可见', () => {
    const { scope, record, live, set } = setup('none');
    scope.sync(record);

    set('active');
    scope.sync(record);
    expect(live).toEqual([]);

    set('paused');
    scope.sync(record);
    expect(live).toEqual([['dnd_roll', 'dnd_check', 'dnd_move']]);

    set('active');
    scope.sync(record);
    expect(live).toEqual([]);
  });

  it('各会话互不影响', () => {
    const a = setup('none');
    const other = { sessionKey: 'k2', agent: { ctx: { get: () => ({ restrict: a.restrict }) } } };
    a.scope.sync(a.record);
    a.scope.sync(other);
    expect(a.restrict).toHaveBeenCalledTimes(2);
  });

  it('agent 一出现先全藏；QQ 会话建好记录后按团的状态放开', () => {
    const { scope, record, restrict, live, set } = setup('active');
    scope.hideAll(record.agent);
    scope.hideAll(record.agent);
    expect(restrict).toHaveBeenCalledTimes(1);
    expect(live).toEqual([ALL]);

    scope.sync(record);
    expect(live).toEqual([]);

    // 没开团的 QQ 会话：已经全藏了，不再动
    const idle = setup('none');
    idle.scope.hideAll(idle.record.agent);
    idle.scope.sync(idle.record);
    expect(idle.restrict).toHaveBeenCalledTimes(1);
    set('none');
  });

  it('hideAll 绝不抛错（挂在 agent/created 上，抛错会否决 agent 的创建）', () => {
    const failing = setup('none', { fail: true });
    expect(() => failing.scope.hideAll(failing.record.agent)).not.toThrow();
    const unsupported = setup('none', { restrict: false });
    expect(() => unsupported.scope.hideAll(unsupported.record.agent)).not.toThrow();
    expect(() => unsupported.scope.hideAll({ ctx: { get: () => { throw new Error('no tools service'); } } })).not.toThrow();
  });

  it('插件卸载时撤掉所有限制；已销毁的 agent 只丢记录不再撤', () => {
    const { scope, record, live } = setup('none');
    const gone = { ctx: record.agent.ctx };
    scope.hideAll(record.agent);
    scope.hideAll(gone);
    expect(live).toHaveLength(2);

    scope.release(gone);
    scope.disposeAll();
    // gone 的限制随它的作用域消失，不归这里撤；活着的那个被撤掉
    expect(live).toHaveLength(1);

    // 卸载后重新加载：对同一个 agent 重新来过，不受旧记录影响
    scope.sync(record);
    expect(live).toHaveLength(2);
  });

  it('宿主不支持或限制失败：只记一条警告，原有限制不动，下次还会再试', () => {
    const unsupported = setup('none', { restrict: false });
    unsupported.scope.sync(unsupported.record);
    expect(unsupported.logger.warn).toHaveBeenCalledTimes(1);

    const failing = setup('none', { fail: true });
    failing.scope.sync(failing.record);
    failing.scope.sync(failing.record);
    expect(failing.restrict).toHaveBeenCalledTimes(2);
    expect(failing.live).toEqual([]);
  });

  it('主 DM 在 full/narrative/paused/waiting 下均不可见 dnd_consult_dm，combat 视图放行空 deny', () => {
    const toolsList = [...ALL, 'dnd_srd', 'dnd_apply', 'dnd_position', 'dnd_consult_dm'];
    let level: DndToolLevel = 'active';
    let view: DndToolView = 'full';
    const service = {
      active: () => (level === 'active' ? {} : undefined),
      saved: () => (level === 'paused' ? {} : undefined),
    };
    const live: string[][] = [];
    const overlays = new Map<string, DndToolDefinition>();
    const makeDef = (name: string, props: string[]): DndToolDefinition => ({
      name,
      description: name,
      parameters: { type: 'object', properties: Object.fromEntries(props.map((p) => [p, { type: 'string' }])), additionalProperties: false },
      output: {},
      execute: vi.fn(async () => ({ text: 'ok' })),
    });
    const fullDefs = new Map<string, DndToolDefinition>([
      ['dnd_check', makeDef('dnd_check', ['character', 'type', 'skill', 'ability', 'dc'])],
      ['dnd_apply', makeDef('dnd_apply', ['target', 'damage'])],
      ['dnd_initiative', makeDef('dnd_initiative', ['action', 'participants'])],
      ['dnd_chronicle', makeDef('dnd_chronicle', ['action', 'text', 'kind', 'query', 'id', 'outcome'])],
    ]);
    const toolsSvc = {
      get: (name: string) => fullDefs.get(name),
      register: vi.fn((def: DndToolDefinition) => {
        overlays.set(def.name, def);
        return () => { if (overlays.get(def.name) === def) overlays.delete(def.name); };
      }),
      restrict: vi.fn((filter: { deny: readonly string[] }) => {
        const entry = [...filter.deny];
        live.push(entry);
        return () => { live.splice(live.indexOf(entry), 1); };
      }),
    };
    const agent = { ctx: { get: () => toolsSvc } };
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const scope = new DndToolScope(service, toolsList, logger as never, () => view);
    const record = { sessionKey: 'k', agent };

    // full 视图：隐藏 dnd_consult_dm
    scope.sync(record);
    expect(live).toEqual([['dnd_consult_dm']]);

    // narrative 视图：隐藏 dnd_position 与 dnd_consult_dm
    view = 'narrative';
    scope.sync(record);
    expect(live).toHaveLength(1);
    expect(live[0]).toContain('dnd_position');
    expect(live[0]).toContain('dnd_consult_dm');

    // paused 视图：PAUSED_DND_TOOLS 不含 dnd_consult_dm，因此仍隐藏
    expect(PAUSED_DND_TOOLS).not.toContain('dnd_consult_dm');
    level = 'paused';
    scope.sync(record);
    expect(live[0]).toContain('dnd_consult_dm');

    // combat 视图（战斗子代理自身）：deny 为空
    level = 'active';
    view = 'combat';
    scope.sync(record);
    expect(live).toEqual([]);
  });

  it('咨询期间只放行只读工具，切回主 DM 和卸载时均不触碰其他插件限制', async () => {
    const toolsList = [...ALL, 'dnd_srd', 'dnd_apply', 'dnd_position', 'dnd_consult_dm'];
    const service = { active: () => ({}), saved: () => undefined };
    const live: string[][] = [];
    const overlays = new Map<string, DndToolDefinition>();
    const fullChronicleExec = vi.fn(async (args: unknown) => ({ text: `ok:${JSON.stringify(args)}` }));
    const fullChronicle: DndToolDefinition = {
      name: 'dnd_chronicle',
      description: 'full chronicle',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'search', 'list', 'close'] },
          text: { type: 'string' },
          kind: { type: 'string' },
          query: { type: 'string' },
          id: { type: 'integer' },
          outcome: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {},
      execute: fullChronicleExec,
    };

    const scopeSym = Symbol('dsh.scope');
    const scopeKey = {};
    const residualData = new Map<symbol, { deny?: Set<string> }>([[Symbol('other-plugin'), { deny: new Set([...toolsList, 'write']) }]]);
    const onChange = vi.fn();
    const toolsSvc = {
      get: (name: string) => (name === 'dnd_chronicle' ? fullChronicle : undefined),
      register: vi.fn((def: DndToolDefinition) => {
        overlays.set(def.name, def);
        return () => { if (overlays.get(def.name) === def) overlays.delete(def.name); };
      }),
      restrict: vi.fn((filter: { deny: readonly string[] }) => {
        const entry = [...filter.deny];
        live.push(entry);
        return () => { live.splice(live.indexOf(entry), 1); };
      }),
      layers: {
        scoped: new Map([[scopeKey, { restrictions: { data: residualData }, isEmpty: () => false }]]),
        onChange,
      },
    };
    const agent = { ctx: { [scopeSym]: scopeKey, get: () => toolsSvc } };
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    let view: DndToolView = 'consult';
    const scope = new DndToolScope(service, toolsList, logger as never, () => view);
    const record = { sessionKey: 'k', agent };

    scope.sync(record);
    expect(live).toHaveLength(1);
    const denied = new Set(live[0]!);
    for (const allowed of CONSULT_READONLY_TOOLS) expect(denied.has(allowed)).toBe(false);
    for (const name of toolsList) {
      if (!CONSULT_READONLY_TOOLS.includes(name as typeof CONSULT_READONLY_TOOLS[number])) {
        expect(denied.has(name)).toBe(true);
      }
    }
    // consult 视图不触发残留限制清理
    expect(residualData.size).toBe(1);
    expect(onChange).not.toHaveBeenCalled();

    // 覆盖后的 dnd_chronicle 仅允许 search / list，拒绝 add / close / 写参数
    const overlaid = overlays.get('dnd_chronicle');
    expect(overlaid).toBeDefined();
    expect(Object.keys(overlaid!.parameters.properties)).toEqual(['action', 'query']);
    expect(overlaid!.parameters.properties.action).toEqual({ type: 'string', enum: ['search', 'list'] });
    await expect(overlaid!.execute({ action: 'search', query: '石像鬼' }, {} as never)).resolves.toEqual({ text: 'ok:{"action":"search","query":"石像鬼"}' });
    await expect(overlaid!.execute({ action: 'list' }, {} as never)).resolves.toEqual({ text: 'ok:{"action":"list"}' });
    await expect(overlaid!.execute({ action: 'add', text: '偷改' }, {} as never)).rejects.toThrow(/只读查询/);
    await expect(overlaid!.execute({ action: 'close', id: 1 }, {} as never)).rejects.toThrow(/只读查询/);
    await expect(overlaid!.execute({ action: 'list', bogus: true }, {} as never)).rejects.toThrow(/不认识的参数/);
    expect(fullChronicleExec).toHaveBeenCalledTimes(2);

    // 恢复 waiting 后，覆盖层被撤销且全部工具隐藏
    view = 'waiting';
    scope.sync(record);
    expect(overlays.has('dnd_chronicle')).toBe(false);
    expect(live).toEqual([toolsList]);

    view = 'full';
    scope.sync(record);
    scope.disposeAll();
    expect(live).toHaveLength(0);
    expect(residualData.size).toBe(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('旧宿主不支持 register 覆盖或覆写抛错时，consult 绝不回退 full，而是降级隐藏 dnd_chronicle', () => {
    const toolsList = [...ALL, 'dnd_srd', 'dnd_apply', 'dnd_consult_dm'];
    const service = { active: () => ({}), saved: () => undefined };
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

    // 情况 1：宿主无 tools.get / tools.register
    const live1: string[][] = [];
    const agent1 = {
      ctx: {
        get: () => ({
          restrict: (filter: { deny: readonly string[] }) => {
            const entry = [...filter.deny];
            live1.push(entry);
            return () => { live1.splice(live1.indexOf(entry), 1); };
          },
        }),
      },
    };
    const scope1 = new DndToolScope(service, toolsList, logger as never, () => 'consult');
    scope1.sync({ sessionKey: 'k1', agent: agent1 });
    expect(live1).toHaveLength(1);
    const denied1 = new Set(live1[0]!);
    for (const allowed of CONSULT_FALLBACK_READONLY_TOOLS) expect(denied1.has(allowed)).toBe(false);
    expect(denied1.has('dnd_chronicle')).toBe(true);
    expect(denied1.has('dnd_apply')).toBe(true);
    expect(denied1.has('dnd_consult_dm')).toBe(true);

    // 情况 2：宿主有 tools.get/register 但 register 抛错 -> 降级隐藏 dnd_chronicle，绝不放开全量工具
    const live2: string[][] = [];
    const agent2 = {
      ctx: {
        get: () => ({
          get: () => ({
            name: 'dnd_chronicle',
            description: 'chronicle',
            parameters: { type: 'object', properties: { action: { type: 'string' }, query: { type: 'string' } } },
            output: {},
            execute: vi.fn(),
          }),
          register: () => { throw new Error('register unsupported'); },
          restrict: (filter: { deny: readonly string[] }) => {
            const entry = [...filter.deny];
            live2.push(entry);
            return () => { live2.splice(live2.indexOf(entry), 1); };
          },
        }),
      },
    };
    const scope2 = new DndToolScope(service, toolsList, logger as never, () => 'consult');
    scope2.sync({ sessionKey: 'k2', agent: agent2 });
    expect(live2).toHaveLength(1);
    const denied2 = new Set(live2[0]!);
    expect(denied2.has('dnd_lookup')).toBe(false);
    expect(denied2.has('dnd_srd')).toBe(false);
    expect(denied2.has('dnd_chronicle')).toBe(true);
    expect(denied2.has('dnd_apply')).toBe(true);
    expect(denied2.has('dnd_consult_dm')).toBe(true);
  });
});
