/**
 * 端内绑定协议 —— 宿主路由与客户端面板的共享契约
 *
 * 类型与路径常量的唯一事实源：宿主（setup/bind-routes.ts）与浏览器
 * （client/bind-page.ts）各自 import，杜绝两端协议漂移。
 * 本模块必须保持纯类型 + 纯常量（零 node 依赖、零副作用）：
 * 客户端 tsdown 构建会将其内联进 bundle。
 */

/** 状态查询（绑定页轮询） */
export const BIND_STATE_PATH = '/qqbot/im-qqbot/bind';

/** 刷新二维码（绑定页按钮） */
export const BIND_REFRESH_PATH = '/qqbot/im-qqbot/bind/refresh';

/** 手动填写/编辑凭据（绑定页表单） */
export const BIND_MANUAL_PATH = '/qqbot/im-qqbot/bind/manual';

/** 解绑：移除已保存凭据，回到绑定流程 */
export const BIND_UNBIND_PATH = '/qqbot/im-qqbot/bind/unbind';

/** 配置读写（设置面板表单） */
export const BIND_CONFIG_PATH = '/qqbot/im-qqbot/config';

/** 人设清单与创建自定义人设（设置面板人设管理） */
export const BIND_PERSONAS_PATH = '/qqbot/im-qqbot/personas';

/** 在宿主系统文件管理器打开当前人设目录 */
export const BIND_PERSONAS_OPEN_PATH = '/qqbot/im-qqbot/personas/open';

/** 检查插件是否有新版本（只读查询 npm registry，带内存缓存） */
export const BIND_UPDATE_CHECK_PATH = '/qqbot/im-qqbot/update-check';

/** 宿主可用模型目录（按 Provider 分组，含推理档位、角标与模态元数据，零密钥） */
export const BIND_MODELS_PATH = '/qqbot/im-qqbot/models';

/** 线上协议（HTTP 路由序列化形态） */
export type BindStateWire =
  | { phase: 'starting' }
  | { phase: 'waiting'; url: string; qrSvg?: string; issuedAt: number }
  | { phase: 'saving' }
  | { phase: 'failed'; reason: string }
  | { phase: 'bound'; appId: string };

/** manual / unbind 操作的统一响应 */
export interface BindActionResponse {
  ok: boolean;
  message?: string;
  error?: string;
}

export type PersonaScopeKind = 'both' | 'group' | 'direct';

export interface PersonaSummaryWire {
  id: string;
  name: string;
  scopes: PersonaScopeKind[];
  files: string[];
}

export interface PersonasListResponse {
  dir: string;
  isBundledDir: boolean;
  personas: PersonaSummaryWire[];
}

export interface PersonaCreateResponse {
  ok: boolean;
  id?: string;
  fileName?: string;
  filePath?: string;
  dir?: string;
  message?: string;
  error?: string;
}

export interface UpdateCheckResponse {
  packageName: string;
  currentVersion: string;
  latestVersion?: string;
  hasUpdate: boolean;
  releaseUrl: string;
  checkedAt: number;
  cached: boolean;
  error?: string;
}

export type ModelCatalogBadgeTone = 'neutral' | 'info' | 'success' | 'warning';

export interface ModelCatalogBadgeWire {
  text: string;
  tone: ModelCatalogBadgeTone;
}

export interface ModelCatalogReasoningEffortWire {
  id: string;
  name: string;
  description?: string;
}

export interface ModelCatalogReasoningWire {
  efforts: ModelCatalogReasoningEffortWire[];
  defaultEffort?: string;
}

export interface ModelCatalogModelWire {
  id: string;
  name: string;
  description?: string;
  inputModalities?: string[];
  badge?: ModelCatalogBadgeWire;
  reasoning?: ModelCatalogReasoningWire;
}

export interface ModelCatalogGroupWire {
  id: string;
  name: string;
  models: ModelCatalogModelWire[];
}

export interface ModelCatalogFailureWire {
  id: string;
  name: string;
  message: string;
}

export interface ModelCatalogDefaultWire {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface ModelsCatalogResponse {
  default?: ModelCatalogDefaultWire;
  groups: ModelCatalogGroupWire[];
  failures: ModelCatalogFailureWire[];
  source: 'host' | 'settings' | 'empty';
}
