/**
 * DSH 宿主非公开内部接口适配层。
 *
 * 将本插件依赖但尚未进入 `@deepseek-ai/dsh-*` 稳定公开契约的探测、强转与补丁
 * （`snapshotEvents` / `contentGeneration`、`suppressRuntimeContext`、`compactIfNeeded`
 * 猴子补丁、无类型 `ctx.on` / `ctx.inject` / `ctx.effect`）集中隔离在此模块，
 * 避免散落在业务代码里；后续宿主升级或官方提供对应钩子时，只需替换此适配器。
 */
import { symbols, type Context } from '@deepseek-ai/cordis';
import { installModelSelection, type ModelSelection } from '@deepseek-ai/dsh-agent';

/** 0.1 选择器的可变引用。0.4 由 agent.model 持有选择，不再导出旧引用类型。 */
export interface LegacyModelSelectionRef {
  current: ModelSelection | undefined;
  assembled: ModelSelection | undefined;
}

/** 仅用于无 agent.model 的旧宿主，保留双参数调用约定。 */
export const installLegacyModelSelection: (
  agentCtx: Context, selection: LegacyModelSelectionRef,
) => () => void = installModelSelection;

/** 宿主 Session 事件访问兼容接口（0.2.x 提供 snapshotEvents()，旧版暴露 events） */
export interface SessionEventsHostLike<T = unknown> {
  readonly events?: readonly T[];
  snapshotEvents?(): readonly T[];
}

/** 宿主 Session surface 状态接口（压缩或替换历史时 contentGeneration 递增） */
export interface SessionSurfaceHostLike {
  readonly surface?: {
    readonly contentGeneration?: number;
    readonly nodes?: readonly number[];
  };
}

interface HostCompactionTarget<TAgent> {
  compactIfNeeded?(agent: TAgent, trigger: string, signal?: AbortSignal): Promise<unknown>;
}

export interface HostEventsContextLike {
  on(
    event: string,
    handler: (...args: unknown[]) => unknown,
    options?: { global?: boolean; prepend?: boolean },
  ): unknown;
}

/** 宿主原生命令输入提示（对齐 `@deepseek-ai/dsh-commands` CommandInputDescriptor） */
export interface HostCommandInputDescriptor {
  readonly hint: string;
  readonly attachments?: boolean;
}

/** 宿主原生命令描述符（对齐 `@deepseek-ai/dsh-commands` CommandDescriptor） */
export interface HostCommandDescriptor {
  readonly definitionId?: string;
  readonly name: string;
  readonly description: string;
  readonly input?: HostCommandInputDescriptor;
}

/** 宿主原生命令执行结果（对齐 `@deepseek-ai/dsh-commands` CommandResult） */
export type HostCommandResult =
  | {
    readonly kind: 'success';
    readonly text?: string;
    readonly sourceEventSeq?: number;
  }
  | {
    readonly kind: 'error';
    readonly text: string;
  };

/** 宿主原生命令结算记录（对齐 `@deepseek-ai/dsh-commands` CommandExecution） */
export interface HostCommandExecution {
  readonly commandId: string;
  readonly result: HostCommandResult;
}

/** 宿主 `ctx.commands` 原生命令服务最小契约 */
export interface HostCommandsServiceLike {
  list(agent?: unknown): readonly HostCommandDescriptor[];
  find?(agent: unknown, name: string): unknown;
  execute(
    agent: unknown,
    line: string,
    submittedAttachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<HostCommandExecution | undefined>;
}

/** 宿主推理强度档位元数据（对齐 `@deepseek-ai/dsh-llm` LlmReasoningEffortInfo） */
export interface HostReasoningEffortInfo {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

/** 宿主模型推理能力描述（对齐 `@deepseek-ai/dsh-llm` LlmModelReasoningInfo） */
export interface HostModelReasoningInfo {
  readonly efforts: readonly HostReasoningEffortInfo[];
  readonly defaultEffort?: string;
}

/** 宿主精确模型元数据（对齐 `@deepseek-ai/dsh-llm` LlmResolvedModelInfo） */
export interface HostResolvedModelInfo {
  readonly provider: string;
  readonly id: string;
  readonly name?: string;
  readonly inputModalities?: readonly string[];
  readonly context?: { readonly contextWindow?: number };
  readonly reasoning?: HostModelReasoningInfo;
}

/** 宿主 `ctx.llm` 能力查询与配置校验最小契约 */
export interface HostLlmCapabilitiesLike {
  resolveModelInfo?(provider: string, model: string): Promise<HostResolvedModelInfo | undefined> | HostResolvedModelInfo | undefined;
  resolveCallConfig?(config: { provider: string; model: string; reasoningEffort?: string }): Promise<unknown> | unknown;
}

/** 宿主 Provider 列表项最小契约（兼容旧版纯字符串与新版 { id, name }） */
export interface HostLlmProviderInfo {
  readonly id: string;
  readonly name?: string;
}

/** 宿主模型目录角标最小契约（对齐 `@deepseek-ai/dsh-llm` LlmModelBadge） */
export interface HostLlmBadgeLike {
  readonly text: string | Readonly<Record<string, string>>;
  readonly tone?: string;
}

/** 宿主模型目录项最小契约（对齐 `@deepseek-ai/dsh-llm` LlmModelInfo） */
export interface HostLlmModelInfo {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly inputModalities?: readonly string[];
  readonly badge?: HostLlmBadgeLike;
}

/** 宿主 `ctx.llm` 模型目录查询最小契约 */
export interface HostLlmRegistryLike extends HostLlmCapabilitiesLike {
  listProviders(): readonly (HostLlmProviderInfo | string)[];
  listModels(providerId: string): Promise<readonly HostLlmModelInfo[]> | readonly HostLlmModelInfo[];
}

/** 宿主 `ctx.llm` 流式生成最小契约（供健康探测等轻量调用复用） */
export interface HostLlmStreamLike extends HostLlmCapabilitiesLike {
  stream(options: unknown): AsyncIterable<unknown>;
}

/** 0.2.x 宿主 Agent 原生模型选择结构（对齐 `@deepseek-ai/dsh-agent` ModelSelection） */
export interface HostAgentModelSelection {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

/** 0.2.x 宿主 `agent.model` 原生选择服务最小契约 */
export interface HostAgentModelLike {
  current(): Readonly<HostAgentModelSelection> | undefined;
  select(selection: Readonly<HostAgentModelSelection>): void;
}

/** 宿主 `ctx.schedule` 定时任务服务最小契约（与 `@deepseek-ai/dsh-schedule` 对齐） */
export interface HostScheduleServiceLike {
  edit(
    request: { id: string; action: 'update'; patch: { target: { kind: 'session'; sessionId: string } } },
    actorSessionId?: string,
  ): Promise<unknown>;
  catalog?(): Promise<readonly unknown[]>;
}

/** 宿主 `ctx.workspaceRegistry` 归档查询与恢复最小契约 */
export interface HostArchiveRegistryLike {
  readonly archivedSessionIds?: readonly string[];
  unarchiveSession?(sessionId: string): Promise<void>;
}

interface HostEffectContextLike {
  effect?(fn: () => (() => Promise<void> | void) | void, name?: string): unknown;
}

interface HostInjectContextLike {
  inject?(
    deps: readonly string[],
    callback: (scoped: Context & Record<string, unknown>) => void,
  ): { dispose?(): unknown } | void;
  get?(name: string): unknown;
}

function registerHostEvent(
  ctx: Context | HostEventsContextLike,
  event: string,
  handler: (...args: unknown[]) => unknown,
  options?: { global?: boolean; prepend?: boolean },
  retainDisposer?: (off: () => void) => void,
): boolean {
  const on = (ctx as unknown as Partial<HostEventsContextLike>).on;
  if (typeof on !== 'function') return false;
  const off = options === undefined
    ? on.call(ctx, event, handler)
    : on.call(ctx, event, handler, options);
  if (typeof off === 'function') retainDisposer?.(() => { off(); });
  return true;
}

/** 读取宿主 Context 根对象上的注入属性（如 `agents`、`logger`）。 */
export function readHostContextProp<T = unknown>(ctx: Context, key: string): T | undefined {
  return (ctx as unknown as Record<string, unknown>)[key] as T | undefined;
}

/** 安全按名获取可选宿主服务；服务未注入或访问抛错时返回 `undefined`。 */
export function getHostService<T = unknown>(ctx: Context, name: string): T | undefined {
  try {
    const get = (ctx as unknown as HostInjectContextLike).get;
    return typeof get === 'function' ? (get.call(ctx, name) as T | undefined) : undefined;
  } catch {
    return undefined;
  }
}

/** 只捕获上下文。凭据服务可能晚到或被重载，始终按当前插件作用域解析。 */
export function hostKeyResolver(ctx: Context) {
  return async (ref: string): Promise<string | undefined> => {
    const credentials = getHostService<{ resolve?(name: string): Promise<{ value?: string } | undefined> }>(ctx, 'credentials');
    return (await credentials?.resolve?.(ref))?.value;
  };
}

/** 安全获取宿主原生斜杠命令服务 `ctx.commands`（需同时提供 `list` 与 `execute`）。 */
export function getHostCommandsService(ctx: Context | undefined): HostCommandsServiceLike | undefined {
  if (ctx === undefined) return undefined;
  const svc = getHostService<Partial<HostCommandsServiceLike>>(ctx, 'commands');
  if (svc === undefined || typeof svc.list !== 'function' || typeof svc.execute !== 'function') {
    return undefined;
  }
  return svc as HostCommandsServiceLike;
}

/** 安全获取宿主 `ctx.llm` 模型能力查询与调用配置校验接口。 */
export function getHostLlmCapabilities(ctx: Context | undefined): HostLlmCapabilitiesLike | undefined {
  if (ctx === undefined) return undefined;
  const llm = getHostService<Partial<HostLlmCapabilitiesLike>>(ctx, 'llm');
  if (llm === undefined) return undefined;
  if (typeof llm.resolveModelInfo !== 'function' && typeof llm.resolveCallConfig !== 'function') {
    return undefined;
  }
  return llm;
}

/** 安全获取宿主 `ctx.llm` 模型目录注册表（要求同时具备 `listProviders` 与 `listModels`）。 */
export function getHostLlmRegistry(ctx: Context | undefined): HostLlmRegistryLike | undefined {
  if (ctx === undefined) return undefined;
  const llm = getHostService<Partial<HostLlmRegistryLike>>(ctx, 'llm');
  if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return undefined;
  }
  return llm as HostLlmRegistryLike;
}

/** 安全获取宿主 `ctx.llm` 流式接口（要求具备 `stream` 方法）。 */
export function getHostLlmStream<T = HostLlmStreamLike>(ctx: Context | undefined): T | undefined {
  if (ctx === undefined) return undefined;
  const llm = getHostService<Partial<HostLlmStreamLike>>(ctx, 'llm');
  if (llm === undefined || typeof llm.stream !== 'function') {
    return undefined;
  }
  return llm as unknown as T;
}

/** 安全读取宿主 `agentDefaultModel.currentSelection()`（未挂载或失败时返回 `undefined`）。 */
export function readHostDefaultModelSelection(ctx: Context | undefined): HostAgentModelSelection | undefined {
  if (ctx === undefined) return undefined;
  const svc = getHostService<{
    currentSelection?: () => Partial<HostAgentModelSelection> | undefined;
  }>(ctx, 'agentDefaultModel');
  if (typeof svc?.currentSelection !== 'function') return undefined;
  try {
    const sel = svc.currentSelection();
    if (!sel || typeof sel.provider !== 'string' || typeof sel.model !== 'string') return undefined;
    const provider = sel.provider.trim();
    const model = sel.model.trim();
    if (provider === '' || model === '') return undefined;
    const reasoningEffort = typeof sel.reasoningEffort === 'string' && sel.reasoningEffort.trim() !== ''
      ? sel.reasoningEffort.trim()
      : undefined;
    return reasoningEffort === undefined ? { provider, model } : { provider, model, reasoningEffort };
  } catch {
    return undefined;
  }
}

/** 读取 0.2.x 宿主原生 `agent.model` 接口；旧宿主未暴露时返回 `undefined`。 */
export function readAgentModelService(agent: unknown): HostAgentModelLike | undefined {
  if (agent === null || agent === undefined || typeof agent !== 'object') return undefined;
  const model = (agent as { model?: Partial<HostAgentModelLike> }).model;
  if (model === null || model === undefined || typeof model !== 'object') return undefined;
  if (typeof model.current !== 'function' || typeof model.select !== 'function') return undefined;
  return model as HostAgentModelLike;
}

/** 0.1.x 旧宿主 Web 控制器为单个 agent 持有的共享模型选择引用（仅在无 0.2.x `agent.model` 时兼容复用） */
export interface LegacyWebModelSelectionLike {
  current?: { provider: string; model: string; reasoningEffort?: string };
  assembled?: { provider: string; model: string; reasoningEffort?: string };
}

/** 读取 0.1.x 旧宿主 `sessionController.agents.selectionFor(agent)` 私有兼容入口；新版本或缺失时返回 `undefined`。 */
export function readLegacyWebModelSelection(
  ctx: Context | undefined,
  agent: unknown,
): LegacyWebModelSelectionLike | undefined {
  if (ctx === undefined || agent === null || agent === undefined) return undefined;
  const controller = getHostService<{
    agents?: { selectionFor?(target: unknown): LegacyWebModelSelectionLike | undefined };
  }>(ctx, 'sessionController');
  if (typeof controller?.agents?.selectionFor !== 'function') return undefined;
  try {
    return controller.agents.selectionFor(agent);
  } catch {
    return undefined;
  }
}

/** 安全获取宿主 `ctx.schedule` 定时任务服务（至少提供 `edit` 方法）。 */
export function getHostScheduleService(ctx: Context | undefined): HostScheduleServiceLike | undefined {
  if (ctx === undefined) return undefined;
  const svc = getHostService<Partial<HostScheduleServiceLike>>(ctx, 'schedule');
  if (svc === undefined || typeof svc.edit !== 'function') return undefined;
  return svc as HostScheduleServiceLike;
}

function getHostArchiveRegistry(ctx: Context | undefined): HostArchiveRegistryLike | undefined {
  if (ctx === undefined) return undefined;
  const registry = getHostService<HostArchiveRegistryLike>(ctx, 'workspaceRegistry');
  if (registry === undefined) return undefined;
  return Array.isArray(registry.archivedSessionIds) || typeof registry.unarchiveSession === 'function'
    ? registry
    : undefined;
}

/**
 * 同步探测会话是否被宿主归档（只读 `workspaceRegistry.archivedSessionIds`）。
 *
 * 每次现读（归档是宿主 UI 随时可写的状态，不缓存）；registry 缺失或抛错时优雅降级为 `false`。
 */
export function isHostSessionArchived(ctx: Context | undefined, sessionId: string): boolean {
  if (!sessionId) return false;
  try {
    const registry = getHostArchiveRegistry(ctx);
    if (registry === undefined) return false;
    const archived = registry.archivedSessionIds;
    return Array.isArray(archived) && archived.includes(sessionId);
  } catch {
    return false;
  }
}

/**
 * 通知宿主把会话从归档集合恢复（调用 `workspaceRegistry.unarchiveSession`）。
 *
 * 能力缺失或调用抛错时记录 warn 并返回 `false`，绝不上抛。
 */
export async function unarchiveHostSession(
  ctx: Context | undefined,
  sessionId: string,
  logger?: { warn?(msg: string): void },
): Promise<boolean> {
  if (!sessionId) return false;
  try {
    const registry = getHostArchiveRegistry(ctx);
    if (typeof registry?.unarchiveSession !== 'function') return false;
    await registry.unarchiveSession(sessionId);
    return true;
  } catch (err) {
    logger?.warn?.(`host adapter: unarchive failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** 尝试读取 Session 事件序列；未暴露任何事件源时返回 `undefined`。 */
export function tryReadSessionEvents<T = unknown>(session: SessionEventsHostLike<T> | undefined): readonly T[] | undefined {
  return session?.snapshotEvents?.() ?? session?.events;
}

/** 统一读取 Session 事件序列：优先使用宿主 0.2.x 的 `snapshotEvents()`，否则回退 `events`。 */
export function readSessionEvents<T = unknown>(session: SessionEventsHostLike<T> | undefined): readonly T[] {
  return tryReadSessionEvents(session) ?? [];
}

/** 读取 Session `surface.contentGeneration`（未暴露时按 `0` 处理）。 */
export function readSessionContentGeneration(session: SessionSurfaceHostLike | undefined): number {
  return session?.surface?.contentGeneration ?? 0;
}

/** 在 Cordis Context 上登记释放钩子，收敛跨版本 `.effect(...)` 弱类型强转。 */
export function registerHostEffect(
  ctx: Context,
  fn: () => (() => Promise<void> | void) | void,
  name?: string,
): void {
  (ctx as unknown as HostEffectContextLike).effect?.(fn, name);
}

/** 可选声明式注入宿主服务（服务未就绪时不阻塞，替换或卸载时自动对齐作用域生命周期）。 */
export function injectHostService<T = unknown>(
  ctx: Context,
  serviceName: string,
  callback: (service: T, scoped: Context) => void,
): void {
  const hostCtx = ctx as unknown as HostInjectContextLike;
  hostCtx.inject?.([serviceName], (scoped) => {
    const service = scoped[serviceName] as T | undefined;
    if (service !== undefined) callback(service, scoped);
  });
}

/** 监听宿主 `session/event` 持久化事件流。 */
export function onHostSessionEvent<TSession = unknown, TEvent = unknown>(
  ctx: Context,
  handler: (session: TSession, event: TEvent) => void,
): void {
  registerHostEvent(ctx, 'session/event', handler as (...args: unknown[]) => unknown);
}

/** 全局监听宿主 `agent/turn-stopping` 钩子。 */
export function onHostAgentTurnStopping<TAgent = unknown>(
  ctx: Context,
  handler: (payload: { agent: TAgent; signal: AbortSignal }) => Promise<void> | void,
): void {
  registerHostEvent(ctx, 'agent/turn-stopping', handler as (...args: unknown[]) => unknown, { global: true });
}

/** 全局监听宿主 `agent/assistant-stream` 瞬态流式帧。 */
export function onHostAssistantStream(
  ctx: Context,
  handler: (payload: unknown) => void,
): void {
  registerHostEvent(ctx, 'agent/assistant-stream', handler, { global: true });
}

/** 全局监听宿主 `agent/created` / `agent/disposed` 生命周期事件。 */
export function onHostAgentLifecycle<TAgent = unknown>(
  ctx: Context,
  event: 'agent/created' | 'agent/disposed',
  handler: (payload: { agent?: TAgent }) => void,
): void {
  registerHostEvent(ctx, event, handler as (...args: unknown[]) => unknown, { global: true });
}

/** 将问答监听与卸载绑定到同一份 Cordis 注册，兼容旧版本的字符串事件接口。 */
export function onHostQuestionRequest(
  ctx: Context | HostEventsContextLike,
  handler: (request: unknown, next: unknown) => unknown,
): (() => void) | undefined {
  let dispose: (() => void) | undefined;
  registerHostEvent(ctx, 'user-questions/request', handler, { global: true, prepend: true },
    (off) => { dispose = off; });
  return dispose;
}

/** 以全局前置瀑布监听宿主 `approval/request` 审批请求。 */
export function onHostApprovalRequest(
  ctx: Context | HostEventsContextLike,
  handler: (req: unknown, next: unknown) => unknown,
): void {
  registerHostEvent(ctx, 'approval/request', handler, { global: true, prepend: true });
}

/** 监听宿主 `tools/execute` 工具执行瀑布。 */
export function onHostToolsExecute<TExec = unknown, TResult = unknown>(
  ctx: Context,
  handler: (exec: TExec, next: () => Promise<TResult>) => Promise<TResult>,
): void {
  registerHostEvent(ctx, 'tools/execute', handler as (...args: unknown[]) => unknown);
}

/** Observe the final canonical outcome, including PTC sub-dispatches. */
export function onHostToolsResult<TExec = unknown, TResult = unknown>(
  ctx: Context,
  handler: (exec: TExec, result: TResult) => void,
): void {
  registerHostEvent(ctx, 'tools/result', handler as (...args: unknown[]) => unknown, { global: true });
}

/** 全局监听宿主 `tools/post-execute` 工具后处理瀑布。 */
export function onHostToolsPostExecute<TExec = unknown, TResult = unknown, TDecision = unknown>(
  ctx: Context,
  handler: (exec: TExec, result: TResult, next: () => Promise<TDecision>) => Promise<TDecision>,
): void {
  registerHostEvent(ctx, 'tools/post-execute', handler as (...args: unknown[]) => unknown, { global: true });
}

/** 监听宿主 `system-prompt/assemble` 组装瀑布。 */
export function onHostSystemPromptAssemble<TContext = unknown, TAssembled = unknown>(
  ctx: Context,
  handler: (assembly: unknown, context: TContext, next: () => Promise<TAssembled>) => Promise<TAssembled>,
): void {
  registerHostEvent(ctx, 'system-prompt/assemble', handler as (...args: unknown[]) => unknown);
}

/** 全局监听宿主 `agent/pre-step` 步前瀑布；宿主未暴露 `.on` 时返回 `false`。 */
export function onHostAgentPreStep<TPayload = unknown, TDecision = unknown>(
  ctx: Context,
  handler: (payload: TPayload, next: () => Promise<TDecision>) => Promise<TDecision>,
): boolean {
  return registerHostEvent(ctx, 'agent/pre-step', handler as (...args: unknown[]) => unknown, { global: true });
}

/** 全局监听宿主 `schedule/resolve-agent` 瀑布钩子，由插件按需恢复自有会话的 Agent；非自有会话须调用 `next()` 放行。 */
export function onHostScheduleResolveAgent<TAgent = unknown>(
  ctx: Context,
  handler: (sessionId: string, next: () => Promise<TAgent>) => Promise<TAgent>,
): boolean {
  return registerHostEvent(ctx, 'schedule/resolve-agent', handler as (...args: unknown[]) => unknown, { global: true });
}

/** 若子代理 `systemPrompt` 暴露了 `suppressRuntimeContext()`，则关闭其自动全量 runtime-context 注入。 */
export function suppressScopeRuntimeContext(scope: Context): boolean {
  const prompt = (scope as unknown as { get?(name: string): unknown }).get?.('systemPrompt') as
    | { suppressRuntimeContext?: () => unknown }
    | undefined;
  if (typeof prompt?.suppressRuntimeContext !== 'function') return false;
  prompt.suppressRuntimeContext();
  return true;
}

/**
 * 拦截宿主 `compaction` 服务的 `compactIfNeeded`，为指定短期子代理跳过自动压缩与溢出摘要重整。
 *
 * 注：宿主目前尚无 `autoCompact: false` 公开选项；这里显式通过 Cordis `symbols.original`
 * 解包单例并在卸载时按原始属性描述符无痕还原，待宿主补齐公开配置后即可移除此补丁。
 */
export function installHostCompactionGuard<TAgent = unknown>(
  ctx: Context,
  options: {
    shouldSkip(agent: TAgent, trigger: string): boolean;
    onSkipped?(agent: TAgent, trigger: string): void;
  },
): () => void {
  const restorer = new Set<() => void>();
  const attach = (rawService: unknown): (() => void) | undefined => {
    if (rawService === undefined || rawService === null || (typeof rawService !== 'object' && typeof rawService !== 'function')) {
      return undefined;
    }
    // 宿主 BasicCompactionEngine 的监听器绑定在原始实例 `this` 上，必须解包 Cordis 代理再拦截 `compactIfNeeded`。
    const target = ((rawService as Record<symbol, unknown>)[symbols.original] ?? rawService) as HostCompactionTarget<TAgent>;
    const ownDesc = Object.getOwnPropertyDescriptor(target, 'compactIfNeeded');
    const original = target.compactIfNeeded;
    if (typeof original !== 'function') return undefined;

    let active = true;
    const wrapped: NonNullable<HostCompactionTarget<TAgent>['compactIfNeeded']> = async (agent, trigger, signal) => {
      if (options.shouldSkip(agent, trigger)) {
        options.onSkipped?.(agent, trigger);
        return null;
      }
      return await original.call(target, agent, trigger, signal);
    };
    target.compactIfNeeded = wrapped;

    const undo = (): void => {
      if (!active) return;
      active = false;
      restorer.delete(undo);
      if (target.compactIfNeeded !== wrapped) return;
      if (ownDesc !== undefined) Object.defineProperty(target, 'compactIfNeeded', ownDesc);
      else delete (target as { compactIfNeeded?: unknown }).compactIfNeeded;
    };
    restorer.add(undo);
    return undo;
  };

  const hostCtx = ctx as unknown as HostInjectContextLike;
  let forkDispose: (() => void) | undefined;
  if (typeof hostCtx.inject === 'function') {
    const fork = hostCtx.inject(['compaction'], (scoped) => {
      registerHostEffect(scoped, () => attach(scoped.compaction), 'im-qqbot.combat-compaction-guard');
    });
    if (fork && typeof fork.dispose === 'function') {
      forkDispose = () => { void fork.dispose?.(); };
    }
  } else if (typeof hostCtx.get === 'function') {
    try {
      attach(hostCtx.get('compaction'));
    } catch {
      /* compaction 服务未加载时跳过 */
    }
  }

  return () => {
    for (const undo of [...restorer]) undo();
    forkDispose?.();
    forkDispose = undefined;
  };
}

/** 找出 agent.ctx 上的 dsh.scope key，确保 tools.view(scope) 与 tools.restrict() 使用完全一致的作用域键 */
export function getHostScopeKey(ctx: object): unknown {
  for (let cur: object | null = ctx; cur !== null; cur = Object.getPrototypeOf(cur)) {
    for (const sym of Object.getOwnPropertySymbols(cur)) {
      if (sym.description === 'dsh.scope') return (ctx as Record<symbol, unknown>)[sym];
    }
  }
  return undefined;
}
