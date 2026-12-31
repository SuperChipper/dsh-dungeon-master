/** 管理会话偏好、主备路由和宿主模型目录。 */
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.ts';
import {
  getHostLlmCapabilities, getHostLlmRegistry, getHostService,
  type HostAgentModelSelection, type HostResolvedModelInfo,
} from '../host-adapter/index.ts';
import type { ChatScope, Logger } from '../types.ts';
import { PrefsStore } from './prefs-store.ts';
import { SettingsReader } from './settings-reader.ts';
import { normalizeModelRoute, type ModelEntry, type ModelRoute } from './types.ts';

export function scopeFromSessionKey(sessionKey: string): ChatScope {
  return sessionKey.includes(':group:') ? 'group' : 'c2c';
}

export class ModelResolver {
  private readonly prefs: PrefsStore;
  private readonly settings: SettingsReader;

  constructor(
    private readonly ctx: Context,
    private readonly config: ImQQBotConfig,
    private readonly logger?: Logger,
    currentPersona?: (key: string) => string,
    prefsPath?: string,
  ) {
    this.prefs = new PrefsStore(config.debug ? (msg) => this.logger?.debug(msg) : undefined, currentPersona, prefsPath);
    this.settings = new SettingsReader();
  }

  getEffectiveRoute(sessionKey: string, personaId?: string): ModelRoute | undefined {
    return this.getExplicitRoute(sessionKey, personaId) ?? this.resolveDefault(scopeFromSessionKey(sessionKey));
  }

  /** 手动绑定优先于全局故障转移；未命中时由调用方选择聊天默认。 */
  getExplicitRoute(sessionKey: string, personaId?: string): ModelRoute | undefined {
    return this.prefs.getOverride(sessionKey, personaId) ?? this.prefs.getFailover();
  }

  getResumeRoute(sessionKey: string, personaId?: string): ModelRoute | undefined {
    return this.getEffectiveRoute(sessionKey, personaId);
  }

  /** 故障转移单独持久化，清除后保留各会话的手动选择。 */
  setFailover(route: ModelRoute): void {
    this.prefs.setFailover(route);
  }

  getFailover(): ModelRoute | undefined {
    return this.prefs.getFailover();
  }

  clearFailover(): boolean {
    return this.prefs.clearFailover();
  }

  setOverride(sessionKey: string, route: ModelRoute, personaId?: string): void {
    this.prefs.setOverride(sessionKey, route, personaId);
  }

  clearOverride(sessionKey: string, personaId?: string): boolean {
    return this.prefs.clearOverride(sessionKey, personaId);
  }

  hasOverride(sessionKey: string, personaId?: string): boolean {
    return this.prefs.hasOverride(sessionKey, personaId);
  }

  getOverride(sessionKey: string, personaId?: string): ModelRoute | undefined {
    return this.prefs.getOverride(sessionKey, personaId);
  }

  getSessionId(sessionKey: string): string | undefined {
    return this.prefs.getSessionId(sessionKey);
  }

  setSessionId(sessionKey: string, sessionId: string): void {
    this.prefs.setSessionId(sessionKey, sessionId);
  }

  clearSessionId(sessionKey: string): void {
    this.prefs.clearSessionId(sessionKey);
  }

  findSessionKeyBySessionId(sessionId: string, keyPrefix?: string): string | undefined {
    return this.prefs.findSessionKeyBySessionId(sessionId, keyPrefix);
  }

  listKnownSessionKeys(keyPrefix?: string): string[] {
    return this.prefs.listKnownSessionKeys(keyPrefix);
  }

  getPreset(sessionKey: string): string | undefined {
    return this.prefs.getPreset(sessionKey);
  }

  setPreset(sessionKey: string, presetId: string): void {
    this.prefs.setPreset(sessionKey, presetId);
  }

  clearPreset(sessionKey: string): boolean {
    return this.prefs.clearPreset(sessionKey);
  }

  private configuredRoute(scope?: ChatScope): ModelRoute | undefined {
    const { groupProvider, groupModel, provider, model } = this.config;
    if (scope === 'group' && groupProvider && groupModel) {
      return { provider: groupProvider, model: groupModel };
    }
    return provider && model ? { provider, model } : this.settings.readDefaultRoute();
  }

  /** 路由必须有值，旧宿主会用 agent.options.model 展开系统提示。 */
  resolveDefault(scope?: ChatScope): ModelRoute {
    return this.configuredRoute(scope) ?? this.readFromHost()
      ?? { provider: 'deepseek-official', model: 'deepseek-v4-flash' };
  }

  /** Web 先广播选择再保存全局默认，跟随时不能把新选择固化为会话覆盖。 */
  isFollowingHostDefault(scope?: ChatScope): boolean {
    return this.configuredRoute(scope) === undefined && this.readFromHost() !== undefined;
  }

  private readFromHost(): ModelRoute | undefined {
    try {
      // 保留宿主的 provider/model 原值，只规范化推理档位。
      const service = getHostService<{ currentSelection?(): HostAgentModelSelection }>(this.ctx, 'agentDefaultModel');
      if (typeof service?.currentSelection !== 'function') return undefined;
      const selection = service.currentSelection();
      if (selection?.provider && selection.model) return normalizeModelRoute(selection);
    } catch (err) {
      if (this.config.debug) {
        this.logger?.debug(`ModelResolver: host service failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return undefined;
  }

  private getLlmService() {
    try {
      return getHostLlmRegistry(this.ctx);
    } catch (err) {
      this.logger?.warn(`ModelResolver: ctx.llm 服务访问失败: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** 单个提供方不可用时跳过，整个目录不可用时回退到 settings.yaml。 */
  async listModels(): Promise<ModelEntry[]> {
    const llm = this.getLlmService();
    if (!llm) return this.settings.readModels();

    try {
      const entries: ModelEntry[] = [];
      for (const provider of llm.listProviders()) {
        const providerId = typeof provider === 'string' ? provider : provider.id;
        try {
          const models = await llm.listModels(providerId);
          for (const model of models) {
            entries.push({ provider: providerId, id: model.id, name: model.name });
          }
        } catch (err) {
          this.logger?.debug(
            `ModelResolver: provider ${providerId} 模型列表获取失败: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (entries.length > 0) return entries;
    } catch (err) {
      this.logger?.warn(
        `ModelResolver: 动态发现模型失败，回退 settings.yaml: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return this.settings.readModels();
  }

  listProviders(): string[] {
    const providers = this.getLlmService()?.listProviders();
    return providers?.length
      ? providers.map(p => typeof p === 'string' ? p : p.id)
      : this.settings.readProviders();
  }

  async resolveModelInfo(provider: string, model: string): Promise<HostResolvedModelInfo | undefined> {
    const llm = getHostLlmCapabilities(this.ctx);
    if (typeof llm?.resolveModelInfo !== 'function') return undefined;
    try {
      return await llm.resolveModelInfo(provider, model);
    } catch (err) {
      this.logger?.debug(
        `ModelResolver: resolveModelInfo(${provider}/${model}) 失败: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  /** 旧宿主未提供 resolveCallConfig 时跳过校验。 */
  async validateCallConfig(route: ModelRoute): Promise<{ ok: true } | { ok: false; message: string }> {
    const llm = getHostLlmCapabilities(this.ctx);
    if (typeof llm?.resolveCallConfig !== 'function') return { ok: true };
    const normalized = normalizeModelRoute(route);
    try {
      await llm.resolveCallConfig(normalized);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
