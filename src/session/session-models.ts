/** 会话模型选择、推理档位、预设和主备切换。 */
import { SessionId } from '@deepseek-ai/dsh-session';
import { getHostService, type HostResolvedModelInfo } from '../host-adapter/index.ts';
import { scopeFromSessionKey } from '../model/model-resolver.ts';
import { normalizeModelRoute, type ModelEntry, type ModelRoute } from '../model/types.ts';
import type { ChatScope } from '../types.ts';
import type { SessionManager, SessionRuntime } from './session-manager.ts';
import { personaSession } from './persona-consult.ts';
import {
  coldPersonaSessions, markLiveSelectionWatermark, needsPersonaSync, newerHostSelection, normalizeOptionalEffort, sameModelRoute,
} from './session-model-selection.ts';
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

type Bot = Pick<SessionManager, 'sessionKey' | 'getEffectiveModel' | 'sessionIdFor' | 'combatAgents' | 'modelBinding' | 'getPersonaSwitchState' | 'personaStore'>;
type State = Pick<SessionRuntime,
  | 'ctx' | 'config' | 'logger' | 'sessions' | 'agents' | 'currentSessionId'
  | 'modelSelection' | 'modelResolver'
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
    const live = agent && !needsPersonaSync(agent) ? this.state.modelSelection.read(this.state.ctx, agent) : undefined;
    return live ?? this.state.modelResolver.getEffectiveRoute(key);
  }

  /** 暂存记录或子代理优先使用自身路由，必要时再读取主会话。 */
  routeOf(record: SessionRecord): ModelRoute | undefined {
    const { sessionKey, agent } = record;
    if (this.state.sessions.get(sessionKey)?.agent === agent) return this.resolveRoute(sessionKey, agent);
    return this.state.modelSelection.read(this.state.ctx, agent) ?? this.bot.getEffectiveModel(record.scope, record.peerId);
  }

  /** read 已在无选模时回退请求头。显式重置后不能再从历史头补回旧档位。 */
  getEffectiveSessionRoute(record: SessionRecord) {
    const route = this.routeOf(record);
    if (!route?.provider || !route.model) return undefined;
    return { provider: route.provider, model: route.model, reasoningEffort: normalizeOptionalEffort(route.reasoningEffort) ?? null };
  }

  /** 就地换路由，下一步生效，不重建会话或迁移定时任务。 */
  async setModelOverride(scope: ChatScope, peerId: string, route: ModelRoute): Promise<boolean> {
    const key = this.bot.sessionKey(scope, peerId);
    const normalized = normalizeModelRoute(route);
    this.state.modelResolver.setOverride(key, normalized);

    const agent = this.findLiveMainAgent(key);
    if (!agent) {
      coldPersonaSessions.add(this.state.currentSessionId(key));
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
    this.state.modelResolver.clearOverride(key);
    const route = this.syncPersonaModel(key, this.findLiveMainAgent(key));
    this.state.logger.info(`model override 已清除: key=${key} -> ${route ? routeLabel(route) : '宿主默认'}`);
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
    const changed = { ok: false, reason: 'rejected', message: '操作期间当前会话的模型或人设已变化，请重新执行 /effort。' } as const;
    if (this.bot.getPersonaSwitchState(scope, peerId) !== 'idle') return changed;
    const binding = this.bot.modelBinding(scope, peerId, true);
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
    if (this.bot.getPersonaSwitchState(scope, peerId) !== 'idle'
      || this.bot.modelBinding(scope, peerId, true) !== binding) return changed;

    const nextRoute = normalizeModelRoute({ provider, model, reasoningEffort: resolvedEffort });
    if (resolvedEffort !== undefined || this.state.modelResolver.hasOverride(key)) {
      this.state.modelResolver.setOverride(key, nextRoute);
    }

    const targetAgent = this.findLiveMainAgent(key);
    if (targetAgent !== undefined) {
      this.state.modelSelection.apply(this.state.ctx, targetAgent, nextRoute);
    } else coldPersonaSessions.add(this.state.currentSessionId(key));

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

  private hostResetReason(scope: ChatScope, route: ModelRoute, active: boolean): string | undefined {
    const { modelResolver } = this.state;
    if (modelResolver.getFailover()) return;
    // Web 先广播选模再保存宿主默认。仅活跃人设跟随该默认，非活跃人设要保留独立选择。
    if (modelResolver.isFollowingHostDefault(scope)) return active ? 'following host default' : undefined;
    if (sameModelRoute(route, modelResolver.resolveDefault(scope))) return 'back to default';
  }

  /** 只按当前代的真实绑定反查，不使用退休会话、派生候选 ID 或 Web 历史里的旧选模。 */
  private syncInactiveSelection(sessionId: string, route: ModelRoute): boolean {
    const store = this.bot.personaStore;
    if (!store) return false;
    const { modelResolver } = this.state;
    let match: { key: string; id: string; scope: ChatScope } | undefined;
    for (const { scope, peerId, activePersonaId, sessions } of store.listPeerSessions(sessionId)) {
      const key = this.bot.sessionKey(scope, peerId);
      const active = modelResolver.getSessionId(key);
      if (!active || active === sessionId || (sessions[activePersonaId] && sessions[activePersonaId] !== active)
        || this.bot.getPersonaSwitchState(scope, peerId) !== 'idle') continue;
      for (const [id, sid] of Object.entries(sessions)) {
        if (sid !== sessionId || id === activePersonaId || personaSession(store, key, peerId, id, scope) !== sid) continue;
        if (match) return false;
        match = { key, id, scope };
      }
    }
    if (!match) return false;
    const { key, id, scope } = match;
    const reason = this.hostResetReason(scope, route, false);
    if (reason) {
      if (!modelResolver.clearOverride(key, id)) return false;
    } else {
      if (sameModelRoute(modelResolver.getOverride(key, id), route)) return false;
      modelResolver.setOverride(key, route, id);
    }
    const action = reason ? `cleared from host (${reason})` : 'synced from host';
    this.state.logger.info(`model pref ${action}: key=${key} persona=${id} sessionId=${sessionId} → ${routeLabel(route)}`);
    return true;
  }

  /** 将宿主新增的 model/selection 写回会话偏好，跳过自身写入和战斗子代理。 */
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
    if (matchedKey === undefined) return this.syncInactiveSelection(sessionId, nextRoute);

    // 首挂前的新 Web 选择优先于早先的人设偏好。
    const scope = scopeFromSessionKey(matchedKey);
    const peer = matchedKey.slice(this.bot.sessionKey(scope, '').length);
    if (this.bot.getPersonaSwitchState(scope, peer) === 'recovering') return false;
    const matchedAgent = this.state.sessions.get(matchedKey)?.agent
      ?? this.state.agents.get(SessionId(sessionId));
    if (matchedAgent) markLiveSelectionWatermark(matchedAgent);
    else coldPersonaSessions.delete(sessionId);

    const reason = this.hostResetReason(scope, nextRoute, true);
    if (reason) {
      const cleared = this.state.modelResolver.clearOverride(matchedKey);
      if (cleared) {
        this.state.logger.info(`model pref cleared from host (${reason}): key=${matchedKey} sessionId=${sessionId} → ${routeLabel(nextRoute)}`);
      }
      return cleared;
    }

    const existing = this.state.modelResolver.getOverride(matchedKey);
    if (sameModelRoute(existing, nextRoute)) return false;

    this.state.modelResolver.setOverride(matchedKey, nextRoute);
    this.state.logger.info(
      `model pref synced from host: key=${matchedKey} sessionId=${sessionId} → ${routeLabel(nextRoute)}`,
    );
    return true;
  }

  /** 入站、定时唤醒和手动压缩在首次使用前共用同一套对账顺序。 */
  prepareSessionModel(key: string, agent: DshAgent, restored: boolean): void {
    if (restored) {
      this.syncPersonaModel(key, agent);
      return;
    }
    const { modelSelection, modelResolver, ctx } = this.state;
    modelSelection.adopt(ctx, agent);
    const recorded = newerHostSelection(agent);
    if (recorded && (!sameModelRoute(recorded, modelResolver.getFailover()) || modelResolver.hasOverride(key))) {
      this.syncHostModelSelection(agent.session.id, recorded);
    } else if (needsPersonaSync(agent)) {
      this.syncPersonaModel(key, agent);
    } else {
      markLiveSelectionWatermark(agent);
    }
  }

  /** 宿主恢复时历史选模优先于 agentOptions，未绑定的人设也要对齐到当前默认。 */
  syncPersonaModel(key: string, agent: DshAgent | undefined, personaId?: string): ModelRoute | undefined {
    const { modelResolver, modelSelection, ctx } = this.state;
    const route = modelResolver.getEffectiveRoute(key, personaId);
    if (!agent) {
      coldPersonaSessions.add(this.state.currentSessionId(key));
    } else if (route && !sameModelRoute(modelSelection.read(ctx, agent), route)) {
      modelSelection.apply(ctx, agent, route);
    } else {
      markLiveSelectionWatermark(agent);
    }
    return route;
  }

  /** 故障转移和恢复都跳过手动选模及忙碌的会话。恢复时按群聊、私聊分别取默认路由。 */
  private applyFailover(records: SessionRecord[], failover?: ModelRoute) {
    const { modelResolver, modelSelection, ctx, logger } = this.state;
    // 按 ID 标记尚未挂载的会话。不要推进存活 agent 的事件水位，否则会覆盖重载期间的新 Web 选择。
    const prefix = `qqbot:${this.state.config.appId}:`;
    for (const key of modelResolver.listKnownSessionKeys(prefix)) {
      if (this.state.sessions.has(key) || modelResolver.hasOverride(key)) continue;
      coldPersonaSessions.add(this.state.currentSessionId(key));
    }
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
