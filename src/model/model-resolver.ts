/**
 * ModelResolver — 统一的模型发现与路由解析
 *
 * 职责：
 *   1. 解析当前生效的默认模型路由
 *   2. 列出可用 providers 和模型
 *   3. 管理 per-peer 的模型偏好（委托 PrefsStore）
 *
 * 优先级（从高到低）：
 *   per-peer 偏好（~/.dsh-qqbot/model-prefs.json）
 *   > config 显式指定（cordis.yml 的 provider/model）
 *   > settings.yaml 的 agent-default-model（只读，作为默认兜底）
 *   > 宿主 agentDefaultModel 服务
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { normalizeModelRoute, type ModelRoute, type ModelEntry } from './types.ts';
import { PrefsStore } from './prefs-store.ts';
import { SettingsReader } from './settings-reader.ts';
import {
  getHostLlmCapabilities,
  getHostService,
  type HostResolvedModelInfo,
} from '../host-adapter/index.ts';

/** ctx.llm 服务的最小接口（listProviders 同步，listModels 异步） */
interface LlmServiceLike {
  listProviders(): Array<{ id: string; name: string }> | string[];
  listModels(providerId: string): Promise<readonly { id: string; name?: string }[]>;
}

export class ModelResolver {
  private readonly prefs: PrefsStore;
  private readonly settings: SettingsReader;
  private readonly ctx: Context;
  private readonly config: ImQQBotConfig;
  private readonly logger?: Logger;

  constructor(
    ctx: Context,
    config: ImQQBotConfig,
    logger?: Logger,
  ) {
    this.ctx = ctx;
    this.config = config;
    this.logger = logger;
    this.prefs = new PrefsStore(
      config.debug ? (msg) => this.logger?.debug(msg) : undefined,
    );
    this.settings = new SettingsReader();
  }

  /**
   * 获取指定 sessionKey 的有效模型路由（create 用）
   *
   * 优先级：per-peer 偏好 > config 显式指定 > settings.yaml > 宿主服务
   */
  getEffectiveRoute(sessionKey: string): ModelRoute | undefined {
    return this.getExplicitRoute(sessionKey) ?? this.resolveDefault(this.scopeOf(sessionKey));
  }

  /**
   * 只取「用户显式指定过」的路由：per-chat 覆盖 或 全局故障转移。
   *
   * 和 getEffectiveRoute 的区别是它不会回落到配置/宿主默认。会话是宿主里已有的活对象
   * （比如 web GUI 先 resume 过）时，只有显式偏好才该盖住它自己的路由——没有偏好就
   * 别去动用户在 GUI 里手选的模型。
   */
  getExplicitRoute(sessionKey: string): ModelRoute | undefined {
    return this.prefs.getOverride(sessionKey) ?? this.prefs.getFailover();
  }


  /** 从 sessionKey 推断 scope（qqbot:<appId>:<group|c2c>:<peerId>） */
  private scopeOf(sessionKey: string): "group" | "c2c" {
    return sessionKey.includes(":group:") ? "group" : "c2c";
  }

  /**
   * 全局故障转移：写一次，所有没被单独指定过模型的会话都跟着走。
   *
   * 之前切源是给每个会话逐个写 override，结果是「切过就回不来了」——
   * 那些 override 会永久压住配置默认，恢复时还得再写一遍才追得平。
   * 单独存一份之后，恢复只需要清掉它。
   */
  setFailover(route: ModelRoute): void {
    this.prefs.setFailover(route);
  }

  getFailover(): ModelRoute | undefined {
    return this.prefs.getFailover();
  }

  clearFailover(): boolean {
    return this.prefs.clearFailover();
  }

  /**
   * 获取 resume 时覆盖 session 的模型路由
   *
   * 优先级：per-peer 偏好 > cordis.yml 显式配置 > 默认链（settings.yaml > host）
   *
   * 这里不返回 undefined，因为未装 installModelSelection，system-prompt 的
   * {{model}} 变量直接读 agent.options.model——若无值会抛
   * "prompt variable {{model}} has no value for this assembly"。
   * 因此兜底到默认链，确保 agent.options.model 始终有值。
   */
  getResumeRoute(sessionKey: string): ModelRoute | undefined {
    const override = this.prefs.getOverride(sessionKey);
    if (override) return override;
    const failover = this.prefs.getFailover();
    if (failover) return failover;

    if (this.config.provider && this.config.model) {
      return { provider: this.config.provider, model: this.config.model };
    }

    return this.resolveDefault();
  }

  /**
   * 设置 per-peer 模型偏好并持久化到隔离文件
   */
  setOverride(sessionKey: string, route: ModelRoute): void {
    this.prefs.setOverride(sessionKey, route);
  }

  /**
   * 清除 per-peer 模型偏好并持久化
   */
  clearOverride(sessionKey: string): boolean {
    return this.prefs.clearOverride(sessionKey);
  }

  /**
   * 是否存在指定 session 的模型偏好
   */
  hasOverride(sessionKey: string): boolean {
    return this.prefs.hasOverride(sessionKey);
  }

  /**
   * 读取指定 sessionKey 的显式 per-peer 模型覆盖（无覆盖返回 undefined）
   */
  getOverride(sessionKey: string): ModelRoute | undefined {
    return this.prefs.getOverride(sessionKey);
  }

  /**
   * 获取指定 sessionKey 的最新 sessionId（fork 后记录，重启恢复用）
   */
  getSessionId(sessionKey: string): string | undefined {
    return this.prefs.getSessionId(sessionKey);
  }

  /**
   * 记录指定 sessionKey 的最新 sessionId（fork 后调用）并持久化
   */
  setSessionId(sessionKey: string, sessionId: string): void {
    this.prefs.setSessionId(sessionKey, sessionId);
  }

  /**
   * 清除指定 sessionKey 的 sessionId 记录
   */
  clearSessionId(sessionKey: string): void {
    this.prefs.clearSessionId(sessionKey);
  }

  /**
   * 按 sessionId 反查已持久化的 sessionKey（未命中返回 undefined）
   */
  findSessionKeyBySessionId(sessionId: string, keyPrefix?: string): string | undefined {
    return this.prefs.findSessionKeyBySessionId(sessionId, keyPrefix);
  }

  /**
   * 列出偏好账本中所有已知的 sessionKey（用于派生 sessionId 反查）
   */
  listKnownSessionKeys(keyPrefix?: string): string[] {
    return this.prefs.listKnownSessionKeys(keyPrefix);
  }

  /**
   * 获取指定 sessionKey 的 per-peer preset 覆盖
   */
  getPreset(sessionKey: string): string | undefined {
    return this.prefs.getPreset(sessionKey);
  }

  /**
   * 设置 per-peer preset 覆盖并持久化
   */
  setPreset(sessionKey: string, presetId: string): void {
    this.prefs.setPreset(sessionKey, presetId);
  }

  /**
   * 清除 per-peer preset 覆盖并持久化
   */
  clearPreset(sessionKey: string): boolean {
    return this.prefs.clearPreset(sessionKey);
  }

  /**
   * 解析默认模型路由（不含 per-peer 偏好）
   *
   * 优先级：config 显式指定 > settings.yaml（只读） > 宿主 agentDefaultModel
   * 最终兜底 deepseek-official/deepseek-v4-flash，确保 {{model}} 变量始终有值。
   */
  resolveDefault(scope?: "group" | "c2c"): ModelRoute {
    // 群聊可以单独指定一档更快的模型：群聊量大、回复短、对首字延迟敏感，
    // 私聊和长任务继续用配置里的默认档。
    if (scope === "group" && this.config.groupProvider && this.config.groupModel) {
      return { provider: this.config.groupProvider, model: this.config.groupModel };
    }
    if (this.config.provider && this.config.model) {
      return { provider: this.config.provider, model: this.config.model };
    }

    const fromSettings = this.settings.readDefaultRoute();
    if (fromSettings) return fromSettings;

    const fromHost = this.readFromHost();
    if (fromHost) return fromHost;

    return { provider: 'deepseek-official', model: 'deepseek-v4-flash' };
  }

  /**
   * 当前 scope 是否跟随宿主 `agentDefaultModel` 全局默认（而非静态配置/settings.yaml/兜底硬编码）。
   * 跟随宿主默认时，Web UI 切模型会先同步发 `model/selection` 再异步保存全局默认，
   * 不能拿事件瞬间的旧宿主默认把新选择固化为永久 per-peer override。
   */
  isFollowingHostDefault(scope?: 'group' | 'c2c'): boolean {
    if (scope === 'group' && this.config.groupProvider && this.config.groupModel) {
      return false;
    }
    if (this.config.provider && this.config.model) {
      return false;
    }
    if (this.settings.readDefaultRoute() !== undefined) {
      return false;
    }
    return this.readFromHost() !== undefined;
  }

  /**
   * 列出所有可用模型
   *
   * 优先走 ctx.llm 服务动态发现，服务不可用或失败时回退 settings.yaml 静态配置。
   */
  async listModels(): Promise<ModelEntry[]> {
    const llm = this.getLlmService();
    if (!llm) return this.settings.readModels();

    try {
      const providers = llm.listProviders();
      const entries: ModelEntry[] = [];
      for (const provider of providers) {
        const providerId = typeof provider === 'string' ? provider : provider.id;
        try {
          const models = await llm.listModels(providerId);
          for (const model of models) {
            entries.push({ provider: providerId, id: model.id, name: model.name });
          }
        } catch (err) {
          // 单个 provider 失败，跳过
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

  /**
   * 列出可用 provider 名称
   */
  listProviders(): string[] {
    const llm = this.getLlmService();
    if (llm) {
      const providers = llm.listProviders();
      if (providers.length > 0) {
        const first = providers[0];
        if (typeof first === 'string') return providers as string[];
        return (providers as Array<{ id: string; name: string }>).map((p) => p.id);
      }
    }

    return this.settings.readProviders();
  }

  /**
   * 查询精确模型的元数据（上下文窗口、可选 reasoningEffort 档位与默认档位）。
   */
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

  /**
   * 校验完整的模型调用配置（含 reasoningEffort），与宿主 `sessionController.selectModel` 保持一致。
   * 宿主未暴露 `resolveCallConfig` 时视为跳过校验。
   */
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

  // ── 私有方法 ──

  private readFromHost(): ModelRoute | undefined {
    try {
      const agentDefaultModel = this.getService('agentDefaultModel') as
        | { currentSelection(): { provider: string; model: string; reasoningEffort?: string } }
        | undefined;

      if (agentDefaultModel && typeof agentDefaultModel.currentSelection === 'function') {
        const selection = agentDefaultModel.currentSelection();
        if (selection?.provider && selection?.model) {
          return normalizeModelRoute({
            provider: selection.provider,
            model: selection.model,
            ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
          });
        }
      }
    } catch (err) {
      if (this.config.debug) {
        this.logger?.debug(`ModelResolver: host service failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return undefined;
  }

  /** 统一的 Cordis 服务访问（可选获取：服务未注入时静默返回 undefined，避免 Proxy 抛错） */
  private getService(name: string): unknown {
    return getHostService(this.ctx, name);
  }

  /** 获取 ctx.llm 服务（最小接口收窄，不可用时返回 undefined） */
  private getLlmService(): LlmServiceLike | undefined {
    try {
      const llm = this.getService('llm') as LlmServiceLike | undefined;
      if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
        return llm;
      }
    } catch (err) {
      this.logger?.warn(
        `ModelResolver: ctx.llm 服务访问失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return undefined;
  }
}
