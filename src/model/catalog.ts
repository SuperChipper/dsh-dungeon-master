/**
 * 宿主可用模型目录构建器（供设置面板 `/qqbot/im-qqbot/models` 使用）。
 *
 * 与宿主 `@deepseek-ai/dsh-api-session-controller` 的 `buildModelCatalog` 同构：
 * - 优先从 `ctx.llm` 实时读取 Provider、模型、推理强度（`resolveModelInfo`）、角标与输入模态；
 * - 单个 Provider 查询失败隔离到 `failures`，不影响其余可用渠道；
 * - 单个模型 `resolveModelInfo` 失败时保留列表项和原有输入模态；
 * - `ctx.llm` 不可用时自动回退只读 `~/.dsh/settings.yaml`；
 * - 绝不暴露任何 baseURL / apiKey 等敏感连接凭据。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Logger } from '../types.ts';
import {
  getHostLlmRegistry,
  readHostDefaultModelSelection,
  type HostLlmBadgeLike,
  type HostLlmModelInfo,
  type HostLlmProviderInfo,
  type HostModelReasoningInfo,
} from '../host-adapter/index.ts';
import type {
  ModelCatalogBadgeTone,
  ModelCatalogBadgeWire,
  ModelCatalogDefaultWire,
  ModelCatalogFailureWire,
  ModelCatalogGroupWire,
  ModelCatalogModelWire,
  ModelCatalogReasoningWire,
  ModelsCatalogResponse,
} from '../shared/bind-protocol.ts';
import { SettingsReader } from './settings-reader.ts';

const BADGE_TONES: ReadonlySet<string> = new Set(['neutral', 'info', 'success', 'warning']);

function providerPriority(id: string): number {
  if (id === 'deepseek-account') return 0;
  if (id === 'deepseek-official') return 1;
  return 2;
}

/** 对齐宿主 `orderModelProviders`：DeepSeek 账号第一、DeepSeek 官方第二，其余保持原序。 */
export function orderCatalogProviderGroups<T extends { readonly id: string }>(groups: readonly T[]): T[] {
  return groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => {
      const diff = providerPriority(a.group.id) - providerPriority(b.group.id);
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map((item) => item.group);
}

function normalizeProviderInfo(raw: HostLlmProviderInfo | string): { id: string; name: string } | null {
  const id = (typeof raw === 'string' ? raw : raw.id).trim();
  if (id === '') return null;
  const rawName = typeof raw === 'string' ? '' : (raw.name ?? '').trim();
  if (id === 'deepseek-account' && (rawName === '' || rawName === id || /^deepseek\s+account$/i.test(rawName))) {
    return { id, name: 'DeepSeek 账号' };
  }
  return { id, name: rawName || id };
}

function resolveBadgeText(raw: HostLlmBadgeLike['text']): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (raw !== null && typeof raw === 'object') {
    const entries = Object.entries(raw);
    const byLower = new Map<string, string>();
    for (const [k, v] of entries) {
      if (typeof v === 'string' && v.trim() !== '') {
        byLower.set(k.toLowerCase(), v.trim());
      }
    }
    const preferred = byLower.get('zh') ?? byLower.get('zh-cn') ?? byLower.get('zh-hans') ?? byLower.get('en');
    if (preferred !== undefined) return preferred;
    const first = byLower.values().next().value;
    return first;
  }
  return undefined;
}

function normalizeBadge(raw: HostLlmBadgeLike | undefined): ModelCatalogBadgeWire | undefined {
  if (raw === undefined) return undefined;
  const text = resolveBadgeText(raw.text);
  if (text === undefined) return undefined;
  const tone: ModelCatalogBadgeTone = typeof raw.tone === 'string' && BADGE_TONES.has(raw.tone)
    ? (raw.tone as ModelCatalogBadgeTone)
    : 'neutral';
  return { text, tone };
}

function normalizeReasoning(raw: HostModelReasoningInfo | undefined): ModelCatalogReasoningWire | undefined {
  if (raw === undefined || !Array.isArray(raw.efforts) || raw.efforts.length === 0) return undefined;
  const efforts = raw.efforts
    .filter((effort) => typeof effort.id === 'string' && effort.id.trim() !== '')
    .map((effort) => {
      const id = effort.id.trim();
      const name = typeof effort.name === 'string' && effort.name.trim() !== '' ? effort.name.trim() : id;
      const description = typeof effort.description === 'string' && effort.description.trim() !== ''
        ? effort.description.trim()
        : undefined;
      return description === undefined ? { id, name } : { id, name, description };
    });
  if (efforts.length === 0) return undefined;
  const defaultEffort = typeof raw.defaultEffort === 'string' && raw.defaultEffort.trim() !== ''
    ? raw.defaultEffort.trim()
    : undefined;
  return defaultEffort === undefined ? { efforts } : { efforts, defaultEffort };
}

function normalizeInputModalities(raw: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const unique = [...new Set(raw.map((item) => item.trim().toLowerCase()).filter(Boolean))];
  return unique.length > 0 ? unique : undefined;
}

function normalizeModelEntry(
  model: HostLlmModelInfo,
  reasoning: ModelCatalogReasoningWire | undefined,
): ModelCatalogModelWire | null {
  const id = typeof model.id === 'string' ? model.id.trim() : '';
  if (id === '') return null;
  const name = typeof model.name === 'string' && model.name.trim() !== '' ? model.name.trim() : id;
  const description = typeof model.description === 'string' && model.description.trim() !== ''
    ? model.description.trim()
    : undefined;
  const inputModalities = normalizeInputModalities(model.inputModalities);
  const badge = normalizeBadge(model.badge);
  return {
    id,
    name,
    ...(description === undefined ? {} : { description }),
    ...(inputModalities === undefined ? {} : { inputModalities }),
    ...(badge === undefined ? {} : { badge }),
    ...(reasoning === undefined ? {} : { reasoning }),
  };
}

function readDefaultSelection(ctx: Context | undefined, reader: SettingsReader): ModelCatalogDefaultWire | undefined {
  const hostDefault = readHostDefaultModelSelection(ctx);
  if (hostDefault !== undefined) {
    return hostDefault.reasoningEffort === undefined
      ? { provider: hostDefault.provider, model: hostDefault.model }
      : { provider: hostDefault.provider, model: hostDefault.model, reasoningEffort: hostDefault.reasoningEffort };
  }
  const settingsDefault = reader.readDefaultRoute();
  if (settingsDefault !== undefined) {
    return settingsDefault.reasoningEffort === undefined
      ? { provider: settingsDefault.provider, model: settingsDefault.model }
      : { provider: settingsDefault.provider, model: settingsDefault.model, reasoningEffort: settingsDefault.reasoningEffort };
  }
  return undefined;
}

function readSettingsFallbackGroups(reader: SettingsReader): ModelCatalogGroupWire[] {
  const grouped = new Map<string, ModelCatalogModelWire[]>();
  for (const entry of reader.readModels()) {
    const provider = entry.provider.trim();
    const id = entry.id.trim();
    if (provider === '' || id === '') continue;
    const list = grouped.get(provider) ?? [];
    list.push({ id, name: entry.name?.trim() || id });
    grouped.set(provider, list);
  }
  const groups: ModelCatalogGroupWire[] = [...grouped.entries()].map(([id, models]) => ({
    id,
    name: id === 'deepseek-account' ? 'DeepSeek 账号' : id,
    models,
  }));
  return orderCatalogProviderGroups(groups);
}

export interface BuildHostModelCatalogOptions {
  logger?: Logger;
  settingsReader?: SettingsReader;
}

/** 构建面向设置面板的宿主模型目录（按 Provider 分组、含推理档位、角标与输入模态）。 */
export async function buildHostModelCatalog(
  ctx: Context | undefined,
  options: BuildHostModelCatalogOptions = {},
): Promise<ModelsCatalogResponse> {
  // 每次构建使用新的 SettingsReader，避免长期进程中缓存陈旧的 ~/.dsh/settings.yaml
  const reader = options.settingsReader ?? new SettingsReader();
  const defaultRoute = readDefaultSelection(ctx, reader);
  const llm = getHostLlmRegistry(ctx);

  if (llm !== undefined) {
    try {
      const providers = llm.listProviders()
        .map(normalizeProviderInfo)
        .filter((item): item is { id: string; name: string } => item !== null);

      const settled = await Promise.all(providers.map(async (provider) => {
        try {
          const rawModels = await llm.listModels(provider.id);
          const models = (await Promise.all(rawModels.map(async (rawModel) => {
            let reasoning: ModelCatalogReasoningWire | undefined;
            let inputModalities = rawModel.inputModalities;
            if (typeof llm.resolveModelInfo === 'function' && typeof rawModel.id === 'string' && rawModel.id.trim() !== '') {
              try {
                const resolved = await llm.resolveModelInfo(provider.id, rawModel.id);
                // 适配器可在路由解析时补齐音频等输入能力，和入站判定使用同一份元数据。
                inputModalities = resolved?.inputModalities ?? inputModalities;
                reasoning = normalizeReasoning(resolved?.reasoning);
              } catch (err) {
                options.logger?.debug?.(
                  `model-catalog: resolveModelInfo(${provider.id}/${rawModel.id}) 失败: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
            return normalizeModelEntry({ ...rawModel, inputModalities }, reasoning);
          }))).filter((entry): entry is ModelCatalogModelWire => entry !== null);

          return {
            kind: 'group' as const,
            group: { id: provider.id, name: provider.name, models },
          };
        } catch (err) {
          return {
            kind: 'failure' as const,
            failure: {
              id: provider.id,
              name: provider.name,
              message: err instanceof Error ? err.message : String(err),
            } satisfies ModelCatalogFailureWire,
          };
        }
      }));

      const groups = orderCatalogProviderGroups(
        settled
          .filter((item): item is { kind: 'group'; group: ModelCatalogGroupWire } => item.kind === 'group')
          .map((item) => item.group)
          .filter((group) => group.models.length > 0),
      );
      const failures = settled
        .filter((item): item is { kind: 'failure'; failure: ModelCatalogFailureWire } => item.kind === 'failure')
        .map((item) => item.failure);

      if (groups.length > 0 || failures.length > 0) {
        return {
          ...(defaultRoute === undefined ? {} : { default: defaultRoute }),
          groups,
          failures,
          source: 'host',
        };
      }
    } catch (err) {
      options.logger?.warn(
        `model-catalog: 宿主 ctx.llm 模型目录读取失败，尝试回退 settings.yaml: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const fallbackGroups = readSettingsFallbackGroups(reader);
  return {
    ...(defaultRoute === undefined ? {} : { default: defaultRoute }),
    groups: fallbackGroups,
    failures: [],
    source: fallbackGroups.length > 0 ? 'settings' : 'empty',
  };
}
