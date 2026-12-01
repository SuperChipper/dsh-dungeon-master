/**
 * 模型路由层类型定义
 */

/** 模型路由 */
export interface ModelRoute {
  provider: string;
  model: string;
  /** 可选显式推理强度（未设置时由模型适配器决定默认档位） */
  reasoningEffort?: string;
}

/** 规范化模型路由：剔除空白 reasoningEffort，保证持久化与比较稳定 */
export function normalizeModelRoute(route: ModelRoute): ModelRoute {
  const effort = typeof route.reasoningEffort === 'string' ? route.reasoningEffort.trim() : '';
  return effort === ''
    ? { provider: route.provider, model: route.model }
    : { provider: route.provider, model: route.model, reasoningEffort: effort };
}

/** 模型信息条目 */
export interface ModelEntry {
  provider: string;
  id: string;
  name?: string;
}

/** 单个可选推理强度档位 */
export interface ReasoningEffortOption {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

/** 某精确模型的推理能力元数据 */
export interface ModelReasoningInfo {
  readonly efforts: readonly ReasoningEffortOption[];
  readonly defaultEffort?: string;
}
