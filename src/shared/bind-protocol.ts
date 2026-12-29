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

/** 仅确认当前扫码请求，浏览器不能指定主人 ID。 */
export const BIND_CONFIRM_PATH = '/qqbot/im-qqbot/bind/confirm';

/** 重试本次扫码的配置写入，不再次提交身份或凭据。 */
export const BIND_RETRY_PATH = '/qqbot/im-qqbot/bind/retry';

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

/**
 * 机器人网关（QQ WebSocket）连接状态。
 * - connecting：首次连接 / 重新 IDENTIFY（含自动重连等待与握手）
 * - resuming：断线后 RESUME 恢复会话中
 * - connected：READY 或 RESUMED
 * - disconnected：启动失败或放弃重连（SDK 默认重连次数不限，只有致命关闭码才会到这里）
 */
export type BotConnectionState = 'connecting' | 'resuming' | 'connected' | 'disconnected';

/** 网关连接详情：状态之外，把「重试了几次、为什么、要做什么」一并交给设置页 */
export interface BotConnectionInfo {
  state: BotConnectionState;
  /**
   * 当前这段状态的起点（epoch ms）：在线时是本次连上的时间，
   * 异常时是自上次在线以来的起点（connecting ⇄ resuming 之间不变）。
   */
  since: number;
  /** 最近一次心跳 ACK 延迟（毫秒）；未连接或尚未收到 ACK 时不带 */
  ping?: number;
  /** 自上次在线以来发起的重连次数；只在异常状态下、且至少发起过一次时带 */
  attempts?: number;
  /** 断连或启动失败的原因（服务端已转成用户可读文案） */
  reason?: string;
  /** 需要用户处理的动作：rebind = 凭据失效，解绑后重新扫码 */
  action?: 'rebind';
}

/** 线上协议（HTTP 路由序列化形态） */
export type BindStateWire =
  | { phase: 'starting' }
  | { phase: 'waiting'; url: string; qrSvg?: string; issuedAt: number }
  | { phase: 'confirm-owner'; requestId: string; scannerHint: string; restricted: boolean }
  | { phase: 'saving' }
  | { phase: 'save-failed'; reason: string; requestId: string }
  | { phase: 'saved' }
  | { phase: 'temporary' }
  | { phase: 'failed'; reason: string }
  | {
    phase: 'bound';
    appId: string;
    ownerMissing?: boolean;
    /** 网关连接详情；未提供时不展示（兼容旧服务端 / 非运行时 fiber） */
    connection?: BotConnectionInfo;
  };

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
