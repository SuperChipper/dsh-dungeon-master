/**
 * 模型路由层
 *
 * 统一的模型发现、路由解析、per-peer 偏好管理。
 */
export { buildHostModelCatalog, orderCatalogProviderGroups, type BuildHostModelCatalogOptions } from './catalog.ts';
export { ModelResolver } from './model-resolver.ts';
export { PrefsStore } from './prefs-store.ts';
export { SettingsReader } from './settings-reader.ts';
export { normalizeModelRoute } from './types.ts';
export type { ModelRoute, ModelEntry, ReasoningEffortOption, ModelReasoningInfo } from './types.ts';
