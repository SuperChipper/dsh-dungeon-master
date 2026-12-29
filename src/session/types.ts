/**
 * 会话管理层类型定义
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ChatScope, ReplyTarget } from '../types.ts';

/** AgentSetup hook 类型 */
export type AgentSetup = (agentCtx: Context) => Promise<void> | void;

/** dsh SessionEvent 简化类型（用于统计 token 用量 / 导出） */
export interface SessionEventLike {
  type: string;
  seq?: number;
  readonly data?: Record<string, unknown>;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  message?: {
    content?: Array<{ type: string; text?: string }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** dsh Agent 简化接口 */
export interface DshAgent {
  readonly id: string;
  readonly ctx: Context;
  readonly options?: { provider?: string; model?: string; reasoningEffort?: string };
  /** 0.2.x 宿主原生模型选择接口（支持热切换 provider/model/reasoningEffort） */
  readonly model?: {
    current(): Readonly<{ provider: string; model: string; reasoningEffort?: string }> | undefined;
    select(selection: Readonly<{ provider: string; model: string; reasoningEffort?: string }>): void;
  };
  /** 当前生命周期状态（用于判断是否正在生成） */
  readonly status: 'idle' | 'running';
  readonly inbox?: { readonly hasPending: boolean };
  /** 底层 session（events / snapshotEvents 用于统计/导出） */
  readonly session: {
    readonly id: string;
    readonly header?: { cwd?: string; agentPreset?: string; parentSession?: string; delegationDepth?: number };
    readonly events?: readonly SessionEventLike[];
    /** 0.2.x 的 Session 只有 snapshotEvents()，没有 events 字段 */
    snapshotEvents?(): readonly SessionEventLike[];
    /** 追加一条会话事件（换模型时写 model/selection） */
    append?(type: string, payload: unknown, options?: { surfaceOp: 'append' }): unknown;
    /** 压缩、替换历史时 contentGeneration 会变，普通追加不变 */
    readonly surface?: { readonly contentGeneration?: number; readonly nodes?: readonly number[] };
    /** 最近一次请求头（取实际路由的 provider/model，用于查上下文窗口） */
    requestHeader?(): { config?: { provider?: string; model?: string; reasoningEffort?: string } } | undefined;
  };
  /** 持久化输入到边界；交接使用 next-step 且不唤醒，系统头由宿主先建立。 */
  send?(message: unknown, target: 'next-turn' | 'next-step', wakeup: boolean): void;
  /** 在下一步边界插入输入并唤醒驱动器（工具执行期间 steer 用） */
  steer?(message: unknown): void;
  cancel(cause: { kind: string; reason?: string }, options?: { keepInbox?: boolean }): void;
  followup(message: unknown): void;
  whenIdle(): Promise<void>;
  /** 运行一个非 turn 维护任务（compact 等需要 idle 时串行执行的操作） */
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

/** compactNow 返回结果的精简视图（只取展示所需字段） */
export interface CompactionResultLike {
  shadowedSeqs: readonly number[];
  shadowedTokenCount: number;
}

/** compactRegion 只能在尚未关闭的回合内调用。 */
export interface CompactionServiceLike {
  compactRegion?(start: number, end: number, agent: DshAgent, signal: AbortSignal): Promise<CompactionResultLike>;
  compactNow(
    agent: unknown,
    signal: AbortSignal,
    sourceCommandId?: string,
  ): Promise<CompactionResultLike | null>;
}

/** 取消归档结果 */
export type UnarchiveOutcome =
  /** 确实从归档里恢复了 */
  | 'ok'
  /** 本来就没归档（无需处理） */
  | 'not-archived'
  /** 还没有任何会话（直接发消息即可） */
  | 'no-session'
  /** 宿主未提供该能力，或恢复调用失败 */
  | 'failed';

/** compact 操作结果 */
export interface CompactOutcome {
  ok: boolean;
  reason?: 'no-session' | 'busy' | 'unavailable' | 'archived' | 'in-use' | 'failed' | 'no-range';
  shadowed?: number;
  tokens?: number;
  message?: string;
}

/** preset 切换结果 */
export interface PresetSwitchOutcome {
  ok: boolean;
  reason?: 'unavailable' | 'unknown-preset' | 'broken' | 'failed';
  presetId?: string;
  message?: string;
}

export interface DshAgentHandle {
  agent: DshAgent;
  dispose(): Promise<void>;
}

export interface DshAgentRegistry {
  /** 获取进程内已存活的 agent */
  get(sessionId: string): DshAgent | undefined;
  /** 从持久化存储恢复 session */
  resume(options: {
    resumeSessionId: string;
    agentOptions?: { provider?: string; model?: string; reasoningEffort?: string };
    setup?: AgentSetup;
  }): Promise<DshAgentHandle>;
  /** 创建全新 session */
  create(options: {
    sessionId: string;
    meta?: { cwd?: string; parentSession?: string; seedLength?: number; agentPreset?: string };
    seed?: readonly unknown[];
    agentOptions?: { provider?: string; model?: string; reasoningEffort?: string };
    setup?: AgentSetup;
  }): Promise<DshAgentHandle>;
}

/** agent-presets 服务接口（可选，部署中可能没有） */
export interface AgentPresetsLike {
  readonly defaultId: string;
  resolve(id?: string): Promise<{ id: string; broken?: string }>;
  mount(agentCtx: Context, id?: string): Promise<unknown>;
  /** 列出所有可用 preset */
  list(): Promise<Array<{ id: string; name?: string; description?: string; broken?: string }>>;
  /** 从 agent 的 preset scope 解析隔离服务（如 compaction），未挂载返回 undefined */
  serviceFor(agent: { ctx: Context }, name: string): unknown | undefined;
}

/** 可用 preset 条目（/preset 命令展示用） */
export interface PresetEntry {
  id: string;
  name?: string;
  description?: string;
}

/** preset 组合结果 */
export interface PresetComposition {
  agentPreset?: string;
  setup?: AgentSetup;
}

/** 单个会话记录 */
export interface SessionRecord {
  sessionKey: string;
  sessionId: string;
  agent: DshAgent;
  handle: DshAgentHandle;
  replyTarget: ReplyTarget;
  scope: ChatScope;
  peerId: string;
  senderId: string;
  lastActivity: number;
  agentPreset?: string;
  /** 最近一次模型请求后的上下文 token 数（出站从 assistant/message usage 更新），用于自动压缩 */
  contextTokens?: number;
  /** 自动压缩进行中（防重入） */
  compacting?: boolean;
  /** 已经为哪一次空闲（以当时的 lastActivity 标记）试过空闲压缩，失败也不在同一段空闲里重试 */
  idleCompactTriedAt?: number;
  /** 本轮发过语音：后续文字走独立静态消息，turn/end 清除。 */
  voiceReplySentAt?: number;
  /** 最近把消息送进这个会话的发送者（新→旧追加在末尾），跑团工具据此核对「谁宣告的行动」 */
  recentSenders?: Array<{ id: string; at: number }>;
}

/** 会话状态信息（/status 用） */
export interface SessionStatus {
  active: boolean;
  sessionId?: string;
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  preset?: string;
  /** 无法同步读到运行中会话的持久化 preset（如无 session.header 的旧宿主/重载态），避免误展示下一会话偏好 */
  presetUnknown?: boolean;
  lastActivity?: number;
  messageCount?: number;
}

/** 推理强度查询快照（/effort 命令与按钮卡片共用） */
export interface ReasoningEffortSnapshot {
  readonly route?: { readonly provider: string; readonly model: string };
  /** 本会话显式选择的档位（undefined 表示走模型默认） */
  readonly explicitEffort?: string;
  /** 模型适配器声明的默认档位（未知时为 undefined） */
  readonly defaultEffort?: string;
  /** 实际生效档位（优先显式选择，其次默认档位） */
  readonly effectiveEffort?: string;
  /** 当前模型支持的全部档位列表 */
  readonly efforts: readonly {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
  }[];
  /** 宿主是否返回了该模型的元数据（false 表示未能探测能力，只能按自由文本校验） */
  readonly metadataKnown: boolean;
}

/** 推理强度切换结果 */
export type ReasoningEffortChangeOutcome =
  | {
    readonly ok: true;
    readonly provider: string;
    readonly model: string;
    readonly effort?: string;
    readonly defaultEffort?: string;
    readonly activeSession: boolean;
    readonly busy: boolean;
  }
  | {
    readonly ok: false;
    readonly reason: 'no-route' | 'unsupported' | 'invalid' | 'rejected';
    readonly message: string;
    readonly available?: readonly string[];
  };

/** token 用量统计（/cost 用） */
export interface TokenUsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
