/** 会话模型选择、推理档位、预设和主备切换。 */
import { SessionId } from '@deepseek-ai/dsh-session';
import { getHostService, readAgentModelService, type HostResolvedModelInfo } from '../host-adapter/index.ts';
import { scopeFromSessionKey } from '../model/model-resolver.ts';
import { normalizeModelRoute, type ModelEntry, type ModelRoute } from '../model/types.ts';
import type { ChatScope } from '../types.ts';
import type { SessionManager, SessionRuntime } from './session-manager.ts';
import { markLiveSelectionWatermark, normalizeOptionalEffort, sameModelRoute } from './session-model-selection.ts';
import type {
  AgentPresetsLike,
  DshAgent,
  PresetComposition,
  PresetEntry,
  PresetSwitchOutcome,
  ReasoningEffortChangeOutcome,
  ReasoningEffortSnapshot,
  SessionRecord,
} from './types.ts';

type Bot = Pick<SessionManager, 'sessionKey' | 'getEffectiveModel' | 'sessionIdFor' | 'combatAgents'>;
type State = Pick<SessionRuntime,
  | 'ctx' | 'config' | 'logger' | 'sessions' | 'agents' | 'currentSessionId'
  | 'modelSelection' | 'modelResolver' | 'personaRoutes' | 'transitions'
>;

export type EffortValidation =
  | { readonly ok: true; readonly effort: string }
  | {
    readonly ok: false;
    readonly reason: 'unsupported' | 'invalid' | 'rejected';
    readonly message: string;
    readonly available?: readonly string[];
  };

function routeLabel({ provider, model, reasoningEffort }: ModelRoute): string {
  return `${provider}/${model}` + (reasoningEffort ? ` (effort=${reasoningEffort})` : '');
}

export class SessionModels {
  constructor(private readonly bot: Bot, private readonly state: State) {}

  getPresetsService(): AgentPresetsLike | undefined {
    return getHostService<AgentPresetsLike>(this.state.ctx, 'agentPresets');
  }

  async resolvePersistedPreset(sessionId: string): Promise<string | undefined> {
    const persistence = getHostService<{ load(id: string): Promise<{ meta?: { agentPreset?: string } }> }>(
      this.state.ctx, 'sessionPersistence',
    );
    try {
      return (await persistence?.load(sessionId))?.meta?.agentPreset;
    } catch {
      return undefined;
    }
  }

  // resume/create 共享同一预设，已落盘的会话优先使用启动时锁定的 preset。
  async sessionPreset(key: string, sessionId: string): Promise<PresetComposition> {
    const preset = await this.resolvePersistedPreset(sessionId) ?? this.getEffectivePresetByKey(key);
    return this.composePreset(preset);
  }

  getEffectivePreset(scope: ChatScope, peerId: string): string | undefined {
    return this.getEffectivePresetByKey(this.bot.sessionKey(scope, peerId));
  }

  getEffectivePresetByKey(key: string): string | undefined {
    return this.state.modelResolver.getPreset(key) ?? this.state.config.preset;
  }

  async composePreset(presetId?: string): Promise<PresetComposition> {
    const presets = this.getPresetsService();
    if (!presets) return {};
    try {
      const { id } = await presets.resolve(presetId);
      return {
        agentPreset: id,
        setup: async (agentCtx) => { await presets.mount(agentCtx, id); },
      };
    } catch (err) {
      this.state.logger.warn(
        `im-qqbot: preset ${presetId ?? '(default)'} unavailable: ${err instanceof Error ? err.message : String(err)} — using host composition`,
      );
      return {};
    }
  }

  async listPresets(): Promise<PresetEntry[]> {
    const presets = this.getPresetsService();
    if (!presets) return [];
    try {
      const list = await presets.list();
      return list.map((p) => ({ id: p.id, name: p.name, description: p.description }));
    } catch (err) {
      this.state.logger.warn(`list presets failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  /** 只保存新会话的默认预设，避免给运行中的会话替换工具集。 */
  async setPresetOverride(scope: ChatScope, peerId: string, presetId: string): Promise<PresetSwitchOutcome> {
    const key = this.bot.sessionKey(scope, peerId);
    const presets = this.getPresetsService();
    if (!presets) return { ok: false, reason: 'unavailable' };
    try {
      const resolved = await presets.resolve(presetId);
      if (resolved.broken !== undefined) return { ok: false, reason: 'broken', message: resolved.broken };
    } catch (err) {
      return { ok: false, reason: 'unknown-preset', message: err instanceof Error ? err.message : String(err) };
    }

    this.state.modelResolver.setPreset(key, presetId);
    const hasActive = this.state.sessions.has(key);
    this.state.logger.info(
      `preset pref saved: key=${key} → ${presetId}${hasActive ? ' (active session locked, next session applies)' : ''}`,
    );
    return { ok: true, presetId };
  }

  async clearPresetOverride(scope: ChatScope, peerId: string): Promise<PresetSwitchOutcome> {
    const key = this.bot.sessionKey(scope, peerId);
    this.state.modelResolver.clearPreset(key);
    this.state.logger.info(`preset pref cleared: key=${key} (next session applies)`);
    return { ok: true };
  }

  getEffectiveModel(scope: ChatScope, peerId: string): ModelRoute | undefined {
    const key = this.bot.sessionKey(scope, peerId);
    return this.resolveRoute(key, peerId === '' ? undefined : this.findLiveMainAgent(key));
  }

  /** 先查本实例，插件重载后也能找到仍由宿主持有的主会话。 */
  findLiveMainAgent(key: string): DshAgent | undefined {
    const record = this.state.sessions.get(key);
    if (record) return record.agent;
    try {
      return this.state.agents.get(SessionId(this.state.currentSessionId(key)));
    } catch {
      return undefined;
    }
  }

  resolveRoute(key: string, agent?: DshAgent): ModelRoute | undefined {
    const live = agent && this.state.modelSelection.read(this.state.ctx, agent);
    return live ?? this.state.modelResolver.getEffectiveRoute(key);
  }

  /** 暂存记录或子代理优先使用自身路由，必要时再读取主会话。 */
  routeOf(record: SessionRecord): ModelRoute | undefined {
    const { sessionKey, agent } = record;
    if (this.state.sessions.get(sessionKey)?.agent === agent) return this.resolveRoute(sessionKey, agent);
    return this.state.modelSelection.read(this.state.ctx, agent) ?? this.bot.getEffectiveModel(record.scope, record.peerId);
  }

  /** 只在请求头与当前模型一致时借用其档位，避免子代理回退到不兼容的档位。 */
  public getEffectiveSessionRoute(
    record: SessionRecord,
  ): (Omit<ModelRoute, 'reasoningEffort'> & { reasoningEffort?: string | null }) | undefined {
    const route = this.routeOf(record);
    if (!route?.provider || !route.model) return undefined;
    const explicitEffort = normalizeOptionalEffort(route.reasoningEffort);
    const headerCfg = record.agent.session.requestHeader?.()?.config;
    const headerEffort = headerCfg?.provider === route.provider
      && headerCfg?.model === route.model
      ? normalizeOptionalEffort(headerCfg.reasoningEffort)
      : undefined;
    return { provider: route.provider, model: route.model, reasoningEffort: explicitEffort ?? headerEffort ?? null };
  }

  /** 就地换路由，下一步生效，不重建会话或迁移定时任务。 */
  async setModelOverride(scope: ChatScope, peerId: string, route: ModelRoute): Promise<boolean> {
    const key = this.bot.sessionKey(scope, peerId);
    const normalized = normalizeModelRoute(route);
    this.state.modelResolver.setOverride(key, normalized);
    this.state.personaRoutes.delete(key);

    const agent = this.findLiveMainAgent(key);
    if (!agent) {
      this.state.logger.info(`model pref saved (no active session): key=${key} → ${routeLabel(normalized)}`);
      return true;
    }

    const viaHostLive = !this.state.sessions.has(key);
    this.state.modelSelection.apply(this.state.ctx, agent, normalized);
    this.state.logger.info(
      `model switched in place: key=${key} → ${routeLabel(normalized)}`
      + (viaHostLive ? ' (via live host agent)' : '')
      + (agent.status === 'idle' ? '' : '（这一轮跑完生效）'),
    );
    return true;
  }

  async clearModelOverride(scope: ChatScope, peerId: string): Promise<ModelRoute | undefined> {
    const key = this.bot.sessionKey(scope, peerId);
    const had = this.state.modelResolver.clearOverride(key);
    const route = this.state.modelResolver.getEffectiveRoute(key);
    this.state.personaRoutes.delete(key);
    const targetAgent = this.findLiveMainAgent(key);
    if (!had) {
      const currentLive = targetAgent ? this.state.modelSelection.read(this.state.ctx, targetAgent) : undefined;
      if (targetAgent && route !== undefined && !sameModelRoute(currentLive, route)) {
        this.state.modelSelection.apply(this.state.ctx, targetAgent, route);
        this.state.logger.info(`model override 本来就没有，已将活跃会话重置到默认: key=${key} -> ${route.provider}/${route.model}`);
        return route;
      }
      markLiveSelectionWatermark(targetAgent);
      this.state.logger.info(`model override 本来就没有: key=${key}`);
      return route;
    }
    if (targetAgent) this.state.modelSelection.apply(this.state.ctx, targetAgent, route);
    const label = route === undefined ? '宿主默认' : `${route.provider}/${route.model}`;
    this.state.logger.info(`model override 已清除: key=${key} -> ${label}`);
    return route;
  }

  async validateModelEffort(provider: string, model: string, rawEffort: string): Promise<EffortValidation> {
    const info = await this.state.modelResolver.resolveModelInfo(provider, model);
    return this.checkEffort(provider, model, rawEffort, info);
  }

  /** 元数据缺失时由宿主校验自由输入，明确没有可选档位时直接拒绝。 */
  private async checkEffort(
    provider: string, model: string, rawEffort: string, info: HostResolvedModelInfo | undefined,
  ): Promise<EffortValidation> {
    const trimmed = rawEffort.trim();
    const efforts = info?.reasoning?.efforts ?? [];
    if (info !== undefined && efforts.length === 0) {
      return { ok: false, reason: 'unsupported', message: `模型 ${provider}/${model} 不支持切换推理强度。` };
    }
    const lower = trimmed.toLowerCase();
    const matched = efforts.find(item => item.id.toLowerCase() === lower || item.name.toLowerCase() === lower);
    if (efforts.length && !matched) {
      return {
        ok: false,
        reason: 'invalid',
        message: `模型 ${provider}/${model} 不支持推理档位 "${trimmed}"。`,
        available: efforts.map(item => item.id),
      };
    }

    const effort = matched?.id ?? trimmed;
    const validation = await this.state.modelResolver.validateCallConfig({ provider, model, reasoningEffort: effort });
    if (validation.ok) return { ok: true, effort };
    return {
      ok: false,
      reason: 'rejected',
      message: `宿主拒绝该推理强度配置：${validation.message}`,
      ...(efforts.length ? { available: efforts.map(item => item.id) } : {}),
    };
  }

  async inspectReasoningEffort(scope: ChatScope, peerId: string): Promise<ReasoningEffortSnapshot> {
    const current = this.bot.getEffectiveModel(scope, peerId);
    if (current === undefined) {
      return { efforts: [], metadataKnown: false };
    }
    const info = await this.state.modelResolver.resolveModelInfo(current.provider, current.model);
    const defaultEffort = info?.reasoning?.defaultEffort;
    const explicitEffort = current.reasoningEffort;
    const effectiveEffort = explicitEffort ?? defaultEffort;
    return {
      route: { provider: current.provider, model: current.model },
      ...(explicitEffort !== undefined ? { explicitEffort } : {}),
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      ...(effectiveEffort !== undefined ? { effectiveEffort } : {}),
      efforts: info?.reasoning?.efforts ?? [],
      metadataKnown: info !== undefined,
    };
  }

  /** 重置档位时沿用手动选择的模型，不给跟随默认的会话创建覆盖。 */
  async setReasoningEffort(
    scope: ChatScope,
    peerId: string,
    rawEffort: string | undefined,
  ): Promise<ReasoningEffortChangeOutcome> {
    const key = this.bot.sessionKey(scope, peerId);
    const initialSessionId = this.bot.sessionIdFor(scope, peerId);
    const current = this.bot.getEffectiveModel(scope, peerId);
    if (current === undefined) {
      return {
        ok: false,
        reason: 'no-route',
        message: '当前尚未确定模型路由，请先使用 /model 选择模型。',
      };
    }

    const { provider, model } = current;
    const info = await this.state.modelResolver.resolveModelInfo(provider, model);
    let resolvedEffort: string | undefined;
    if (rawEffort !== undefined) {
      const checked = await this.checkEffort(provider, model, rawEffort, info);
      if (!checked.ok) return checked;
      resolvedEffort = checked.effort;
    }

    // 异步校验/查元数据期间若 Web UI 切了模型或切了人设，拒绝以旧快照覆写，防止倒灌回旧模型
    const latestSessionId = this.bot.sessionIdFor(scope, peerId);
    const latestRoute = this.bot.getEffectiveModel(scope, peerId);
    if (
      this.state.transitions.personas.has(key) || latestSessionId !== initialSessionId
      || latestRoute?.provider !== provider || latestRoute?.model !== model
    ) {
      this.state.logger.info(
        `reasoning effort aborted (route changed mid-flight): key=${key} expected=${provider}/${model} actual=${latestRoute ? `${latestRoute.provider}/${latestRoute.model}` : 'none'}`,
      );
      return {
        ok: false,
        reason: 'rejected',
        message: '操作期间当前会话的模型或人设已变化，请重新执行 /effort。',
      };
    }

    const nextRoute = normalizeModelRoute({ provider, model, reasoningEffort: resolvedEffort });
    this.state.personaRoutes.delete(key);
    if (resolvedEffort !== undefined || this.state.modelResolver.hasOverride(key)) {
      this.state.modelResolver.setOverride(key, nextRoute);
    }

    const targetAgent = this.findLiveMainAgent(key);
    if (targetAgent !== undefined) {
      this.state.modelSelection.apply(this.state.ctx, targetAgent, nextRoute);
    }

    this.state.logger.info(
      `reasoning effort updated: key=${key} route=${provider}/${model} effort=${resolvedEffort ?? 'default'}`
      + (targetAgent === undefined ? ' (no active session)' : targetAgent.status === 'idle' ? '' : ' (next step)'),
    );

    return {
      ok: true,
      provider,
      model,
      ...(resolvedEffort !== undefined ? { effort: resolvedEffort } : {}),
      ...(info?.reasoning?.defaultEffort !== undefined ? { defaultEffort: info.reasoning.defaultEffort } : {}),
      activeSession: targetAgent !== undefined,
      busy: targetAgent?.status === 'running',
    };
  }

  private keyForModelSelection(sessionId: string): string | undefined {
    for (const record of this.state.sessions.values()) {
      if (record.sessionId === sessionId) return record.sessionKey;
    }
    const appId = this.state.config.appId?.trim();
    const prefix = appId ? `qqbot:${appId}:` : undefined;
    const key = this.state.modelResolver.findSessionKeyBySessionId(sessionId, prefix);
    if (key !== undefined && this.state.currentSessionId(key) === sessionId) return key;
    // 旧偏好可能只有 override/preset，未落盘派生的 sessionId。
    return this.state.modelResolver.listKnownSessionKeys(prefix).find(k => this.state.currentSessionId(k) === sessionId);
  }

  /** 将宿主 model/selection 写回会话偏好，跳过自身写入和战斗子代理。 */
  syncHostModelSelection(sessionId: string, rawData: unknown): boolean {
    if (!sessionId) return false;
    if (this.state.modelSelection.isApplying(sessionId)) return false;
    if (this.bot.combatAgents?.findSession?.(sessionId) !== undefined) return false;
    if (rawData === null || rawData === undefined || typeof rawData !== 'object') return false;

    const data = rawData as { provider?: unknown; model?: unknown; reasoningEffort?: unknown };
    const provider = typeof data.provider === 'string' ? data.provider.trim() : '';
    const model = typeof data.model === 'string' ? data.model.trim() : '';
    if (provider === '' || model === '') return false;
    const reasoningEffort = normalizeOptionalEffort(data.reasoningEffort);
    const nextRoute = reasoningEffort ? { provider, model, reasoningEffort } : { provider, model };

    const matchedKey = this.keyForModelSelection(sessionId);
    if (matchedKey === undefined) return false;

    // Web UI 已显式选择新模型，立即作废待应用的人设交接路由，避免下一条 QQ 消息把活会话覆写回旧模型
    this.state.personaRoutes.delete(matchedKey);
    const matchedAgent = this.state.sessions.get(matchedKey)?.agent
      ?? this.state.agents.get(SessionId(sessionId));
    markLiveSelectionWatermark(matchedAgent);

    if (!this.state.modelResolver.getFailover()) {
      const scope = scopeFromSessionKey(matchedKey);
      // 宿主先广播选择，再保存全局默认。跟随模式下不能把新选择固化成会话覆盖。
      const following = this.state.modelResolver.isFollowingHostDefault(scope);
      if (following || sameModelRoute(nextRoute, this.state.modelResolver.resolveDefault(scope))) {
        const cleared = this.state.modelResolver.clearOverride(matchedKey);
        if (cleared) {
          const reason = following ? 'following host default' : 'back to default';
          this.state.logger.info(`model pref cleared from host (${reason}): key=${matchedKey} sessionId=${sessionId} → ${nextRoute.provider}/${nextRoute.model}`);
        }
        return cleared;
      }
    }

    const existing = this.state.modelResolver.getOverride(matchedKey);
    if (sameModelRoute(existing, nextRoute)) return false;

    this.state.modelResolver.setOverride(matchedKey, nextRoute);
    this.state.logger.info(
      `model pref synced from host: key=${matchedKey} sessionId=${sessionId} → ${routeLabel(nextRoute)}`,
    );
    return true;
  }

  /** 恢复会话时只补齐显式路由。选择相同就不重复写入事件。 */
  syncExplicitRoute(record: SessionRecord): void {
    const explicit = this.state.modelResolver.getExplicitRoute(record.sessionKey);
    if (!explicit) return;
    const route = normalizeModelRoute(explicit);
    const current = readAgentModelService(record.agent)?.current() ?? record.agent.session.requestHeader?.()?.config;
    if (current?.provider === route.provider && current.model === route.model
      && normalizeOptionalEffort(current.reasoningEffort) === route.reasoningEffort) return;

    this.state.modelSelection.apply(this.state.ctx, record.agent, route);
    this.state.logger.info(`model route synced from prefs: key=${record.sessionKey} → ${routeLabel(route)}`);
  }

  /** 故障转移和恢复都跳过手动选模及忙碌的会话。恢复时按群聊、私聊分别取默认路由。 */
  private applyFailover(records: SessionRecord[], failover?: ModelRoute) {
    const { modelResolver, modelSelection, ctx, logger } = this.state;
    let switched = 0;
    let busy = 0;
    for (const { sessionKey, agent, scope } of records) {
      if (modelResolver.hasOverride(sessionKey)) continue;
      if (agent.status !== 'idle') {
        busy++;
        continue;
      }
      const route = failover ?? modelResolver.resolveDefault(scope);
      try {
        modelSelection.apply(ctx, agent, route);
        switched++;
      } catch (err) {
        const action = failover ? 'switchAllSessions' : 'clearFailoverRoute';
        logger.warn(`${action} 换路由失败: key=${sessionKey} err=${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { switched, busy };
  }

  async switchAllSessions(route: ModelRoute): Promise<number> {
    this.state.modelResolver.setFailover(route);
    const records = [...this.state.sessions.values()];
    const { switched, busy } = this.applyFailover(records, route);
    this.state.logger.info(
      `switchAllSessions: ${switched}/${records.length} 个会话 → ${route.provider}/${route.model}`
      + (busy > 0 ? `，${busy} 个正在跑、留到下次` : ''),
    );
    return switched;
  }

  async clearFailoverRoute(): Promise<number> {
    const had = this.state.modelResolver.clearFailover();
    const records = [...this.state.sessions.values()];
    if (had) this.applyFailover(records);
    this.state.logger.info(`clearFailoverRoute: ${had ? '已清除' : '本来就没有'}，${records.length} 个会话回到各自的默认路由`);
    return records.length;
  }

  getFailoverRoute(): ModelRoute | undefined {
    return this.state.modelResolver.getFailover();
  }

  async listAvailableModels(): Promise<ModelEntry[]> {
    return this.state.modelResolver.listModels();
  }

  listProviders(): string[] {
    return this.state.modelResolver.listProviders();
  }
}
