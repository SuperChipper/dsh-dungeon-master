import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { symbols, type Context } from '@deepseek-ai/cordis';
import { describe, expect, it, vi } from 'vitest';
import {
  ConfigSchema,
  DND_COMBAT_AGENT_DEFAULTS,
  FanartSchema,
  ModelFailoverSchema,
  ReverseImageSchema,
  SpeakSchema,
} from '../config.ts';
import {
  DEFAULT_CHAT_BASE_URL,
  DEFAULT_CHAT_KEY_REF,
  DEFAULT_CHAT_MODEL,
  DEFAULT_VIDEO_MODEL,
} from '../media/chat-gateway.ts';
import {
  getHostCommandsService,
  getHostLlmCapabilities,
  getHostLlmRegistry,
  getHostLlmStream,
  getHostScheduleService,
  getHostService,
  installHostCompactionGuard,
  isHostSessionArchived,
  onHostAgentLifecycle,
  onHostAgentPreStep,
  onHostApprovalRequest,
  onHostScheduleResolveAgent,
  onHostSystemPromptAssemble,
  onHostToolsExecute,
  onHostToolsPostExecute,
  readAgentModelService,
  readHostContextProp,
  readHostDefaultModelSelection,
  readLegacyWebModelSelection,
  readSessionContentGeneration,
  readSessionEvents,
  registerHostEffect,
  suppressScopeRuntimeContext,
  tryReadSessionEvents,
  unarchiveHostSession,
} from './index.ts';

describe('host-adapter', () => {
  it('tryReadSessionEvents 与 readSessionEvents 优先读取 snapshotEvents()，兼容回退 events', () => {
    const legacy = [{ type: 'user/message' }];
    const live = [{ type: 'assistant/message' }];
    expect(tryReadSessionEvents(undefined)).toBeUndefined();
    expect(readSessionEvents(undefined)).toEqual([]);
    expect(readSessionEvents({ events: legacy })).toEqual(legacy);
    expect(readSessionEvents({ events: legacy, snapshotEvents: () => live })).toEqual(live);
  });

  it('readSessionContentGeneration 缺失 surface 时安全返回 0', () => {
    expect(readSessionContentGeneration(undefined)).toBe(0);
    expect(readSessionContentGeneration({})).toBe(0);
    expect(readSessionContentGeneration({ surface: { contentGeneration: 7 } })).toBe(7);
  });

  it('suppressScopeRuntimeContext 仅在宿主提供该方法时触发并返回 true', () => {
    const suppress = vi.fn();
    expect(suppressScopeRuntimeContext({ get: () => ({ suppressRuntimeContext: suppress }) } as unknown as Context)).toBe(true);
    expect(suppress).toHaveBeenCalledTimes(1);
    expect(suppressScopeRuntimeContext({ get: () => ({}) } as unknown as Context)).toBe(false);
    expect(suppressScopeRuntimeContext({ get: () => undefined } as unknown as Context)).toBe(false);
  });

  it('installHostCompactionGuard 解包 symbols.original、拦截匹配 agent 并于释放时无痕还原', async () => {
    class FakeCompactionEngine {
      public readonly calls: Array<{ id: string; trigger: string }> = [];
      async compactIfNeeded(agent: { id: string }, trigger: string): Promise<string> {
        this.calls.push({ id: agent.id, trigger });
        return 'compacted';
      }
    }
    const rawEngine = new FakeCompactionEngine();
    const proxyEngine = { [symbols.original]: rawEngine };

    const disposers: Array<() => void> = [];
    const ctx = {
      inject: (_deps: string[], cb: (scoped: Record<string, unknown>) => void) => {
        cb({
          compaction: proxyEngine,
          effect: (fn: () => (() => void) | undefined) => {
            const cleanup = fn();
            if (cleanup) disposers.push(cleanup);
          },
        });
        return { dispose: () => { for (const d of disposers.splice(0)) d(); } };
      },
    } as unknown as Context;

    const skipped: string[] = [];
    const cleanup = installHostCompactionGuard<{ id: string }>(ctx, {
      shouldSkip: (agent) => agent.id.startsWith('combat-'),
      onSkipped: (agent, trigger) => skipped.push(`${agent.id}:${trigger}`),
    });

    // 原型方法被包了一层实例属性：跳过 combat-*，正常 agent 绑定正确 this 转发到原方法
    await expect(rawEngine.compactIfNeeded({ id: 'combat-1' }, 'auto')).resolves.toBeNull();
    await expect(rawEngine.compactIfNeeded({ id: 'main-1' }, 'auto')).resolves.toBe('compacted');
    expect(skipped).toEqual(['combat-1:auto']);
    expect(rawEngine.calls).toEqual([{ id: 'main-1', trigger: 'auto' }]);

    cleanup();
    // 清理后自有属性应被删掉、回到原型方法，且不再跳过 combat-*
    expect(Object.prototype.hasOwnProperty.call(rawEngine, 'compactIfNeeded')).toBe(false);
    await expect(rawEngine.compactIfNeeded({ id: 'combat-2' }, 'auto')).resolves.toBe('compacted');
    expect(rawEngine.calls).toEqual([
      { id: 'main-1', trigger: 'auto' },
      { id: 'combat-2', trigger: 'auto' },
    ]);
  });

  it('onHostAgentLifecycle 与 registerHostEffect 正确委托给 Context', () => {
    const on = vi.fn();
    const effect = vi.fn();
    const ctx = { on, effect } as unknown as Context;
    const handler = vi.fn();
    onHostAgentLifecycle(ctx, 'agent/created', handler);
    expect(on).toHaveBeenCalledWith('agent/created', handler, { global: true });

    const fn = () => () => {};
    registerHostEffect(ctx, fn, 'test.effect');
    expect(effect).toHaveBeenCalledWith(fn, 'test.effect');
  });

  it('readHostContextProp 与 getHostService 安全读取宿主属性与可选服务', () => {
    const fakeAgents = { list: [] };
    const ctx = {
      agents: fakeAgents,
      get: (key: string) => {
        if (key === 'broken') throw new Error('not ready');
        return key === 'llm' ? { ok: true } : undefined;
      },
    } as unknown as Context;

    expect(readHostContextProp(ctx, 'agents')).toBe(fakeAgents);
    expect(readHostContextProp(ctx, 'missing')).toBeUndefined();
    expect(getHostService<{ ok: boolean }>(ctx, 'llm')).toEqual({ ok: true });
    expect(getHostService(ctx, 'broken')).toBeUndefined();
    expect(getHostService({} as unknown as Context, 'llm')).toBeUndefined();
  });

  it('事件注册辅助正确绑定瀑布钩子，并在缺失 on 时安全跳过 agent/pre-step', () => {
    const on = vi.fn();
    const ctx = { on } as unknown as Context;
    const approval = vi.fn();
    const toolsExec = vi.fn(async () => ({}));
    const toolsPost = vi.fn(async () => ({ kind: 'continue' }));
    const assemble = vi.fn(async () => ({ sections: [] }));
    const preStep = vi.fn(async () => ({ kind: 'continue' }));

    onHostApprovalRequest(ctx, approval);
    expect(on).toHaveBeenCalledWith('approval/request', approval, { global: true, prepend: true });

    onHostToolsExecute(ctx, toolsExec);
    expect(on).toHaveBeenCalledWith('tools/execute', toolsExec);

    onHostToolsPostExecute(ctx, toolsPost);
    expect(on).toHaveBeenCalledWith('tools/post-execute', toolsPost, { global: true });

    onHostSystemPromptAssemble(ctx, assemble);
    expect(on).toHaveBeenCalledWith('system-prompt/assemble', assemble);

    expect(onHostAgentPreStep(ctx, preStep)).toBe(true);
    expect(on).toHaveBeenCalledWith('agent/pre-step', preStep, { global: true });
    expect(onHostAgentPreStep({} as unknown as Context, preStep)).toBe(false);

    const resolveSchedule = vi.fn(async (_sid: string, next: () => Promise<unknown>) => next());
    expect(onHostScheduleResolveAgent(ctx, resolveSchedule)).toBe(true);
    expect(on).toHaveBeenCalledWith('schedule/resolve-agent', resolveSchedule, { global: true });
    expect(onHostScheduleResolveAgent({} as unknown as Context, resolveSchedule)).toBe(false);
  });

  it('getHostCommandsService / getHostLlmCapabilities / getHostScheduleService / readAgentModelService 按契约校验能力', () => {
    const commands = { list: vi.fn(() => []), execute: vi.fn() };
    const llm = { resolveModelInfo: vi.fn(), resolveCallConfig: vi.fn() };
    const schedule = { edit: vi.fn(), catalog: vi.fn() };
    const ctx = {
      get: (name: string) => (
        name === 'commands' ? commands : name === 'llm' ? llm : name === 'schedule' ? schedule : undefined
      ),
    } as unknown as Context;

    expect(getHostCommandsService(ctx)).toBe(commands);
    expect(getHostCommandsService(undefined)).toBeUndefined();
    expect(getHostCommandsService({ get: () => ({ list: vi.fn() }) } as unknown as Context)).toBeUndefined();

    expect(getHostLlmCapabilities(ctx)).toBe(llm);
    expect(getHostLlmCapabilities({ get: () => ({}) } as unknown as Context)).toBeUndefined();

    expect(getHostScheduleService(ctx)).toBe(schedule);
    expect(getHostScheduleService(undefined)).toBeUndefined();
    expect(getHostScheduleService({ get: () => ({ catalog: vi.fn() }) } as unknown as Context)).toBeUndefined();
    expect(getHostScheduleService({ get: () => { throw new Error('missing'); } } as unknown as Context)).toBeUndefined();

    const model = { current: vi.fn(), select: vi.fn() };
    expect(readAgentModelService({ model })).toBe(model);
    expect(readAgentModelService({ model: { current: vi.fn() } })).toBeUndefined();
    expect(readAgentModelService(undefined)).toBeUndefined();

    const sharedSel = { current: { provider: 'a', model: 'b' }, assembled: undefined };
    const legacyCtx = {
      get: (name: string) => (name === 'sessionController' ? { agents: { selectionFor: () => sharedSel } } : undefined),
    } as unknown as Context;
    expect(readLegacyWebModelSelection(legacyCtx, { id: 'a1' })).toBe(sharedSel);
    expect(readLegacyWebModelSelection(undefined, { id: 'a1' })).toBeUndefined();
    expect(readLegacyWebModelSelection(
      { get: () => ({ agents: { selectionFor: () => { throw new Error('boom'); } } }) } as unknown as Context,
      { id: 'a1' },
    )).toBeUndefined();

    const registry = { listProviders: vi.fn(() => []), listModels: vi.fn(async () => []), stream: vi.fn() };
    const defaultSvc = {
      currentSelection: () => ({ provider: ' deepseek-official ', model: ' deepseek-v4-flash ', reasoningEffort: ' high ' }),
    };
    const regCtx = {
      get: (name: string) => (name === 'llm' ? registry : name === 'agentDefaultModel' ? defaultSvc : undefined),
    } as unknown as Context;
    expect(getHostLlmRegistry(regCtx)).toBe(registry);
    expect(getHostLlmRegistry({ get: () => ({ listProviders: vi.fn() }) } as unknown as Context)).toBeUndefined();
    expect(getHostLlmStream(regCtx)).toBe(registry);
    expect(getHostLlmStream({ get: () => ({ listProviders: vi.fn() }) } as unknown as Context)).toBeUndefined();
    expect(readHostDefaultModelSelection(regCtx)).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      reasoningEffort: 'high',
    });
    expect(readHostDefaultModelSelection({ get: () => ({ currentSelection: () => { throw new Error('boom'); } }) } as unknown as Context)).toBeUndefined();
  });

  it('isHostSessionArchived 与 unarchiveHostSession 现读 workspaceRegistry 并在缺失/异常时优雅降级', async () => {
    const archivedIds = ['sess-archived'];
    const unarchiveSession = vi.fn(async (sid: string) => {
      const idx = archivedIds.indexOf(sid);
      if (idx >= 0) archivedIds.splice(idx, 1);
    });
    const ctx = {
      get: (name: string) => (name === 'workspaceRegistry'
        ? { get archivedSessionIds() { return archivedIds; }, unarchiveSession }
        : undefined),
    } as unknown as Context;

    expect(isHostSessionArchived(ctx, 'sess-archived')).toBe(true);
    expect(isHostSessionArchived(ctx, 'sess-active')).toBe(false);
    expect(isHostSessionArchived(undefined, 'sess-archived')).toBe(false);

    expect(await unarchiveHostSession(ctx, 'sess-archived')).toBe(true);
    expect(unarchiveSession).toHaveBeenCalledWith('sess-archived');
    // 每次现读，取消归档后立即变 false
    expect(isHostSessionArchived(ctx, 'sess-archived')).toBe(false);

    // 能力缺失与抛错时返回 false 且记录 warn
    expect(await unarchiveHostSession({ get: () => undefined } as unknown as Context, 'sess-x')).toBe(false);
    const warn = vi.fn();
    const brokenCtx = {
      get: (name: string) => (name === 'workspaceRegistry'
        ? { unarchiveSession: vi.fn(async () => { throw new Error('disk locked'); }) }
        : undefined),
    } as unknown as Context;
    expect(await unarchiveHostSession(brokenCtx, 'sess-y', { warn })).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk locked'));
  });
});

function walkProductionTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkProductionTsFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

function walkTestTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTestTsFiles(full));
    else if (entry.name.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

describe('plugin boundary invariants', () => {
  it('业务代码禁止绕过 host-adapter 直接强转 ctx/scope 或触碰未公开宿主内部符号', () => {
    const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const guards: Array<[string, RegExp]> = [
      ['ctx/scope cast', /\b(?:this\.)?(?:ctx|scope)\s+as\s+unknown\b/],
      ['symbols.original', /\bsymbols\.original\b/],
      ['compactIfNeeded', /\bcompactIfNeeded\b/],
      ['suppressRuntimeContext', /\bsuppressRuntimeContext\b/],
      ['legacy selectionFor', /\bselectionFor\b/],
    ];

    const violations: string[] = [];
    for (const file of walkProductionTsFiles(srcRoot)) {
      const rel = relative(srcRoot, file).replace(/\\/g, '/');
      if (rel.startsWith('host-adapter/') || rel === 'client/host-adapter.ts') continue;
      const content = readFileSync(file, 'utf8');
      for (const [label, pattern] of guards) {
        if (pattern.test(content)) violations.push(`${rel} [${label}]`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('生产代码禁止为迁就残缺测试自检 typeof this.*，测试代码禁止手搓 *.prototype.*.call', () => {
    const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const violations: string[] = [];

    for (const file of walkProductionTsFiles(srcRoot)) {
      const rel = relative(srcRoot, file).replace(/\\/g, '/');
      const content = readFileSync(file, 'utf8');
      if (/\btypeof\s+this\./.test(content)) violations.push(`${rel} [typeof this.*]`);
    }

    for (const file of walkTestTsFiles(srcRoot)) {
      const rel = relative(srcRoot, file).replace(/\\/g, '/');
      if (rel === 'host-adapter/index.test.ts') continue;
      const content = readFileSync(file, 'utf8');
      if (/(?<!\bObject)\.prototype\.\w+\.call\(/.test(content)) violations.push(`${rel} [*.prototype.*.call]`);
      if (/\bSessionManager\.prototype\b/.test(content)) violations.push(`${rel} [SessionManager.prototype]`);
    }

    expect(violations).toEqual([]);
  });

  it('公开发包默认配置保持去个人化且非核心扩展工具默认关闭', () => {
    expect(FanartSchema({} as never).enabled).toBe(false);
    expect(ReverseImageSchema(undefined).enabled).toBe(false);
    expect(SpeakSchema(undefined).mode).toBe('edge');
    expect(SpeakSchema(undefined).endpoint).toBe('');

    const fullDefaults = ConfigSchema({} as never);
    expect(fullDefaults.fanart.enabled).toBe(false);
    expect(fullDefaults.reverseImage?.enabled).toBe(false);
    expect(fullDefaults.speak.mode).toBe('edge');
    expect('sing' in fullDefaults).toBe(false);

    const failover = ModelFailoverSchema({} as never);
    expect(failover.backupProvider).toBe('');
    expect(failover.backupModel).toBe('');
    expect(failover.backupApiKeyEnv).toBe('');

    expect(DND_COMBAT_AGENT_DEFAULTS.provider).toBe('');
    expect(DND_COMBAT_AGENT_DEFAULTS.model).toBe('');
    expect(DND_COMBAT_AGENT_DEFAULTS.reasoningEffort).toBe('');

    expect(DEFAULT_CHAT_BASE_URL).toBe('');
    expect(DEFAULT_CHAT_MODEL).toBe('');
    expect(DEFAULT_CHAT_KEY_REF).toBe('');
    expect(DEFAULT_VIDEO_MODEL).toBe('');
  });

  it('公开 bundle 模板 cordis.patch.yml 仅使用环境变量占位且不含私人渠道或音色映射', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const patchContent = readFileSync(join(repoRoot, 'cordis.patch.yml'), 'utf8');
    expect(patchContent).toMatch(/appId:\s*__FROM_ENV__/);
    expect(patchContent).toMatch(/appSecret:\s*__FROM_ENV__/);
    expect(patchContent).not.toMatch(/roleVoices|opencode\.ai|commandcode/i);

    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    expect(pkg.dependencies).not.toHaveProperty('playwright-core');
  });
});
