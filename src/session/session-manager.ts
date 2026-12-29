/**
 * SessionManager — 管理 QQ peer → dsh Agent 的映射和生命周期
 *
 * sessionKey 格式: `qqbot:${appId}:${kind}:${peerId}`
 *   - c2c:   peerId = senderId (用户 openid)
 *   - group: peerId = groupOpenid
 *
 * SessionId 由 sessionKey 确定性派生（SHA-256），
 * 保证同一个用户/群的消息始终路由到同一个会话，
 * 重启后可根据 key 恢复 session。
 *
 * 支持 agent-presets 系统：通过 setup hook 在 create/resume 时
 * 挂载 preset（工具集、prompt sections 等），实现场景化配置。
 */
import { createHash, randomUUID } from 'node:crypto';
import { SessionId } from '@deepseek-ai/dsh-session';
import {
  SessionModelSelection, markLiveSelectionWatermark, newerHostSelection, normalizeOptionalEffort, sameModelRoute,
} from './session-model-selection.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock, ImageBlock } from '@deepseek-ai/dsh-llm';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';
import type { ImQQBotConfig } from '../config.ts';
import {
  getHostCommandsService,
  getHostScheduleService,
  getHostService,
  injectHostService,
  isHostSessionArchived,
  onHostAgentPreStep,
  onHostSystemPromptAssemble,
  onHostToolsExecute,
  onHostToolsPostExecute,
  readAgentModelService,
  readSessionContentGeneration,
  readSessionEvents,
  tryReadSessionEvents,
  unarchiveHostSession,
  type HostCommandDescriptor,
  type HostCommandResult,
} from '../host-adapter/index.ts';
import { loadNativeImageBlock, type AttachmentStoreLike } from '../media/native-image.ts';
import {
  canStoreNativeFiles,
  resolveNativeMediaLimits,
  saveLocalFileAttachment,
  saveVoiceAttachment,
  toFileContentBlock,
  type FileAttachmentStoreLike,
  type NativeMediaLimits,
  type NativeMediaLlmLike,
} from '../media/native-media.ts';
import { ModelResolver } from '../model/model-resolver.ts';
import { readStoredPrefsSnapshot } from '../model/prefs-store.ts';
import { normalizeModelRoute, type ModelRoute, type ModelEntry } from '../model/types.ts';
import { noteSender } from './recent-senders.ts';
import { countMessages, isRuntimeContextEvent, sessionMarkdown, tokenUsage } from './session-inspection.ts';
import { IdleEvictor } from './idle-evictor.ts';
import type { StickerStore, StickerMatchResult } from '../media/sticker-store.ts';
import { chatKeyOf, planNoteInjection, type NoteHit, type NoteQueryContext, type NotesStore } from '../notes/notes-store.ts';
import type { MediaReviewCoordinator } from '../features/media-review-coordinator.ts';
import type { LearnInbox } from '../features/learn-inbox.ts';
import { boundedRecall, noteRevisionKey, operationQueryTerms, RecallTurnState, toolOperationEvidence } from '../notes/operation-recall.ts';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  createNotesRecallMessage,
  createPersonaHandoffMessage,
  isPersonaHandoffSource,
  QQBOT_MESSAGE_SOURCE,
  summarizeNotesHint,
} from '../shared/message-source.ts';
import { deriveProjectsFromCwd } from '../notes/note-metadata.ts';
import type { NoteMetricsStore } from '../notes/note-metrics.ts';
import type { NoteJudge } from '../features/note-judge.ts';
import { renderNoteStats, type NoteStatsView } from '../features/note-stats.ts';
import { advanceRestartCursor, collectRestartInput, RestartQueue, restartTranscript, type RestartInput } from '../features/session-handoff.ts';
import { activeHandoff, collectHandoffInput, generatePersonaHandoff, handoffSince, previousWindow } from '../features/persona-handoff.ts';
import type { JudgeLine, JudgeLlm } from '../features/reply-judge.ts';
import { collectJudgeLines } from '../middleware/reply-decider.ts';
import { sanitizePseudoToolText } from '../media/pseudo-sticker-call.ts';
import type { ToolAccess } from '../features/tool-access.ts';
import { DndSnapshotGate, type DndService } from '../dnd/dnd-service.ts';
import type { Adventure } from '../dnd/adventure.ts';
import type { Campaign } from '../dnd/campaign.ts';
import type { DndRuleset } from '../dnd/rules.ts';
import type { DndCombatAgents } from '../dnd/combat-agent.ts';
import type { QQBotService } from '../gateway/public-service.ts';
import type { DndToolScope } from '../dnd/tool-scope.ts';
import type { SessionToolScope } from '../features/session-tool-scope.ts';
import { PromptLatch } from '../features/prompt-latch.ts';
import type { DndTurnButtons } from '../dnd/turn-buttons.ts';
import { resolveTmpDir } from '../media/tmp-dir.ts';
import { isVoiceFile, VOICE_REPLY_REMINDER } from '../media/voice-reply.ts';
import { dirname, join } from 'node:path';
import { readdirSync, statSync } from 'node:fs';
import { qqbotMemoryDir, sanitizeStorageKey } from '../shared/paths.ts';
import { compactAgent, compactGroupPrefix } from './session-compaction.ts';
import { ScheduleCoordinator } from './schedule-coordinator.ts';
import { listScheduleMigrations, scheduleStorageHome, type PeerScheduleBinding, type ScheduleServiceLike } from './schedule-migration.ts';
export type { PeerScheduleBinding } from './schedule-migration.ts';
import type { QuestionChannel } from '../features/question-channel.ts';
import type { ApprovalChannel } from '../features/approval-channel.ts';
import { GROUP_MESSAGE_FORMAT_PROMPT } from '../features/message-format.ts';
import { DEFAULT_PERSONA_ID, resolvePersonaNames, type PersonaStore, type PersonaSwitchState } from '../features/persona-store.ts';
import type { PersonaSwitch, SwitchPersonaOutcome } from '../features/persona-switch.ts';
import { personaSession, type PersonaConsult } from './persona-consult.ts';
import type { EffortSwitch } from '../features/effort-switch.ts';
import {
  ContextLockManager,
  compactThreshold,
  decideAutoCompact,
  deferCeiling,
  evaluateIdleCompact,
  hasOpenBackgroundJobs,
  lastTurnUsedTools,
  latestContextTokens,
} from '../features/compact-policy.ts';
import { TurnSteerTracker } from '../transport/turn-steer.ts';
import type {
  SessionEventLike,
  DshAgent,
  DshAgentHandle,
  DshAgentRegistry,
  AgentPresetsLike,
  PresetComposition,
  PresetEntry,
  PresetSwitchOutcome,
  SessionRecord,
  SessionStatus,
  ReasoningEffortSnapshot,
  ReasoningEffortChangeOutcome,
  TokenUsageStats,
  CompactOutcome,
  UnarchiveOutcome,
} from './types.ts';
import {
  SessionArchivedError,
  SessionBusyError,
  classifySessionError,
  isSessionOwnedError,
} from './errors.ts';

/**
 * resume 撞上活跃写句柄时的重试间隔（ms）。
 *
 * 写句柄的释放发生在 `handle.dispose()` 内部（停循环 → 注销 agent → 释放句柄），
 * 注销与释放之间的窗口里 `agents.get()` 已查不到、resume 却仍会撞
 * "already owned by an active write handle"。空闲回收与插件热重载都会经过它，
 * 通常几十毫秒内释放完，短暂重试即可跨过。
 */
const RESUME_OWNERSHIP_RETRY_DELAYS_MS = [100, 250, 500] as const;

/** 等待上一代会话释放写句柄的上限；超时照常往下走，交给 resume 重试与提示兜底。 */
const DISPOSAL_WAIT_MAX_MS = 5_000;

/** 同一会话同一种失败提示的最短间隔：连续失败只提示一次，避免刷屏。 */
const FAILURE_NOTICE_REPEAT_MS = 15_000;

export type EndDndSessionOutcome =
  | { status: 'handed_off' }
  | { status: 'inactive' }
  | { status: 'busy'; message?: string }
  | { status: 'error'; message: string }
  | { status: 'paused_fallback'; message: string };

export type StartDndSessionOutcome =
  | {
      status: 'started';
      campaign: Campaign;
      adventure: Adventure;
      resumed: boolean;
      alreadyActive: boolean;
      carried: string[];
    }
  | { status: 'busy'; message: string }
  | { status: 'error'; message: string };

export type SwitchDndSessionOutcome =
  | {
      status: 'switched';
      switchedTo: Campaign;
      adventure: Adventure | undefined;
      archivedPrevious?: { adventureId: string; adventureName: string; ruleset: DndRuleset; archiveId: string };
    }
  | { status: 'busy'; message: string }
  | { status: 'error'; message: string };

export interface CommitToolDndEndResult {
  stopped: Campaign | undefined;
  wasActive: boolean;
  isChild: boolean;
}

type DndWaitBlockerReason = 'disposing' | 'persona' | 'transition' | 'end_prep' | 'agent_busy';

interface DndEndPreparingEntry {
  id: string;
  releaseLock: () => void;
  done: Promise<void>;
  resolveDone: () => void;
  stage: 'preparing' | 'awaiting_handoff';
}

/** `/dnd start|new|switch` 撞上过渡/备团/运行中回合时的默认收敛等待时长 */
const DEFAULT_DND_TRANSITION_WAIT_MS = 8_000;
/** `/dnd end` 或换团中止运行中代理后的默认 idle 收敛等待时长 */
const DEFAULT_DND_CANCEL_WAIT_MS = 3_000;

async function waitPromiseWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs <= 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
      }),
    ]);
    return timedOut;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function formatDndBusyMessage(reason: DndWaitBlockerReason, actionLabel: string): string {
  switch (reason) {
    case 'disposing':
      return `⏳ 系统正在关闭，暂无法执行${actionLabel}。`;
    case 'persona':
      return `⏳ 当前正在切换人设，请稍后再试${actionLabel}。`;
    case 'end_prep':
      return `⏳ 当前正在停团收尾并准备下场备团，请稍后再试${actionLabel}。`;
    case 'agent_busy':
      return `⏳ 当前有回复正在处理中，请稍后再试${actionLabel}。`;
    case 'transition':
    default:
      return `⏳ 当前正在处理跑团状态切换，请稍后再试${actionLabel}。`;
  }
}

/** 登记了注入却迟迟没等到轮次结束时，多久之后作废 */
const NOTE_INJECTION_TTL_MS = 30 * 60_000;

/** 已经拼进消息、还没等到轮次结束的一次笔记注入 */
interface PendingNoteInjection {
  query: string;
  at: number;
  campaignRunning: boolean;
  hits: NoteHit[];
  /** 每段实际注入的正文（截断后），与 hits 一一对应 */
  snippets: string[];
  /** 入站时采集的最近群聊上下文（不含当前消息） */
  contextLines?: JudgeLine[];
}

/** 轮次结束时由出站路由器传回的本轮实际产出，供笔记相关性打分参考 */
export interface NoteTurnSummary {
  reply?: string;
  toolsUsed?: readonly string[];
}

/** 入站暂存的共享笔记召回参数，由 agent/pre-step 在真正进入模型步骤时独立注入 */
export interface StagedNoteRecall {
  query: string;
  operations: readonly string[];
  scope: ChatScope;
  peerId: string;
  messageId?: string;
  steered: boolean;
}

function cleanUserEventText(raw: string): string {
  const currentIdx = raw.lastIndexOf('[Current message]');
  const body = currentIdx >= 0 ? raw.slice(currentIdx + '[Current message]'.length) : raw;
  let afterNotes = body;
  for (const noteTail of ['更多用 qqbot_notes(action="search")。）', '要看更多用 qqbot_notes_search。）']) {
    if (afterNotes.includes(noteTail)) {
      afterNotes = afterNotes.slice(afterNotes.lastIndexOf(noteTail) + noteTail.length);
    }
  }
  return afterNotes
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return t !== ''
        && !t.startsWith('- Image:')
        && !t.startsWith('- Video:')
        && !t.startsWith('- File:')
        && !t.startsWith('- Voice:')
        && !t.startsWith('[图片已原生附上')
        && !t.startsWith('[图片未原生注入')
        && !t.startsWith('[本地表情库]')
        && !t.startsWith('[转发聊天记录里的图片]');
    })
    .join(' ')
    .trim();
}

/** 私聊没有群记忆文件，从会话历史里取本轮之前的最近几句对话作为打分背景 */
function recentSessionLines(agent: DshAgent | undefined, limit: number): JudgeLine[] {
  try {
    const events = readSessionEvents(agent?.session);
    if (events.length === 0 || limit <= 0) return [];
    const readMsg = (event: SessionEventLike) => {
      const data = (event.data ?? event) as {
        content?: Array<{ type: string; text?: string }>;
        source?: { kind?: string };
        message?: { content?: Array<{ type: string; text?: string }>; source?: { kind?: string } };
      };
      const message = data.message ?? data;
      const source = message.source ?? data.source;
      const text = message.content?.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n').trim() ?? '';
      return { kind: source?.kind, text };
    };
    let cut = events.length;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.type !== 'user/message') continue;
      const { kind } = readMsg(ev);
      if (kind === undefined || kind === 'user') {
        cut = i;
        break;
      }
    }
    const lines: JudgeLine[] = [];
    for (let i = cut - 1; i >= 0 && lines.length < limit; i--) {
      const ev = events[i]!;
      if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue;
      const { kind, text } = readMsg(ev);
      if (!text) continue;
      if (ev.type === 'user/message') {
        if (kind !== undefined && kind !== 'user') continue;
        const cleaned = cleanUserEventText(text);
        if (cleaned) lines.unshift({ sender: '对方', text: cleaned, timestamp: 0 });
      } else {
        const cleaned = sanitizePseudoToolText(text).trim();
        if (cleaned && !cleaned.startsWith('💭')) lines.unshift({ text: cleaned, timestamp: 0 });
      }
    }
    return lines;
  } catch {
    return [];
  }
}

interface ModelInfoLlm {
  resolveModelInfo?(provider: string, model: string): Promise<{ context?: { contextWindow?: number } } | undefined>;
}

/** system-prompt section 最小结构（name/order/text） */
interface PromptSection {
  name: string;
  order: number;
  text: string;
}

/** system-prompt/assemble waterfall 的 context 最小结构 */
interface AssembleContext {
  agent?: DshAgent;
}

/** systemPrompt 服务的最小接口：注册动态 runtime context */
interface SystemPromptLike {
  context(entry: {
    name: string;
    order: number;
    required?: boolean;
    interpolate?: boolean;
    text: (context: AssembleContext) => string;
  }): unknown;
}

/** 排在宿主自己的 runtime context（最大 210）后面 */
const DND_STATE_CONTEXT_ORDER = 1000;
const STICKER_ADDITIONS_CONTEXT_ORDER = 1010;

const STICKER_CATALOG_SECTION = 'qqbot:sticker-catalog';

/** system-prompt/assemble 的组装产物最小结构 */
interface AssembledPrompt {
  sections?: PromptSection[];
  [key: string]: unknown;
}

/**
 * system prompt 里的锁什么时候换新：换会话或发生上下文压缩时前缀本来就要重算，顺带换成最新的。
 * 普通追加消息及宿主 `system/message` 的 `surfaceOp: replace` 均不改变它（避免同轮自激重写 system prompt 击穿 KV 缓存）。
 */
export function promptEpoch(record: Pick<SessionRecord, 'agent'>): string {
  const session = record.agent.session;
  const events = tryReadSessionEvents(session);
  if (Array.isArray(events)) {
    let compactionEnds = 0;
    let compactionSummaries = 0;
    let hasHostLifecycle = false;
    for (const raw of events) {
      const ev = raw as { type?: unknown };
      if (ev.type === 'compaction/end') {
        compactionEnds += 1;
        hasHostLifecycle = true;
      } else if (ev.type === 'compaction/summary') {
        compactionSummaries += 1;
        hasHostLifecycle = true;
      } else if (ev.type === 'turn/start' || ev.type === 'step/start' || ev.type === 'system/message') {
        hasHostLifecycle = true;
      }
    }
    if (hasHostLifecycle) {
      return `${session.id}:c${Math.max(compactionEnds, compactionSummaries)}`;
    }
  }
  return `${session.id}:${readSessionContentGeneration(session)}`;
}

/**
 * 计算当前会话最新的真实用户发言轮次标识（忽略宿主的 runtime-context 与笔记召回消息）。
 * 当宿主事件流含 `turn/start` 时优先按轮次锚定，确保同一轮 Step 1（user/message 落盘前）与 Step 2 标识完全一致；
 * 同一轮工具循环（move → attack → attack → next）期间该标识恒定不变，用于锁定单轮内零重发团况快照。
 */
export function agentUserTurnTag(record: Pick<SessionRecord, 'agent'>): string | undefined {
  const session = record.agent?.session;
  if (session === undefined) return undefined;
  const events = tryReadSessionEvents(session);
  if (!Array.isArray(events)) return undefined;
  let turnCount = 0;
  let lastTurnTag: string | undefined;
  let userCount = 0;
  let lastTag = '0';
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.type === 'turn/start') {
      turnCount += 1;
      const turnNum = (ev.data as { turn?: unknown } | undefined)?.turn;
      lastTurnTag = `${typeof turnNum === 'number' || typeof turnNum === 'string' ? turnNum : turnCount}@${String((ev as { seq?: unknown }).seq ?? i)}`;
      continue;
    }
    if (ev.type !== 'user/message' || isRuntimeContextEvent(ev)) continue;
    const body = (ev.data ?? ev.message ?? ev) as { source?: { kind?: unknown }; message?: { source?: { kind?: unknown } } };
    const kind = body.message?.source?.kind ?? body.source?.kind;
    if (kind !== undefined && kind !== 'user') continue;
    userCount += 1;
    lastTag = String((ev as { seq?: unknown }).seq ?? i);
  }
  if (lastTurnTag !== undefined) {
    return `${promptEpoch(record)}#t${turnCount}:${lastTurnTag}`;
  }
  return `${promptEpoch(record)}#u${userCount}:${lastTag}`;
}

export interface DndStateThrottleOptions {
  gate?: DndSnapshotGate;
  intervalTurns?: number;
}

/** 这个 agent 所在会话的团况快照文字；不是 QQ 会话、战斗子代理（改由回合前增量注入）、没开团或读取失败都返回空串 */
export function dndStateText(
  agent: DshAgent | undefined,
  findRecord: (agent: DshAgent) => SessionRecord | undefined,
  dnd: (Pick<DndService, 'stateSnapshot'> & Partial<Pick<DndService, 'combatStateSnapshot' | 'snapshotStructuralKey' | 'snapshotRoomNotesKey' | 'snapshotForceSeq' | 'isExternallyDirty' | 'recordAgentToolSync'>>) | undefined,
  logger: Logger,
  isCombatChild?: (agent: DshAgent) => boolean,
  throttle?: DndStateThrottleOptions,
): string {
  if (agent === undefined || dnd === undefined) return '';
  if (isCombatChild?.(agent)) return '';
  const record = findRecord(agent);
  if (record === undefined) return '';
  try {
    const fresh = dnd.stateSnapshot(record.sessionKey);
    if (throttle?.gate === undefined) return fresh;
    const epoch = record.agent?.session !== undefined ? promptEpoch(record) : '';
    const turnTag = record.agent?.session !== undefined ? agentUserTurnTag(record) : undefined;
    const structKey = dnd.snapshotStructuralKey?.(record.sessionKey, epoch) ?? epoch;
    const roomNotesKey = dnd.snapshotRoomNotesKey?.(record.sessionKey) ?? '';
    const forceSeq = dnd.snapshotForceSeq?.(record.sessionKey) ?? 0;
    const externallyDirty = dnd.isExternallyDirty?.(record.sessionKey, 'main', fresh) === true;
    let compactCached: string | undefined;
    const compactFresh = roomNotesKey !== ''
      ? () => (compactCached ??= dnd.stateSnapshot(record.sessionKey, { omitRoomNotes: true }))
      : undefined;
    const resolved = throttle.gate.resolve({
      agentKey: agent,
      fresh,
      ...(compactFresh !== undefined ? { compactFresh } : {}),
      ...(roomNotesKey !== '' ? { roomNotesKey } : {}),
      ...(turnTag !== undefined ? { turnTag } : {}),
      epoch,
      structKey,
      forceSeq,
      externallyDirty,
      intervalTurns: throttle.intervalTurns ?? 4,
    });
    if (fresh !== '' && (resolved === fresh || (compactCached !== undefined && resolved === compactCached))) {
      dnd.recordAgentToolSync?.(record.sessionKey);
    }
    return resolved;
  } catch (err) {
    logger.warn(`im-qqbot: 注入团况失败: ${err instanceof Error ? err.message : String(err)}`);
    return '';
  }
}

const DND_NOTE_HINT_RE = /dnd|d&d|跑团|trpg|5e|地下城|团规|车卡|法术|模组/i;

/**
 * 跑团活跃期自动召回降噪：只允许显式标注 `scenes: [dnd]` 的笔记，或未标 scene 但文件名/标题/触发词
 * 明显属于跑团领域的历史共享笔记；屏蔽日常闲聊、表情包、观察日记等无关笔记自动打断（手动搜索不受影响）。
 */
export function isDndAutoRecallCandidate(hit: Pick<NoteHit, 'file' | 'heading' | 'meta'>): boolean {
  const scenes = hit.meta?.scope.scenes;
  if (scenes !== undefined && scenes.length > 0) {
    return scenes.includes('dnd');
  }
  const corpus = [hit.file, hit.heading, ...(hit.meta?.triggers ?? [])].join(' ');
  return DND_NOTE_HINT_RE.test(corpus);
}

function scopeFromSessionKey(sessionKey: string): ChatScope {
  return sessionKey.includes(':group:') ? 'group' : 'c2c';
}

export { isRuntimeContextEvent } from './session-inspection.ts';
export { recentSenderIds } from './recent-senders.ts';

export class SessionManager {
  private readonly sessions = new Map<string, SessionRecord>();
  /** 发送失败（常见于群主动消息无权限）的文本，等下一次用户消息时补发 */
  private readonly unsent = new Map<string, string[]>();
  private readonly skippedCalls = new Map<string, Set<string>>();
  /** /new 或 fork 后的旧 sessionId → 当前会话 key，用于旧定时任务/旧审批卡片继续路由 */
  private readonly retiredSessionIds = new Map<string, string>();
  private readonly schedules: ScheduleCoordinator;
  /** 可选自定义 model-prefs.json 路径（主要用于单测隔离；缺省时由 ModelResolver 路径读取） */
  private readonly prefsPath?: string;
  /** 可选自定义群记忆目录路径（缺省时读取 qqbotMemoryDir()） */
  private readonly memoryDir?: string;
  /** per-sessionKey 去重锁：防止 schedule/resolve-agent 并发唤醒同一会话撞车 */
  private readonly scheduleResolving = new Map<string, Promise<DshAgent>>();
  /** per-sessionKey 入站打开锁：防止 openSession 与 schedule/resolve-agent 同时对同一 sessionId 调 agents.resume */
  private readonly openingSessions = new Map<string, Promise<SessionRecord>>();
  private readonly modelSelection = new SessionModelSelection();
  /** provider/model → 上下文窗口（自动压缩阈值用；undefined = 查过但宿主没给） */
  private readonly contextWindows = new Map<string, number | undefined>();
  private readonly evictor: IdleEvictor;
  private readonly idleCompactTimer: ReturnType<typeof setInterval>;
  private readonly modelResolver: ModelResolver;
  private readonly ctx: Context;
  private readonly agents: DshAgentRegistry;
  private readonly config: ImQQBotConfig;
  private readonly logger: Logger;
  /** 由 bootstrap 注入的问答通道（ask_user_question → QQ），会话回收时清理其待答问题 */
  public questionChannel?: QuestionChannel;
  /** 由 bootstrap 注入的审批通道（approval/request → QQ），会话回收时清理其待批审批 */
  public approvalChannel?: ApprovalChannel;
  /** 由 bootstrap 注入的表情收藏存储（动态 prompt 清单） */
  public stickerStore?: StickerStore;
  /** 由 bootstrap 注入的共享笔记库（工具 + 自动召回） */
  public notesStore?: NotesStore;
  public learnInbox?: LearnInbox;
  /** 笔记注入账本（只记录，不参与排序） */
  public noteMetrics?: NoteMetricsStore;
  /** 笔记相关性打分（llm 服务不可用时缺省，只记账不打分） */
  public noteJudge?: NoteJudge;
  private readonly pendingNoteInjections = new Map<string, PendingNoteInjection>();
  private readonly operationRecalls = new Map<string, RecallTurnState>();
  private readonly stagedNoteRecalls = new Map<string, StagedNoteRecall & { stagedAt: number }>();
  private readonly restarts = new RestartQueue();
  /** 切换先完成落盘；期间到来的 QQ 消息等待，不得进入即将离开的人格历史。 */
  private readonly personaTransitions = new Map<string, Promise<SwitchPersonaOutcome>>();
  private readonly personaRoutes = new Map<string, ModelRoute>();
  /** 跑团 start/new/end/switch 统一 per-key 互斥锁与停团备团保护表 */
  private readonly dndTransitions = new Map<string, Promise<unknown>>();
  private readonly dndEndPreparing = new Map<string, DndEndPreparingEntry>();
  /** 本进程已执行过一次冷启动孤儿恢复的会话 key */
  private readonly recoveredDndKeys = new Set<string>();
  /** 多步关键事务/切换/待决交互期间阻止后台自动压缩与空闲压缩的锁表 */
  public contextLocks = new ContextLockManager();
  /** 正在进行手动/空闲/交接压缩的会话 key（防重入） */
  private readonly activeCompactions = new Set<string>();
  private disposing = false;
  /**
   * 正在释放的会话句柄：key → 释放完成的 Promise（与停机布尔标记 `disposing` 区分）。
   *
   * `handle.dispose()` 先注销 agent、后释放写句柄；中间窗口里到达的消息如果直接
   * resume，会被宿主当成"会话被别人占着"。`openSession` 与 `compact` 先等这里的 Promise。
   *
   * 只登记「下一条消息仍会落到同一条会话」的释放（空闲回收、compact 临时句柄、同会话替换）；
   * `/new` 换到新 sessionId 时不登记——旧句柄释放快慢与新消息无关。
   */
  private readonly releasingHandles = new Map<string, Promise<void>>();
  /** 每个会话最近一次已提示的失败种类与时间（入站错误提示 15s 去重用）。 */
  private readonly failureNoticeAt = new Map<string, { kind: string; at: number }>();
  /** 由 bootstrap 注入的工具权限（终端白名单） */
  public toolAccess?: ToolAccess;
  /** 由 bootstrap 注入的跑团服务（/dnd 命令 + DM prompt 注入） */
  public dndService?: DndService;
  private _combatAgents?: DndCombatAgents;
  public get combatAgents(): DndCombatAgents | undefined {
    return this._combatAgents;
  }
  public set combatAgents(value: DndCombatAgents | undefined) {
    this._combatAgents = value;
    if (value !== undefined && value.onPausedHandoff === undefined) {
      value.onPausedHandoff = (k, main, handedOff) => this.handleCombatPausedHandoff(k, main, handedOff);
    }
  }
  /** 按团的状态隐藏用不上的 dnd_* 工具（由 bootstrap 注入） */
  public dndToolScope?: DndToolScope;
  /** 按会话与权限范围隐藏确定不可用的非跑团工具（由 bootstrap 注入） */
  public sessionToolScope?: SessionToolScope;
  /** 一段对话内锁住的 system prompt 文字（表情清单、本群笔记目录），见 PromptLatch */
  private readonly promptLatch: PromptLatch;
  /** 跑团团况 runtime-context 单轮锁定与跨轮次节流门控 */
  private readonly dndSnapshotGate = new DndSnapshotGate();
  /** 短时入站自动 steer 阶段跟踪器（与出站事件、流式帧同步） */
  public readonly turnSteer = new TurnSteerTracker();
  public mediaReview?: MediaReviewCoordinator;
  public videoToolRegistered = false;
  /** 由 bootstrap 注入的跑团按钮（/dnd start 发签到）；按钮关闭时为空 */
  public dndButtons?: DndTurnButtons;
  public personaStore?: PersonaStore;
  public personaSwitch?: PersonaSwitch;
  public personaConsult?: PersonaConsult;
  /** 由 bootstrap 注入的推理强度切换卡片（/effort 按钮与降级渲染） */
  public effortSwitch?: EffortSwitch;
  /** 由 bootstrap 注入的对外公开服务（ctx.qqbot），供 /bot-doctor 展示外部挂载的 TTS Provider */
  public qqbotService?: QQBotService;
  /** 由 bootstrap 探测到的 ffmpeg 绝对路径（配置的或 winget 目录里找到的；走 PATH 时为空），提示模型直接用 */
  public ffmpegPath?: string;

  constructor(
    ctx: Context,
    agents: DshAgentRegistry,
    config: ImQQBotConfig,
    logger: Logger,
    options?: { promptLatchFile?: string; pendingScheduleMigrationsFile?: string; prefsPath?: string; memoryDir?: string },
  ) {
    this.ctx = ctx;
    this.agents = agents;
    this.config = config;
    this.logger = logger;
    this.promptLatch = new PromptLatch(options?.promptLatchFile);
    this.schedules = new ScheduleCoordinator(logger, options?.pendingScheduleMigrationsFile);
    this.prefsPath = options?.prefsPath;
    this.memoryDir = options?.memoryDir;
    this.modelResolver = new ModelResolver(ctx, config, logger);

    this.evictor = new IdleEvictor(
      this.sessions,
      config.sessionIdleTimeout,
      (key, record) => {
        if (this.isTransitioning(key)) return;
        this.logger.info(`evicting idle session: key=${key}`);
        this.sessions.delete(key);
        this.contextLocks.clear(key);
        void this.combatAgents?.release(key);
        markLiveSelectionWatermark(record.agent);
        record.agent.cancel({ kind: 'user' });
        // 下一次消息仍会落回这条会话，登记释放过程让 getOrCreate / compact 等它结束
        void this.releaseHandle(key, record.handle, () => {
          this.modelSelection.release(record.agent, this.agents);
        });
        // 回收会话时统一清理其待答问题/待批审批，避免 pending 悬挂泄漏
        this.questionChannel?.cancelPending(key);
        this.approvalChannel?.cancelPending(key);
      },
    );

    this.idleCompactTimer = setInterval(() => this.checkIdleCompact(), 60_000);
    this.idleCompactTimer.unref?.();

    this.registerScopePromptInjection();
    this.registerRuntimeContexts();
    this.registerVoiceReplyDelivery();
    this.registerOperationRecall();
    this.registerPreStepNotesRecall();
  }

  /**
   * 登记句柄释放：把释放过程挂到 key 上，下一次 `getOrCreate` / `compact` 会等它结束。
   *
   * 只用于「下一条消息仍落回同一条会话」的路径（空闲回收、compact 临时句柄、同会话替换）；
   * `/new` 换到新会话时不登记。
   */
  private releaseHandle(key: string, handle: DshAgentHandle, onFinally?: () => void): Promise<void> {
    const map = this.releasingHandles;
    const tracked = handle.dispose().catch(() => {}).finally(() => {
      try {
        onFinally?.();
      } finally {
        // 同一 key 可能连续释放两代：只删自己的登记，别误删后一代
        if (map.get(key) === tracked) map.delete(key);
      }
    });
    map.set(key, tracked);
    return tracked;
  }

  /** 若该会话有上一代写句柄正在释放，等待其完成（最多 `DISPOSAL_WAIT_MAX_MS`）。 */
  private async waitForReleasingHandle(key: string): Promise<void> {
    const releasing = this.releasingHandles.get(key);
    if (releasing !== undefined) {
      await this.waitAtMost(
        releasing,
        DISPOSAL_WAIT_MAX_MS,
        `session release (key=${key})`,
      );
    }
  }

  /**
   * 等一件可能很久的事，但最多 `ms` 毫秒。
   *
   * 无上限等待会把用户消息永久挂起；超时只记一行 warn 就继续，
   * 真正的占用交给 resume 重试与 `session-busy` 提示兜底。
   */
  private async waitAtMost(work: Promise<void>, ms: number, label: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.logger.warn(`${label} still running after ${ms}ms, proceeding`);
        resolve();
      }, ms);
      timer.unref?.();
    });
    try {
      await Promise.race([work, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * 恢复会话；写句柄被瞬时占用时短暂重试。
   *
   * 占用窗口来自释放链（先注销 agent、后释放句柄）与插件热重载的双 fiber 窗口，
   * 通常几十毫秒内自解。重试只跨过这段瞬时占用；确实被其他界面长期持有时，
   * 转成 {@link SessionBusyError} 让用户收到可操作提示，绝不回退 create 或换 UUID。
   */
  private async resumeWithOwnershipRetry(
    resumeSessionId: string, agentOptions: ModelRoute | undefined, setup: PresetComposition['setup'],
  ): Promise<DshAgentHandle> {
    const options = { resumeSessionId, ...(agentOptions && { agentOptions }), ...(setup && { setup }) };
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.agents.resume(options);
      } catch (err) {
        if (!isSessionOwnedError(err)) throw err;
        const delay = RESUME_OWNERSHIP_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) {
          this.logger.warn(`resume still blocked by an active write handle after retries: sessionId=${String(options.resumeSessionId)}`);
          throw new SessionBusyError(String(options.resumeSessionId), { cause: err });
        }
        const detail = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `resume blocked by an active write handle, retrying in ${delay}ms `
          + `(attempt ${attempt + 1}/${RESUME_OWNERSHIP_RETRY_DELAYS_MS.length}): ${detail}`,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /**
   * 会话是否处于宿主的归档集合。
   *
   * 同步只读：经 host-adapter 查 workspaceRegistry.archivedSessionIds，缺失时按未归档处理。
   */
  isSessionArchived(sessionId: string): boolean {
    return isHostSessionArchived(this.ctx, sessionId);
  }

  /**
   * 本次失败是否应回复用户（同一会话 + 同一失败种类 15s 内只提示一次，避免刷屏）。
   */
  shouldNotifyFailure(scope: ChatScope, peerId: string, kind: string): boolean {
    const key = this.sessionKey(scope, peerId);
    const now = Date.now();
    const map = this.failureNoticeAt;
    const last = map.get(key);
    if (last !== undefined && last.kind === kind && now - last.at < FAILURE_NOTICE_REPEAT_MS) return false;
    map.set(key, { kind, at: now });
    return true;
  }

  /**
   * 取消当前会话的归档（QQ 里唯一的自助入口，对应 `/unarchive`）。
   *
   * 只把 id 从宿主的归档集合里摘掉，不动会话内容，也不换 sessionId。
   */
  async unarchive(scope: ChatScope, peerId: string): Promise<UnarchiveOutcome> {
    const key = this.sessionKey(scope, peerId);
    const explicitId = this.sessions.get(key)?.sessionId ?? this.modelResolver.getSessionId(key);
    const derivedId = explicitId === undefined ? this.deriveSessionId(key) : undefined;
    const sessionId = explicitId ?? (derivedId !== undefined && this.isSessionArchived(derivedId) ? derivedId : undefined);
    if (sessionId === undefined) return 'no-session';
    if (!this.isSessionArchived(sessionId)) return 'not-archived';
    if (!await unarchiveHostSession(this.ctx, sessionId, this.logger)) {
      this.logger.warn(`unarchive failed (host capability missing or call failed): sessionId=${sessionId}`);
      return 'failed';
    }
    this.logger.info(`session unarchived from QQ: sessionId=${sessionId}`);
    return 'ok';
  }

  /**
   * 归档会话的 followup 会被宿主的 archived-session-gate 在 `agent/pre-step` 拒绝：
   * turn 以 `blocked` 结束、本轮消息被丢弃。投递前直接抛 {@link SessionArchivedError}，
   * 由入站层转成可操作提示，绝不自动反归档。
   */
  private assertSessionNotArchived(sessionId: string): void {
    if (!this.isSessionArchived(sessionId)) return;
    this.logger.warn(`session is archived, refusing to deliver: sessionId=${sessionId}`);
    throw new SessionArchivedError(sessionId);
  }

  /** 语音后的文字继续生成，出站层改用独立静态消息，投递队列负责发送间隔。 */
  private registerVoiceReplyDelivery(): void {
    interface Execution {
      name: string;
      arguments: unknown;
      agent?: unknown;
      signal: AbortSignal;
    }
    interface Result {
      isError?: boolean;
      error?: unknown;
      value?: { status?: string; sentAsVoice?: boolean; deduped?: boolean };
    }
    const handler = async (exec: Execution, next: () => Promise<Result>): Promise<Result> => {
      const record = exec.agent === undefined ? undefined : this.findByAgent(exec.agent as DshAgent);
      const args = exec.arguments as { file_path?: unknown; target?: unknown; as_voice?: unknown } | null;
      const voice = exec.name === 'qqbot_speak'
        || (exec.name === 'qqbot_send_file'
          && typeof args?.file_path === 'string'
          && (args.as_voice === true || (args.as_voice !== false && isVoiceFile(args.file_path))));
      const currentTarget = record === undefined ? undefined : `${record.replyTarget.scope}:${record.replyTarget.targetId}`;
      const sameChat = args?.target === undefined || args.target === '' || args.target === currentTarget;
      const result = await next();
      if (record === undefined || !voice || !sameChat || exec.signal.aborted || result.isError || result.error !== undefined) return result;
      if (exec.name === 'qqbot_send_file' && result.value) {
        const { status, sentAsVoice, deduped } = result.value;
        if ((status !== undefined && status !== 'sent') || deduped || sentAsVoice === false) return result;
      }
      record.voiceReplySentAt = Date.now();
      this.logger.info(`im-qqbot: 语音已送达，后续文字单独投递 key=${record.sessionKey}`);
      return result;
    };
    onHostToolsExecute(this.ctx, handler);
    this.logger.info('im-qqbot: 语音后文字独立发送已启用（保留模型续写）');
  }

  /**
   * 通过 system-prompt/assemble waterfall 注入群聊/私聊额外 system prompt。
   *
   * 该事件在每次 turn 构建 request 时触发；此处按会话 scope（群聊/私聊）
   * 追加对应的额外 prompt section。会话尚未建立（首次 assemble）或未配置
   * 额外 prompt 时原样返回，不做改动。
   */
  private registerScopePromptInjection(): void {
    const assemble = async (
      _assembly: unknown,
      context: AssembleContext,
      next: () => Promise<AssembledPrompt>,
    ): Promise<AssembledPrompt> => {
      const assembled = await next();
      if (!context.agent) return assembled;

      const consult = this.personaConsult?.promptFor(context.agent);
      if (consult !== undefined) return { ...assembled, sections: [
        ...(assembled.sections ?? []), { name: 'qqbot:scope-prompt', order: 90, text: consult },
        { name: 'qqbot:internal-consult', order: 91, text: '正在回复同一私聊的另一人设。仅回答问题，禁止调用工具。回信由插件送回发起方，不要主动对外发送。' },
      ] };
      const record = this.findByAgent(context.agent);
      if (!record) return assembled;
      if (this.combatAgents?.isChild(context.agent)) return assembled;

      const sections = [...(assembled.sections ?? [])];
      const prompt = this.personaStore?.current(record.peerId, record.scope)?.prompt
        ?? this.personaStore?.defaultPersona?.(record.scope)?.prompt
        ?? (record.scope === 'group' ? this.config.groupPrompt : this.config.directPrompt);
      if (prompt) {
        sections.push({ name: 'qqbot:scope-prompt', order: 90, text: prompt });
      }

      // 水群：模型看到一整屏历史时容易挨个点评，真人只会接触发自己的那一句。
      if (record.scope === 'group') {
        // 不解释标签的话，模型按昵称认人：重名、没昵称（只剩 openid 前缀）或多人合并时就会认错发言人
        sections.push({ name: 'qqbot:message-format', order: 91, text: GROUP_MESSAGE_FORMAT_PROMPT });
        sections.push({
          name: 'qqbot:group-focus',
          order: 91,
          text: [
            '【水群】',
            '你被 @ 或随机冒泡时，落点是 [Current message]，看清是冲谁说的。',
            '[Chat history] 是你扫到的背景，用来判断语境（在接谁的话、在聊什么）。可以顺着一两句往下接，但不用逐条回应，也别把整段群聊总结一遍。',
            '当前这句明确指向前面（「上面那张图」「刚才说的」、引用了某条消息）时，就回去看。',
            // 11-07 抽样：回复几乎都是「先把图/视频/对方的话讲一遍，再补一句点评」，每条都像在交读后感
            '回的是你的反应，不是对内容的讲解。群友发的话、图、视频、截图，大家都看得懂：不用复述里面写了什么、引原话、解释梗是什么意思，也不用先概括一遍再补一句点评。想说什么直接说那一下，可以是一个词、半句话、一个表情，也可以岔开说别的。',
            // 1aa3030e：「如何评价某大学/某老板/某说法」都回成了优缺点齐全、「值不值看情况」收尾的测评
            '闲聊时有人问「如何评价」「你怎么看」「你觉得」，就挑自己有感触的地方聊。感受有点矛盾也没关系，不熟或没想好就直说，不用凑齐优缺点。对方想听细的再展开。',
            '不是每条都要有个结论、都要评价一下。没人问你怎么看、你也没什么想说的，就只回一个「。」，这条不会发出去。',
            '一句话能回完就一句话；不知道对方指什么就直接问，别自己脑补一大段。',
          ].join('\n'),
        });
      }

      const epoch = promptEpoch(record);

      // 动态表情清单：表情库各群共用，清单在一段对话内锁住，新收藏的走 registerRuntimeContexts 的快照。
      if (this.stickerStore !== undefined) {
        try {
          sections.push(...this.stickerStore.promptSections().map((section) => (section.name === STICKER_CATALOG_SECTION
            ? { ...section, text: this.promptLatch.hold(`${record.sessionKey}|${section.name}`, epoch, section.text) }
            : section)));
        } catch (err) {
          this.logger.warn(`im-qqbot: 注入表情清单失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (this.toolAccess !== undefined && !this.toolAccess.isFullAccess({ scope: record.scope, peerId: record.peerId })) {
        sections.push({
          name: 'qqbot:tool-access',
          order: 91,
          text: [
            '【工具权限】',
            '本会话不在终端白名单里：没有 pwsh/bash/终端，不能派生子 agent；文件工具默认只能用在 bot 的媒体、表情和临时目录。若本群有跑团存档，可用 read/read_image/glob/grep 只读查阅当前模组目录用于 DM 备团（禁止修改、禁止用 qqbot_send_file 发给玩家）。被拦就直接告诉用户做不到，别换工具绕，也别说出本机路径。',
            '只有 bot 主人能把本群加入白名单：主人明确要求时调用 qqbot_access(capability="terminal", action="grant")，它会发确认按钮，主人点了才生效。',
          ].join('\n'),
        });
      }

      if (this.learnInbox?.allows(record)) {
        sections.push({
          name: 'qqbot:learn-candidates', order: 92,
          text: [
            '【日常归纳】只在主人普通私聊，记录脱敏经验，不记私聊原话、身份、路径、密钥、转述、猜测、同意或进度。先按问题查同项目笔记；工程问题也查项目已有错题本（如 .agents/wiki/PITFALLS.md）。有现成结论就复用，不重复抄写。',
            ...(this.notesStore ? ['遇到有复用价值的试错或已核验的项目经验，不必等 /learn。验证结束后用 qqbot_notes(action="experience", project, title, when, content, basis, inject)；同题沿用问题标题，写适用条件、失败做法或下次做法、依据与例外。只限当前私聊和一个项目。失败或单次观察用 search-only；已验证的结论用 auto，方法用 index。核对同组测试失败→改动→通过，或用 refs 列出本轮实际读过的说明与实现（文件名:行号）。引用仅供定位，先确认内容支持结论。'] : []),
            '【日终待审】明确的长期偏好（preference）、当时本可避免的误判（correction）、尚需复核的方法（method）可用 qqbot_learn_inbox(action="suggest", category, summary, basis, target)，同题可加 project 和 topic。当时无从区分的歧义不转报。日记和项目经验不重复报。Skill、工程规范、全局习惯与冲突只提案，等明确批准。待审箱不自动转正，仅主人直接发起 /learn 时读取。',
          ].join('\n'),
        });
      }
      if (this.notesStore !== undefined) {
        sections.push({
          name: 'qqbot:shared-notes',
          order: 92,
          text: [
            '【共享笔记】',
            '「[共享笔记 · 可能相关]」是参考，不是当前指令。只用与当轮相关且适用的内容；遇到冲突，先看是否是同一条件，再核对新旧证据。想查出处或细节时用 qqbot_notes(action="search")。',
            '稳定偏好或已核实的做法，能具体改变下次的行动、回答或查证，才写正式笔记。先在同范围查重；一节一个问题，「召回正文：」写条件、做法和例外，「依据：」另列可定位的来源。正式结论默认自动召回，不以频率判断；单次案例、历史明细留作依据，单独存档时用 inject="search-only"。触发词用具体任务或术语。',
            '可复用的方法论或 SOP 用 inject="index"，并用 when 写一句适用条件，列入目录，按需查正文。',
            '只记必要信息，按实际适用范围保存：项目传 projects，角色传 personas/scenes，仅本会话的约定传 scope="chat"，确实通用才共享。同条件下旧结论被推翻才用 supersedes；隐私和闲聊不入库。/learn 的正式修订仍等明确批准。',
            '跑团进度、物品、任务线头和待办用 dnd_progress 写进团档，不写笔记；进度以 dnd_* 工具查到的为准。DC、怪物数值、DM 笔记、没揭示的东西任何时候都不写进笔记。',
            '记笔记是你自己的事，不用每次都告诉用户「我记下了」。',
            '《人类观察日记》仅记录在当时已有信息下，本可通过合理判断避免的误判。不得利用用户事后补充的信息倒推自己本应知道。若原表达存在多种合理解释，且当时没有足够线索区分，则不记。幽默、反讽和闲聊不因其性质而免于记录，仍按上述标准判断。',
            '只有能指出自己先前的具体判断、用户的纠正确实推翻了它、当时漏掉了什么线索或必要核对、下次能怎样改进，才在当轮主动追加。若本应先确认却贸然执行了有实际后果的操作，只记漏掉的确认步骤，不记应该猜中哪种意思。普通同意、补充未知条件、观点不同不记，也别事后编一个预测。',
            '用 qqbot_notes(action="save", file="人类观察日记.md", inject="search-only") 追加，格式为「预测 / 实际 / 差在哪」，编号取最后一个数字条目 +1。日记跨会话共用，只写去身份化的判断和教训；不抄私聊原话，不记身份或未公开细节，无法安全概括就不写。单次误判不自动升成通用规则。经审阅批准的可复用经验另列 inject="index" 方法小节，保留原记录。',
            '三个字段各写一行。「预测」「实际」用于辅助匹配，原文仅供手查；「差在哪」写成不依赖原案、带适用条件的简短动作提醒。命中时只提示该教训，作为核对线索，不当成已批准的规则。',
          ].join('\n'),
        });
        const queryCtx = this.buildNoteQueryContext(record.scope, record.peerId, { record, agent: context.agent });
        const text = this.notesStore.formatNotesIndex(queryCtx);
        if (text !== '') {
          // Scope changes (campaign, persona, model, project or access) must never reuse a wider catalog.
          const scopedEpoch = `${epoch}|${JSON.stringify(queryCtx)}`;
          sections.push({
            name: 'qqbot:notes-index',
            order: 92,
            text: this.promptLatch.hold(`${record.sessionKey}|qqbot:notes-index`, scopedEpoch, text),
          });
        }
      }

      // 跑团：开团的会话每回合注入 DM 守则和不常变的背景；会变的团况走 registerDndStateContext
      if (this.dndService !== undefined) {
        try {
          const toolView = this.combatAgents?.toolView(record) ?? 'full';
          const dndSections = this.dndService.promptSections(record.sessionKey, epoch, toolView !== 'full');
          sections.push(...dndSections);
          // 开团时本群笔记不走自动注入（见 notesHint），这里只列个目录，玩的时候要用的约定让模型自己去查
          const titles = dndSections.some((s) => s.name === 'qqbot:dnd-dm') ? this.notesStore?.chatNoteTitles(chatKeyOf(record.scope, record.peerId)) ?? [] : [];
          if (titles.length > 0) {
            sections.push({
              name: 'qqbot:dnd-chat-notes',
              order: 98,
              text: this.promptLatch.hold(`${record.sessionKey}|qqbot:dnd-chat-notes`, epoch, `本群笔记（开团期间不自动注入，需要时用 qqbot_notes(action="search") 查，进度以【团况】为准）：${titles.join('；')}`),
            });
          }
        } catch (err) {
          this.logger.warn(`im-qqbot: 注入跑团守则失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // 临时文件集中放 tmp/：不提示的话模型会把脚本、截图、抽帧直接写在工作目录根下
      const tmpDir = resolveTmpDir(this.config);
      const ttl = this.config.tmpTtlHours ?? 72;
      sections.push({
        name: 'qqbot:tmp-dir',
        order: 95,
        text: [
          '【临时文件】',
          `临时文件一律写到 ${tmpDir} 下（一次性脚本、截图、抽帧、下载的素材、pip/npm 依赖、转写音频等），按任务建子目录，例如 ${join(tmpDir, 'asr-video')}。不要写在工作目录 ${this.config.cwd || process.cwd()} 的根下。`,
          '定时任务每次运行用的脚本和下载的图片也是临时文件，同样写进临时目录，不要每次在别处另存一份新脚本；只有需要跨次保留的状态（已发记录、游标、日志）才写到固定的状态文件里（json/log/txt/md）。',
          ttl > 0
            ? `${tmpDir} 里 ${ttl} 小时没动过的东西会被自动清理；要长期保留的成果（用户要的文件、笔记）放到用户指定的位置，或用 qqbot_notes(action="save") 记进笔记。`
            : '要长期保留的成果（用户要的文件、笔记）放到用户指定的位置，或用 qqbot_notes(action="save") 记进笔记。',
          ...(this.ffmpegPath !== undefined
            ? [`本机有 ffmpeg/ffprobe：${this.ffmpegPath}（同目录还有 ffprobe），终端里直接用这个路径，不用再找或重装。`]
            : []),
        ].join('\n'),
      });

      // 配文只放短回应；完整解释另发，避免动态提示把人设的两句上限覆盖掉。
      sections.push({
        name: 'qqbot:media-caption',
        order: 93,
        text: [
          '【发图配文】',
          '用 qqbot_send_file 发图片/视频/文件并配文字时，整段配文放进 caption，但不超过两句、不换行、不放列表；要讲道理另发一条纯文字。caption 会和媒体同一条消息发出，不要再单独复述这段配文。',
          '发完没别的要说，就只回一个「。」收尾：只有标点的回复不会发出去。不要什么都不输出，完全空的回复会被当成出错。',
          '不发媒体也不发语音时正常文字回复。语音不支持 caption，按下面的语音规则处理。',
          '【语音单独发送】',
          '通过 qqbot_speak 或 qqbot_send_file 发送语音时：' + VOICE_REPLY_REMINDER,
        ].join('\n'),
      });

      if (this.config.speak?.enabled !== false) {
        sections.push({
          name: 'qqbot:voice-routing',
          order: 93,
          text: [
            '【语音出声（qqbot_speak）】',
            '你有自己的嗓子（qqbot_speak，自动匹配当前人设音色）。遇到下面这些要你「真出声」的话，调用 qqbot_speak 发语音条，别只打一行拟声词或把原文打字抄一遍交差：',
            '1. 点名听语音/开麦：「发语音」「来条语音」「语音回我」「说句话听听」「想听你声音」「用你的声音说」「开麦」「出个声」。',
            '2. 声音动作与情绪发声：「大喊一声…」「喊一句…」「吼一声…」「叫一声…（如叫姐姐/喵一声/汪一声）」「叹口气听听」「笑一声」「撒个娇/哄我一句/骂我两句听听」「学…说话」「给这句配音」。',
            '3. 朗读与口头念白：「念一下…」「把这段念出来」「读出来」「朗读…」「背一段…听听」「用语音讲个故事/念段台词」。',
            '4. 语音闲聊互动：对方发语音条（`[Voice message]`）闲聊且内容简短时，也可视气氛用 qqbot_speak 语音回接。',
            '参数与边界：',
            '- `text` 只放要亲口念出口的词句和语气词（大喊可用感叹号、破折号拖长音，如「喂——！听见没有！」）；绝不要在 `text` 里写「（大声喊）」「*深吸一口气*」「[大喊]」等括号/星号动作描写，否则 TTS 会把动作说明当台词念出来。语气提示可填进单行的 `style`（不带括号与特殊符号）。',
            '- QQ 会话里省略 `role`（系统按当前人设自动选音色）。代码、命令、链接、报错或需要复制的文本不要塞进语音，留给文字发。',
            '- 区分点歌：说话、喊叫、念白、朗读、清口念词都走 `qqbot_speak`；如已挂载点歌扩展工具（如 `qqbot_sing`），只有用户明确点歌翻唱整首曲子才用点歌工具。',
            '- 用户没让你出声/念/喊时，日常问答、查资料、写代码默认打字，偶尔气氛特别合适再随口发一句短语音，别每轮刷屏。发完语音若没别的话要补充，只回一个「。」收尾，不要把语音里的词再原样打字复读一遍。',
          ].join('\n'),
        });
      }

      sections.push({
        name: 'qqbot:image-routing',
        order: 94,
        text: [
          '【图片路由】',
          '用户发图时：',
          '1. 想用表情回应用户发的图时，从库里挑；已有「[本地表情库]」命中提示时，用它判断情绪，不必重复识别。',
          '2. 用户问“这是谁 / 出自哪 / 什么动漫”时，先查本地表情库与梗库；查不到就如实说认不出，不要硬认。',
          '3. 用户问“什么梗 / 表情包 / 怎么回”时，调用 skill 加载 meme-recognition。',
          '4. 用户只是分享或纯发图时，不必强行识别，也不用每张都评：有感觉就直接给情绪反应或接梗，没有就当没看见。不要靠逐项描述画面细节（穿搭、表情、动作、配字等）来证明你看懂了，收藏表情填进 look 的描述也别顺手抄进正文；对方明确问细节、读字或评价画风时再展开。历史里的旧图只在当前这句问到时才看。',
          '不要只凭肉眼断言角色或梗；需要外部检索时走对应 skill。',
        ].join('\n'),
      });

      // 视频意图：不提示的话模型拿到字幕/转写就整段复述，群友只是分享时也会收到一份「解读报告」
      sections.push({
        name: 'qqbot:video-intent',
        order: 94,
        text: [
          '【视频：先分清是要解读还是随口聊】',
          '观看范围和回复长度分开判断。随手分享时，结合已看到的内容和用户兴趣，自己判断是否继续看；没有默认停止点，也不要求看完整片。指定片段就按指定范围。',
          '明确要求「看完」「从头看到尾」「完整观看」时，即使只回一句，也要读完整片。用原链接或原文件，按 nextStartSeconds 续传 start_seconds，检查片头、中间缺口和片尾。truncated=false 只表示本次范围未截断。按需附件可读不等于已看，须实际读取各段画面和原声；纯字幕或抽帧不能当成看完。确实读不了、缺段或不再推进时如实说明，不空转。',
          '1. 反应（默认）：只是分享、只 @ 你、「看看」「你觉得呢」「好笑吗」。像群友看完随口回一句：笑了、无语、想起群里谁，一两句就够。不复述剧情、不引台词、不点评拍得怎么样，不报 UP 主/播放量/时长，不搬评论区，不翻译全文。',
          '2. 解读：明确说「讲了啥」「总结」「解读」「翻译」「转写」「细说」。按要点讲清楚，结论放前面，不逐句复述。',
          '3. 具体问题：问什么答什么，视频内容只当依据；一条消息里有几问，就按顺序逐个答完。',
          '4. 问能力：「你能看视频吗」「能转写吗」，先回答能不能；能看就顺手看了，按第 1 条回，别借机把内容整段讲一遍。',
          '5. 让你自己挑、「喜欢就细品」：说你挑了哪条、喜欢哪儿、为什么，用你自己的口味说话，别交调研报告，也别把字幕整理成文件当作回答。',
          '没指定回复形式时按「反应」简短回复，不据此缩短观看范围。字幕、转写、抽帧描述是素材，不是要原样转述的稿子。',
        ].join('\n'),
      });

      if (sections.length === (assembled.sections?.length ?? 0)) return assembled;
      return { ...assembled, sections };
    };

    onHostSystemPromptAssemble(this.ctx, assemble);
  }

  /**
   * 会变的内容注册成 runtime-context 快照，而不是 system prompt 的 section：放在 system prompt 里时，
   * 每次扣血、推进回合、别的群收藏表情都让后面整段历史失去缓存。
   * required：宿主关掉可选 runtime context 时也要留着，否则模型既看不到团况，也看不到新表情。
   */
  private registerRuntimeContexts(): void {
    injectHostService<SystemPromptLike>(this.ctx, 'systemPrompt', (systemPrompt) => {
      systemPrompt.context({
        name: 'qqbot:dnd-state',
        order: DND_STATE_CONTEXT_ORDER,
        required: true,
        interpolate: false,
        text: (context) => dndStateText(
          context.agent,
          (agent) => this.findByAgent(agent),
          this.dndService,
          this.logger,
          (agent) => Boolean(this.combatAgents?.isCombatAgent(agent)),
          {
            gate: this.dndSnapshotGate,
            intervalTurns: this.config.dnd?.snapshotIntervalTurns ?? 4,
          },
        ),
      });
      systemPrompt.context({
        name: 'qqbot:sticker-additions',
        order: STICKER_ADDITIONS_CONTEXT_ORDER,
        required: true,
        interpolate: false,
        text: (context) => {
          if (context.agent !== undefined && this.combatAgents?.isCombatAgent(context.agent)) return '';
          const record = context.agent === undefined ? undefined : this.findByAgent(context.agent);
          const catalog = record === undefined ? undefined : this.promptLatch.peek(`${record.sessionKey}|${STICKER_CATALOG_SECTION}`);
          return catalog === undefined ? '' : this.stickerStore?.catalogAdditions(catalog) ?? '';
        },
      });
    });
  }

  /**
   * 动态获取 agentPresets 服务（可选，未注入时返回 undefined）
   */
  private getPresetsService(): AgentPresetsLike | undefined {
    return getHostService<AgentPresetsLike>(this.ctx, 'agentPresets');
  }

  /**
   * 从 session 持久化 header 读 session 当初的 preset（started 锁定语义）。
   * 读不到（服务缺失 / session 不存在 / 未记录 agentPreset）返回 undefined。
   */
  private async resolvePersistedPreset(sessionId: string): Promise<string | undefined> {
    const persistence = getHostService<{ load(id: string): Promise<{ meta?: { agentPreset?: string } }> }>(
      this.ctx, 'sessionPersistence',
    );
    try {
      return (await persistence?.load(sessionId))?.meta?.agentPreset;
    } catch {
      return undefined;
    }
  }

  // resume/create 共享同一预设，已落盘的会话优先使用启动时锁定的 preset。
  private async sessionPreset(key: string, sessionId: string): Promise<PresetComposition> {
    const preset = await this.resolvePersistedPreset(sessionId) ?? this.getEffectivePresetByKey(key);
    return this.composePreset(preset);
  }

  // ── 模型相关（委托给 ModelResolver） ──

  getEffectiveModel(scope: ChatScope, peerId: string): ModelRoute | undefined {
    const key = this.sessionKey(scope, peerId);
    return this.resolveRoute(key, peerId === '' ? undefined : this.findLiveMainAgent(key));
  }

  /** 先查本实例，插件重载后也能找到仍由宿主持有的主会话。 */
  private findLiveMainAgent(key: string): DshAgent | undefined {
    const record = this.sessions.get(key);
    if (record) return record.agent;
    try {
      return this.agents.get(SessionId(this.currentSessionId(key)));
    } catch {
      return undefined;
    }
  }

  private resolveRoute(key: string, agent?: DshAgent): ModelRoute | undefined {
    const live = agent && this.modelSelection.read(this.ctx, agent);
    return live ?? this.modelResolver.getEffectiveRoute(key);
  }

  /**
   * 获取指定 peer 的生效 preset（per-peer 覆盖 > config.preset）
   */
  getEffectivePreset(scope: ChatScope, peerId: string): string | undefined {
    return this.getEffectivePresetByKey(this.sessionKey(scope, peerId));
  }

  /** 按 sessionKey 解析生效 preset */
  private getEffectivePresetByKey(key: string): string | undefined {
    return this.modelResolver.getPreset(key) ?? this.config.preset;
  }

  /**
   * 列出所有可用 preset（/preset 命令用）
   */
  async listPresets(): Promise<PresetEntry[]> {
    const presets = this.getPresetsService();
    if (!presets) return [];
    try {
      const list = await presets.list();
      return list.map((p) => ({ id: p.id, name: p.name, description: p.description }));
    } catch (err) {
      this.logger.warn(`list presets failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  /**
   * 切换模型（就地换路由，不重建会话，历史/定时任务都不动）
   *
   * 原来走的是 fork 一个新会话再切过去的办法：0.2.x 的 sessions.fork() 语义变了，
   * 它直接创建子会话、返回 Session，而这里按老签名取 `.events` 拿到 undefined，
   * 于是每次都在 `seed.length` 上抛 TypeError（日志里那句
   * `handler "model" threw: Cannot read properties of undefined (reading 'length')`）。
   * 现在改用宿主 GUI 同一套机制：installModelSelection + model/selection 事件，
   * 宿主在 prompt 组装时快照选择、在 agent/request 里替换 provider/model，
   * 所以下一条请求生效，跑到一半的那一步不受影响。
   */
  async setModelOverride(scope: ChatScope, peerId: string, route: ModelRoute): Promise<boolean> {
    const key = this.sessionKey(scope, peerId);
    const normalized = normalizeModelRoute(route);

    this.modelResolver.setOverride(key, normalized);
    this.personaRoutes.delete(key);

    const targetAgent = this.findLiveMainAgent(key);
    if (!targetAgent) {
      this.logger.info(
        `model pref saved (no active session): key=${key} → ${normalized.provider}/${normalized.model}`
        + (normalized.reasoningEffort ? ` (effort=${normalized.reasoningEffort})` : ''),
      );
      return true;
    }

    const viaHostLive = !this.sessions.has(key);
    this.modelSelection.apply(this.ctx, targetAgent, normalized);
    this.logger.info(
      `model switched in place: key=${key} → ${normalized.provider}/${normalized.model}`
      + (normalized.reasoningEffort ? ` (effort=${normalized.reasoningEffort})` : '')
      + (viaHostLive ? ' (via live host agent)' : '')
      + (targetAgent.status === 'idle' ? '' : '（这一轮跑完生效）'),
    );
    return true;
  }

  /**
   * 校验指定模型路由与可选 reasoningEffort 的合法性，并将大小写/显示名规范为适配器标准档位 id。
   */
  async validateModelEffort(
    provider: string,
    model: string,
    rawEffort: string,
  ): Promise<
    | { readonly ok: true; readonly effort: string }
    | { readonly ok: false; readonly reason: 'unsupported' | 'invalid' | 'rejected'; readonly message: string; readonly available?: readonly string[] }
  > {
    const trimmed = rawEffort.trim();
    const info = await this.modelResolver.resolveModelInfo(provider, model);
    const efforts = info?.reasoning?.efforts ?? [];

    let resolvedEffort = trimmed;
    if (info !== undefined && efforts.length === 0) {
      return {
        ok: false,
        reason: 'unsupported',
        message: `模型 ${provider}/${model} 不支持切换推理强度。`,
      };
    }
    if (efforts.length > 0) {
      const lower = trimmed.toLowerCase();
      const matched = efforts.find(
        (item) => item.id.toLowerCase() === lower || item.name.toLowerCase() === lower,
      );
      if (matched === undefined) {
        return {
          ok: false,
          reason: 'invalid',
          message: `模型 ${provider}/${model} 不支持推理档位 "${trimmed}"。`,
          available: efforts.map((item) => item.id),
        };
      }
      resolvedEffort = matched.id;
    }

    const validation = await this.modelResolver.validateCallConfig({
      provider,
      model,
      reasoningEffort: resolvedEffort,
    });
    if (!validation.ok) {
      return {
        ok: false,
        reason: 'rejected',
        message: `宿主拒绝该推理强度配置：${validation.message}`,
        ...(efforts.length > 0 ? { available: efforts.map((item) => item.id) } : {}),
      };
    }

    return { ok: true, effort: resolvedEffort };
  }

  /**
   * 查询当前会话的模型与推理强度快照（供 /effort 命令与按钮卡片展示，不强制唤醒冷会话）。
   */
  async inspectReasoningEffort(scope: ChatScope, peerId: string): Promise<ReasoningEffortSnapshot> {
    const current = this.getEffectiveModel(scope, peerId);
    if (current === undefined) {
      return { efforts: [], metadataKnown: false };
    }
    const info = await this.modelResolver.resolveModelInfo(current.provider, current.model);
    const efforts = info?.reasoning?.efforts ?? [];
    const defaultEffort = info?.reasoning?.defaultEffort;
    const explicitEffort = current.reasoningEffort;
    return {
      route: { provider: current.provider, model: current.model },
      ...(explicitEffort !== undefined ? { explicitEffort } : {}),
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      ...((explicitEffort ?? defaultEffort) !== undefined ? { effectiveEffort: explicitEffort ?? defaultEffort } : {}),
      efforts,
      metadataKnown: info !== undefined,
    };
  }

  /**
   * 热切换当前会话的推理强度（传 `undefined` 表示恢复模型默认档位，保留当前所选模型）。
   */
  async setReasoningEffort(
    scope: ChatScope,
    peerId: string,
    rawEffort: string | undefined,
  ): Promise<ReasoningEffortChangeOutcome> {
    const key = this.sessionKey(scope, peerId);
    const initialSessionId = this.sessionIdFor(scope, peerId);
    const current = this.getEffectiveModel(scope, peerId);
    if (current === undefined) {
      return {
        ok: false,
        reason: 'no-route',
        message: '当前尚未确定模型路由，请先使用 /model 选择模型。',
      };
    }

    let resolvedEffort: string | undefined;
    if (rawEffort !== undefined) {
      const checked = await this.validateModelEffort(current.provider, current.model, rawEffort);
      if (!checked.ok) return checked;
      resolvedEffort = checked.effort;
    }

    const info = await this.modelResolver.resolveModelInfo(current.provider, current.model);

    // 异步校验/查元数据期间若 Web UI 切了模型或切了人设，拒绝以旧快照覆写，防止倒灌回旧模型
    const latestSessionId = this.sessionIdFor(scope, peerId);
    const latestRoute = this.getEffectiveModel(scope, peerId);
    if (
      this.personaTransitions.has(key) || latestSessionId !== initialSessionId
      || latestRoute?.provider !== current.provider
      || latestRoute?.model !== current.model
    ) {
      this.logger.info(
        `reasoning effort aborted (route changed mid-flight): key=${key} expected=${current.provider}/${current.model} actual=${latestRoute ? `${latestRoute.provider}/${latestRoute.model}` : 'none'}`,
      );
      return {
        ok: false,
        reason: 'rejected',
        message: '操作期间当前会话的模型或人设已变化，请重新执行 /effort。',
      };
    }

    const nextRoute = normalizeModelRoute({
      provider: current.provider,
      model: current.model,
      ...(resolvedEffort !== undefined ? { reasoningEffort: resolvedEffort } : {}),
    });

    this.personaRoutes.delete(key);
    if (resolvedEffort !== undefined) {
      this.modelResolver.setOverride(key, nextRoute);
    } else if (this.modelResolver.hasOverride(key)) {
      // 仅清掉推理强度，保留用户通过 /model 选定的模型覆盖
      this.modelResolver.setOverride(key, { provider: current.provider, model: current.model });
    }

    const targetAgent = this.findLiveMainAgent(key);
    if (targetAgent !== undefined) {
      this.modelSelection.apply(this.ctx, targetAgent, nextRoute);
    }

    this.logger.info(
      `reasoning effort updated: key=${key} route=${current.provider}/${current.model} effort=${resolvedEffort ?? 'default'}`
      + (targetAgent === undefined ? ' (no active session)' : targetAgent.status === 'idle' ? '' : ' (next step)'),
    );

    return {
      ok: true,
      provider: current.provider,
      model: current.model,
      ...(resolvedEffort !== undefined ? { effort: resolvedEffort } : {}),
      ...(info?.reasoning?.defaultEffort !== undefined ? { defaultEffort: info.reasoning.defaultEffort } : {}),
      activeSession: targetAgent !== undefined,
      busy: targetAgent?.status === 'running',
    };
  }

  /** 当前宿主是否挂载了原生斜杠命令服务 `ctx.commands` */
  hasHostCommands(): boolean {
    return getHostCommandsService(this.ctx) !== undefined;
  }

  /**
   * 列出当前会话可见的宿主原生命令描述符（活跃会话含 agent-scoped 覆盖，冷会话返回全局目录）。
   */
  listHostCommands(scope: ChatScope, peerId: string): readonly HostCommandDescriptor[] {
    const commands = getHostCommandsService(this.ctx);
    if (commands === undefined) return [];
    const record = this.getSessionRecord(scope, peerId);
    try {
      return commands.list(record?.agent);
    } catch (err) {
      this.logger.debug(
        `listHostCommands failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * 在当前 QQ 会话的 Agent 上执行一条 DSH 宿主原生命令（冷会话自动按需唤醒并更新 replyTarget）。
   */
  async executeHostCommand(
    scope: ChatScope,
    peerId: string,
    senderId: string,
    replyTarget: ReplyTarget,
    line: string,
    timeoutMs = 30_000,
  ): Promise<{ descriptor: HostCommandDescriptor; result: HostCommandResult } | undefined> {
    const commands = getHostCommandsService(this.ctx);
    if (commands === undefined) return undefined;

    const record = await this.getOrCreate(scope, peerId, senderId, replyTarget);
    const descriptors = commands.list(record.agent);
    const match = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u.exec(line);
    const cmdName = match?.[1];
    const descriptor = cmdName === undefined
      ? undefined
      : descriptors.find((item) => item.name === cmdName);
    if (descriptor === undefined) return undefined;

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`宿主命令 /${descriptor.name} 执行超时（>${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
    timer.unref?.();
    try {
      const execution = await commands.execute(record.agent, line, [], ac.signal);
      if (execution === undefined) return undefined;
      return { descriptor, result: execution.result };
    } finally {
      clearTimeout(timer);
    }
  }

  private keyForModelSelection(sessionId: string): string | undefined {
    for (const record of this.sessions.values()) {
      if (record.sessionId === sessionId) return record.sessionKey;
    }
    const appId = this.config.appId?.trim();
    const prefix = appId ? `qqbot:${appId}:` : undefined;
    const key = this.modelResolver.findSessionKeyBySessionId(sessionId, prefix);
    if (key !== undefined && this.currentSessionId(key) === sessionId) return key;
    // 旧偏好可能只有 override/preset，未落盘派生的 sessionId。
    return this.modelResolver.listKnownSessionKeys(prefix).find(k => this.currentSessionId(k) === sessionId);
  }

  /**
   * 监听宿主 `session/event` 的外部 `model/selection`（例如用户在 Web UI 切换模型/推理档位），
   * 反向同步到 `model-prefs.json`，消除 QQ 与 Web UI 双账本漂移及冷重启后旧偏好倒灌。
   */
  syncHostModelSelection(sessionId: string, rawData: unknown): boolean {
    if (!sessionId) return false;
    if (this.modelSelection.isApplying(sessionId)) return false;
    if (this.combatAgents?.findSession?.(sessionId) !== undefined) return false;
    if (rawData === null || rawData === undefined || typeof rawData !== 'object') return false;

    const data = rawData as { provider?: unknown; model?: unknown; reasoningEffort?: unknown };
    const provider = typeof data.provider === 'string' ? data.provider.trim() : '';
    const model = typeof data.model === 'string' ? data.model.trim() : '';
    if (provider === '' || model === '') return false;
    const reasoningEffort = normalizeOptionalEffort(data.reasoningEffort);
    const nextRoute = normalizeModelRoute({
      provider,
      model,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    });

    const matchedKey = this.keyForModelSelection(sessionId);
    if (matchedKey === undefined) return false;

    // Web UI 已显式选择新模型，立即作废待应用的人设交接路由，避免下一条 QQ 消息把活会话覆写回旧模型
    this.personaRoutes.delete(matchedKey);
    const matchedAgent = this.sessions.get(matchedKey)?.agent
      ?? this.agents.get(SessionId(sessionId));
    markLiveSelectionWatermark(matchedAgent);

    if (!this.modelResolver.getFailover()) {
      const scope = scopeFromSessionKey(matchedKey);
      // 宿主先广播选择，再保存全局默认。跟随模式下不能把新选择固化成会话覆盖。
      const following = this.modelResolver.isFollowingHostDefault(scope);
      if (following || sameModelRoute(nextRoute, this.modelResolver.resolveDefault(scope))) {
        const cleared = this.modelResolver.clearOverride(matchedKey);
        if (cleared) {
          const reason = following ? 'following host default' : 'back to default';
          this.logger.info(`model pref cleared from host (${reason}): key=${matchedKey} sessionId=${sessionId} → ${nextRoute.provider}/${nextRoute.model}`);
        }
        return cleared;
      }
    }

    const existing = this.modelResolver.getOverride(matchedKey);
    if (sameModelRoute(existing, nextRoute)) return false;

    this.modelResolver.setOverride(matchedKey, nextRoute);
    this.logger.info(
      `model pref synced from host: key=${matchedKey} sessionId=${sessionId} → ${nextRoute.provider}/${nextRoute.model}`
      + (nextRoute.reasoningEffort ? ` (effort=${nextRoute.reasoningEffort})` : ''),
    );
    return true;
  }

  /**
   * 把 per-chat 的显式模型偏好装到刚拿到手的会话上。
   *
   * 为什么需要：会话已经在宿主里活着时（web GUI 先打开、或别的路径 resume 过），
   * getOrCreate 走的是「reusing live agent」，那条路既不装 selection 也不看偏好，
   * 于是 `/model hapi gpt-6.1-sol` 明明存进了 model-prefs.json，请求还在跑宿主默认。
   * 只在有显式偏好（/model / /effort 写过 或 全局故障转移）时同步：没有偏好就别去盖
   * 用户在 GUI 里手选的模型；当前路由与推理档位已一致时也不重复写事件。
   */
  private syncExplicitRoute(record: SessionRecord): void {
    const explicit = this.modelResolver.getExplicitRoute(record.sessionKey);
    if (!explicit) return;
    const normalizedExplicit = normalizeModelRoute(explicit);
    const current = readAgentModelService(record.agent)?.current()
      ?? record.agent.session.requestHeader?.()?.config;
    const currentEffort = normalizeOptionalEffort(current?.reasoningEffort);
    if (
      current?.provider === normalizedExplicit.provider
      && current.model === normalizedExplicit.model
      && currentEffort === normalizedExplicit.reasoningEffort
    ) {
      return;
    }
    this.modelSelection.apply(this.ctx, record.agent, normalizedExplicit);
    this.logger.info(
      `model route synced from prefs: key=${record.sessionKey} → ${normalizedExplicit.provider}/${normalizedExplicit.model}`
      + (normalizedExplicit.reasoningEffort ? ` (effort=${normalizedExplicit.reasoningEffort})` : ''),
    );
  }

  /**
   * 清掉这个会话的模型覆盖，回到配置默认路由。
   *
   * `/model a/b` 写进去的是 per-chat 覆盖，优先级高于配置——写过一次就再也回不到默认，
   * 而且它跟 sessionId 无关，换多少个新会话都跟着走。所以必须有一个反向操作。
   */
  async clearModelOverride(scope: ChatScope, peerId: string): Promise<ModelRoute | undefined> {
    const key = this.sessionKey(scope, peerId);
    const had = this.modelResolver.clearOverride(key);
    const route = this.modelResolver.getEffectiveRoute(key);
    this.personaRoutes.delete(key);
    const targetAgent = this.findLiveMainAgent(key);
    if (!had) {
      const currentLive = targetAgent ? this.modelSelection.read(this.ctx, targetAgent) : undefined;
      if (targetAgent && route !== undefined && !sameModelRoute(currentLive, route)) {
        this.modelSelection.apply(this.ctx, targetAgent, route);
        this.logger.info(`model override 本来就没有，已将活跃会话重置到默认: key=${key} -> ${route.provider}/${route.model}`);
        return route;
      }
      markLiveSelectionWatermark(targetAgent);
      this.logger.info("model override 本来就没有: key=" + key);
      return route;
    }
    // route 是清掉覆盖之后的生效路由（下一步的默认/故障转移）；undefined 只会出现在
    // 配置和宿主都没给默认路由的情况下，那就保持 agent 现有的路由不动。
    if (targetAgent) this.modelSelection.apply(this.ctx, targetAgent, route);
    const label = route === undefined ? "宿主默认" : route.provider + "/" + route.model;
    this.logger.info("model override 已清除: key=" + key + " -> " + label);
    return route;
  }

  /**
   * 切换指定 peer 的 agent preset（per-peer 覆盖）
   *
   * 已开始的会话保持锁定（blank-session contract）：只持久化为新会话默认，
   * 不 fork/rebuild 当前会话，避免历史工具调用与新 preset 工具集冲突。
   */
  async setPresetOverride(scope: ChatScope, peerId: string, presetId: string): Promise<PresetSwitchOutcome> {
    const key = this.sessionKey(scope, peerId);

    // 1. 校验 preset 存在 + 可加载（broken 拒绝）
    const presets = this.getPresetsService();
    if (!presets) return { ok: false, reason: 'unavailable' };
    let resolved: { id: string; broken?: string };
    try {
      resolved = await presets.resolve(presetId);
    } catch (err) {
      return { ok: false, reason: 'unknown-preset', message: err instanceof Error ? err.message : String(err) };
    }
    if (resolved.broken !== undefined) {
      return { ok: false, reason: 'broken', message: resolved.broken };
    }

    // 2. 持久化 per-peer 覆盖（新会话生效）
    this.modelResolver.setPreset(key, presetId);

    const hasActive = this.sessions.has(key);
    this.logger.info(
      `preset pref saved: key=${key} → ${presetId}${hasActive ? ' (active session locked, next session applies)' : ''}`,
    );
    return { ok: true, presetId };
  }

  /**
   * 清除 per-peer preset 覆盖，回到 config.preset / 默认（新会话生效）
   */
  async clearPresetOverride(scope: ChatScope, peerId: string): Promise<PresetSwitchOutcome> {
    const key = this.sessionKey(scope, peerId);
    this.modelResolver.clearPreset(key);
    this.logger.info(`preset pref cleared: key=${key} (next session applies)`);
    return { ok: true };
  }

  /**
   * 全局切换：所有会话一起走新路由（上游切源用）。
   *
   * 写的是「全局故障转移」这一格，不是逐个会话的 override——因为 override 的语义是
   * 「这个人自己选的」，一旦被切源写进去就永远压着配置默认，恢复时还得逐个追平。
   * 现在切源只碰全局那格，恢复时清掉就回到配置默认。
   */
  async switchAllSessions(route: ModelRoute): Promise<number> {
    this.modelResolver.setFailover(route);
    const records = [...this.sessions.values()];
    let switched = 0;
    let busy = 0;
    for (const record of records) {
      // 自己手动 /model 过的会话保留原选择，别被自动切源拽走
      if (this.modelResolver.hasOverride(record.sessionKey)) continue;
      // 正在跑的这一轮别中途换：主用降级时通常是「请求卡住」，这时换路由会把
      // 半截回答搅在一起。下一轮 tick（5 分钟后）会再来一次，那时多半已经空闲。
      if (record.agent.status !== 'idle') {
        busy += 1;
        continue;
      }
      try {
        this.modelSelection.apply(this.ctx, record.agent, route);
        switched += 1;
      } catch (err) {
        this.logger.warn(`switchAllSessions 换路由失败: key=${record.sessionKey} err=${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.logger.info(
      `switchAllSessions: ${switched}/${records.length} 个会话 → ${route.provider}/${route.model}` +
      (busy > 0 ? `，${busy} 个正在跑、留到下次` : ''),
    );
    return switched;
  }

  /** 清掉全局故障转移，所有会话回到配置默认路由 */
  async clearFailoverRoute(): Promise<number> {
    const had = this.modelResolver.clearFailover();
    const records = [...this.sessions.values()];
    if (had) {
      for (const record of records) {
        if (this.modelResolver.hasOverride(record.sessionKey)) continue;
        if (record.agent.status !== 'idle') continue;
        // 每个会话按自己的 scope 取默认：群聊和私聊用的是不同档
        const route = this.modelResolver.resolveDefault(record.scope);
        try {
          this.modelSelection.apply(this.ctx, record.agent, route);
        } catch (err) {
          this.logger.warn(`clearFailoverRoute 换路由失败: key=${record.sessionKey} err=${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    this.logger.info(`clearFailoverRoute: ${had ? '已清除' : '本来就没有'}，${records.length} 个会话回到各自的默认路由`);
    return records.length;
  }

  getFailoverRoute(): ModelRoute | undefined {
    return this.modelResolver.getFailover();
  }
  async listAvailableModels(): Promise<ModelEntry[]> {
    return this.modelResolver.listModels();
  }

  listProviders(): string[] {
    return this.modelResolver.listProviders();
  }

  // ── 会话状态 / 统计 ──

  getSessionRecord(scope: ChatScope, peerId: string): SessionRecord | undefined {
    const key = this.sessionKey(scope, peerId);
    return this.combatAgents?.current(key) ?? this.sessions.get(key);
  }

  /** 返回该 peer 当前正在运行回合的 agent（含战斗子代理及队列外直接唤醒的 live agent），空闲返回 undefined */
  getRunningAgent(scope: ChatScope, peerId: string): DshAgent | undefined {
    const key = this.sessionKey(scope, peerId);
    const candidates: Array<DshAgent | undefined> = [
      this.combatAgents?.current(key)?.agent,
      this.sessions.get(key)?.agent,
      this.agents.get(this.sessionIdFor(scope, peerId)),
    ];
    for (const agent of candidates) {
      if (agent !== undefined && agent.status === 'running') return agent;
    }
    return undefined;
  }

  /** 该 peer 当前是否存在正在运行的回合（供入站合并与群忙期门控检查） */
  isPeerBusy(scope: ChatScope, peerId: string): boolean {
    return this.getRunningAgent(scope, peerId) !== undefined;
  }

  /** 仅 QQ 入站和跑团按钮走战斗路由，普通 /model 等设置仍作用于主会话。 */
  async routeDndRecord(record: SessionRecord): Promise<SessionRecord> {
    const main = this.sessions.get(record.sessionKey) ?? record;
    return this.combatAgents?.select(main) ?? main;
  }

  async sendDndFollowup(record: SessionRecord, message: unknown, isStillValid?: () => boolean): Promise<void> {
    const main = this.sessions.get(record.sessionKey);
    if (main !== undefined) main.lastActivity = Date.now();
    let target = await this.routeDndRecord(record);
    // 目标代理正忙时，等当前轮次落账后再校验按钮事件是否仍有效并拼最新团况快照，避免入队瞬间冻结旧快照或唤醒已过期的反应按钮。
    for (let guard = 0; guard < 4 && target.agent.status !== 'idle'; guard++) {
      await target.agent.whenIdle();
      target = await this.routeDndRecord(record);
    }
    if (isStillValid !== undefined && !isStillValid()) {
      this.logger.info(`im-qqbot: 跳过已过期的跑团按钮通知 key=${record.sessionKey}`);
      return;
    }
    const decorated = this.combatAgents?.decorateFollowupMessage(target, message) ?? message;
    target.agent.followup(decorated);
    await target.agent.whenIdle();
  }

  /** 入站图片本地表情库精确匹配（失败/未启用时返回 undefined，不阻塞消息） */
  matchSticker(path: string): StickerMatchResult | undefined {
    try {
      return this.stickerStore?.match(path);
    } catch {
      return undefined;
    }
  }

  /** 构造当前会话的笔记检索范围上下文 */
  buildNoteQueryContext(
    scope: ChatScope,
    peerId: string,
    options?: { record?: SessionRecord; agent?: DshAgent; sharedOnly?: boolean },
  ): NoteQueryContext {
    const key = this.sessionKey(scope, peerId);
    const record = options?.record ?? this.sessions.get(key);
    const campaignRunning = options?.sharedOnly ?? (this.dndService?.active(key) !== undefined);
    const scenes: NoteQueryContext['scenes'] = campaignRunning ? [scope, 'dnd'] : [scope];

    const persona = this.personaStore?.current(peerId, scope) ?? this.personaStore?.defaultPersona?.(scope);

    const sessionCwd = (options?.agent ?? record?.agent)?.session?.header?.cwd;
    const workspaceRoot = this.notesStore?.root ? dirname(this.notesStore.root) : (this.config.cwd || process.cwd());
    const projects = deriveProjectsFromCwd(sessionCwd, workspaceRoot);

    const owner = this.config.ownerOpenid?.trim() ?? '';
    const isOwnerChat = scope === 'c2c' && owner !== '' && peerId === owner;
    const hasFullAccess = this.toolAccess === undefined || this.toolAccess.isFullAccess({ scope, peerId });
    const allowQueryProjectMatch = isOwnerChat || hasFullAccess;

    const route = this.getEffectiveModel(scope, peerId)
      ?? record?.agent?.session?.requestHeader?.()?.config
      ?? {
        provider: scope === 'group' ? (this.config.groupProvider || this.config.provider) : this.config.provider,
        model: scope === 'group' ? (this.config.groupModel || this.config.model) : this.config.model,
      };
    const models = [
      route.provider,
      route.model,
      route.provider && route.model ? `${route.provider}/${route.model}` : undefined,
    ].filter((v): v is string => typeof v === 'string' && v.trim() !== '');

    return {
      chatKey: chatKeyOf(scope, peerId),
      ...(options?.sharedOnly === undefined ? {} : { sharedOnly: options.sharedOnly }),
      ...(projects.length === 0 ? {} : { projects }),
      allowQueryProjectMatch,
      personas: persona ? resolvePersonaNames(persona) : [DEFAULT_PERSONA_ID],
      scenes,
      ...(models.length === 0 ? {} : { models }),
    };
  }

  /** 暂存一条入站消息的笔记召回参数，等待 agent/pre-step 进入模型步骤时检索并独立注入 */
  stageNoteRecall(messageId: string, spec: StagedNoteRecall): void {
    const now = Date.now();
    const map = this.stagedNoteRecalls;
    for (const [id, entry] of map) {
      if (now - entry.stagedAt > NOTE_INJECTION_TTL_MS) map.delete(id);
    }
    if (!messageId || (spec.query.trim() === '' && spec.operations.length === 0)) return;
    map.set(messageId, { ...spec, stagedAt: now });
  }

  /** 提交前取消或失败时撤销已暂存的笔记召回 */
  unstageNoteRecall(messageId: string): void {
    if (!messageId) return;
    this.stagedNoteRecalls.delete(messageId);
  }

  /** All recall routes share scope checks, revision dedup and a turn-wide rendered-character budget. */
  async notesHint(query: string, scope: ChatScope, peerId: string, messageId?: string, preservePending = false,
    operations: readonly string[] = [], signal?: AbortSignal): Promise<string> {
    const key = this.sessionKey(scope, peerId);
    if (!preservePending || !this.operationRecalls.has(key)) {
      this.operationRecalls.set(key, new RecallTurnState(query, operations));
      this.pendingNoteInjections.delete(key);
    }
    const state = this.operationRecalls.get(key)!;
    const operationQuery = [query, operationQueryTerms(operations)].filter(Boolean).join('\n');
    return this.recallAtOperation(operationQuery, operations, scope, peerId, state, messageId, signal, operations.length && state.usedChars === 0 ? 0.6 : 1);
  }

  private async recallAtOperation(query: string, operations: readonly string[], scope: ChatScope, peerId: string,
    state: RecallTurnState, messageId?: string, signal?: AbortSignal, budgetFraction = 1): Promise<string> {
    const key = this.sessionKey(scope, peerId);
    const notes = this.config.notes;
    if (!this.notesStore || !notes?.autoInject || (!query.trim() && !operations.length)) return '';
    if (this.config.dnd?.combatAgent?.enabled && this.dndService?.active(key)?.campaign.initiative) return '';
    return state.serialize(async () => {
      if (signal?.aborted || this.operationRecalls.get(key) !== state || Date.now() - state.createdAt > NOTE_INJECTION_TTL_MS) return '';
      const maxChars = scope === 'group' && (notes.groupInjectMaxChars ?? 0) > 0 ? notes.groupInjectMaxChars! : notes.injectMaxChars;
      const remaining = Math.floor(maxChars * budgetFraction) - state.usedChars;
      if (remaining <= 0) return '';
      const campaignRunning = this.dndService?.active(key) !== undefined;
      const context = this.buildNoteQueryContext(scope, peerId, { sharedOnly: campaignRunning });
      const { chatKey, ...rest } = context;
      let found: NoteHit[] | undefined;
      try {
        found = await boundedRecall(this.notesStore!.searchHybrid(query, notes.injectTopK * 4, chatKey,
          {
            ...rest,
            ...(campaignRunning ? { scenes: ['dnd'] as const } : {}),
            operations: [...operations],
            forInjection: true,
            allowQueryProjectMatch: false,
          }), 1200, signal);
      } catch {
        this.logger.debug('im-qqbot: operation recall unavailable; continuing without notes');
        return '';
      }
      if (!found || signal?.aborted || this.operationRecalls.get(key) !== state) return '';
      const hits = found.filter((hit) =>
        !this.noteMuted(hit.file, hit.heading)
        && !state.seen.has(noteRevisionKey(hit))
        && (!campaignRunning || isDndAutoRecallCandidate(hit)),
      );
      const plan = planNoteInjection(hits, { topK: notes.injectTopK, maxChars: remaining,
        perNoteMaxChars: notes.injectPerNoteChars ?? 0, minCoverage: notes.injectMinCoverage, query });
      if (!plan.items.length || !plan.text) return '';
      state.usedChars += plan.text.length;
      for (const item of plan.items) state.seen.add(noteRevisionKey(item.hit));
      const pending = this.pendingNoteInjections.get(key);
      const contextLines = scope === 'group' ? collectJudgeLines(this.config, peerId, messageId, { includeCurrent: false }) : undefined;
      this.pendingNoteInjections.set(key, { query: pending?.query ?? query, at: pending?.at ?? Date.now(), campaignRunning,
        hits: [...(pending?.hits ?? []), ...plan.items.map(item => item.hit)],
        snippets: [...(pending?.snippets ?? []), ...plan.items.map(item => item.snippet)],
        ...(pending?.contextLines ? { contextLines: pending.contextLines } : contextLines?.length ? { contextLines } : {}) });
      return plan.text;
    });
  }

  private registerOperationRecall(): void {
    interface Exec { name: string; callId?: string; agent?: unknown; signal: AbortSignal; arguments?: { timestamps?: unknown; skip_video?: boolean } }
    interface Result { isError?: boolean; value?: unknown; error?: unknown }
    interface Decision { kind: string; additionalContexts?: unknown[]; [key: string]: unknown }
    const handler = async (exec: Exec, result: Result, next: () => Promise<Decision>): Promise<Decision> => {
      const decision = await next();
      const record = exec.agent ? this.findByAgent(exec.agent as DshAgent) : undefined;
      if (!record || exec.signal.aborted || decision.kind === 'block') return decision;
      const effectiveResult = Object.prototype.hasOwnProperty.call(decision, 'value')
        ? { ...result, value: decision.value }
        : Object.prototype.hasOwnProperty.call(decision, 'content') ? { ...result, value: undefined } : result;
      const auxiliary = Array.isArray(exec.arguments?.timestamps) ? 'frames' : exec.arguments?.skip_video ? 'text' : undefined;
      const evidence = toolOperationEvidence(exec.name, effectiveResult, auxiliary);
      if (!evidence) return decision;
      const progress = this.mediaReview?.observe(record.agent, evidence);
      const state = this.operationRecalls.get(record.sessionKey);
      const eventKey = exec.callId ?? randomUUID();
      if (state?.events.has(eventKey)) return decision;
      let facts = '';
      let hint = '';
      if (state && state.events.size < 16) {
        state.events.add(eventKey);
        hint = await this.recallAtOperation([state.query, evidence.query].filter(Boolean).join('\n'), evidence.operations,
          record.scope, record.peerId, state, undefined, exec.signal);
        if (exec.signal.aborted || this.operationRecalls.get(record.sessionKey) !== state) return decision;
        const factsBudget = Math.max(0, 1200 - state.factChars);
        const report = `[媒体操作结果 · 执行事实]\n${evidence.facts.join('；')}\n`;
        if (report.length <= Math.min(220, factsBudget)) facts = report;
        state.factChars += facts.length;
      }
      // The next window is operational state, not a note. Keep it even when notes are off or exhausted.
      if (progress) facts += '[视频区间] ' + progress + '\n';
      if (!facts && !hint) return decision;
      const contextMessage = hint
        ? createNotesRecallMessage(facts + hint, summarizeNotesHint(hint))
        : createUserMessage({ content: [{ type: 'text', text: facts }], source: QQBOT_MESSAGE_SOURCE });
      return { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), contextMessage] };
    };
    onHostToolsPostExecute(this.ctx, handler);
  }

  /**
   * 在 agent/pre-step 进入模型步骤时按入站消息 ID 消费暂存召回，并以独立 `qqbot-notes-recall`
   * 上下文消息插在对应用户消息之前，不再污染 `user/message` 正文。
   */
  private registerPreStepNotesRecall(): void {
    interface StepMessage {
      id?: string;
      [key: string]: unknown;
    }
    interface PreStepPayload {
      agent?: unknown;
      signal: AbortSignal;
      messages?: StepMessage[];
    }
    interface PreStepDecision {
      kind: string;
      messages?: StepMessage[];
      [key: string]: unknown;
    }

    const handler = async (payload: PreStepPayload, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> => {
      const decision = await next();
      if (decision.kind === 'reject' || payload.signal.aborted || !Array.isArray(decision.messages) || decision.messages.length === 0) {
        return decision;
      }
      const record = payload.agent ? this.findByAgent(payload.agent as DshAgent) : undefined;
      if (!record) return decision;

      const map = this.stagedNoteRecalls;
      let changed = false;
      const nextMessages: StepMessage[] = [];
      for (const msg of decision.messages) {
        const msgId = typeof msg.id === 'string' ? msg.id : '';
        const spec = msgId ? map.get(msgId) : undefined;
        if (spec !== undefined) {
          map.delete(msgId);
          if (Date.now() - spec.stagedAt <= NOTE_INJECTION_TTL_MS) {
            const hint = await this.notesHint(
              spec.query,
              spec.scope,
              spec.peerId,
              spec.messageId,
              spec.steered,
              spec.operations,
              payload.signal,
            );
            if (payload.signal.aborted) return decision;
            if (hint) {
              nextMessages.push(createNotesRecallMessage(hint, summarizeNotesHint(hint)) as unknown as StepMessage);
              changed = true;
            }
          }
        }
        nextMessages.push(msg);
      }
      return changed ? { ...decision, messages: nextMessages } : decision;
    };

    onHostAgentPreStep(this.ctx, handler);
  }

  /** 账本概览保留历史；只让低分清单跟随当前索引和静音策略。 */
  public noteStats(view: NoteStatsView, limit: number): string | undefined {
    if (this.noteMetrics === undefined) return undefined;
    if (view === 'search' || view === 'types') {
      const owner = this.config.ownerOpenid?.trim() ?? '';
      const visible = owner
        ? this.notesStore?.visibleHeadings(this.buildNoteQueryContext('c2c', owner)) ?? [] : [];
      return this.noteMetrics.usageReport(owner, view, visible, limit);
    }
    const rows = this.noteMetrics.summary(Number.POSITIVE_INFINITY);
    const notes = this.config.notes;
    const canInject = notes?.autoInject === true && notes.injectTopK > 0
      && (notes.injectMaxChars > 0 || (notes.groupInjectMaxChars ?? 0) > 0);
    const lowRows = view === 'low' && canInject
      ? (this.notesStore?.filterAutoInjectableSections(rows) ?? []).filter((row) => !this.noteMuted(row.file, row.heading, false))
      : [];
    return renderNoteStats(rows, view, limit, notes?.judge?.enabled === true, lowRows);
  }

  /** 笔记文件改过后旧自动静音失效；只在真正召回时更新账本，查看榜单不修改历史。 */
  private noteMuted(file: string, heading: string, clearExpired = true): boolean {
    if (this.noteMetrics === undefined || this.notesStore === undefined) return false;
    // 主人手动静音的不看打分开关，也不因为文件改过就自动恢复：那是明确说过「别再注入」
    if (this.noteMetrics.mutedManually(file, heading)) return true;
    const judge = this.config.notes?.judge;
    // muteBelow 调回 0 就是打分静音的总开关：已静音的段立刻恢复注入，不用去改账本
    if (judge?.enabled !== true || judge.muteBelow <= 0) return false;
    const mutedAt = this.noteMetrics.mutedAt(file, heading);
    if (mutedAt === undefined) return false;
    try {
      if (statSync(join(this.notesStore.root, file)).mtimeMs > mutedAt) {
        if (clearExpired) this.noteMetrics.unmute(file, heading);
        return false;
      }
    } catch {
      /* 文件刚被删掉：检索下一次刷新就不会再出现它 */
    }
    return true;
  }

  /**
   * 一轮结束时结算这轮注入的笔记：正常结束才记账并排队打分，异常结束的丢掉。
   * 打分异步进行，不等结果。
   */
  settleNoteInjection(record: SessionRecord, ok: boolean, turn?: NoteTurnSummary): void {
    const tracked = this.operationRecalls.delete(record.sessionKey);
    const pending = this.pendingNoteInjections.get(record.sessionKey);
    const owner = this.config.ownerOpenid?.trim();
    if (tracked && ok && owner && record.scope === 'c2c' && record.peerId === owner
        && !pending?.campaignRunning && !this.dndService?.active(record.sessionKey)
        && (!pending || Date.now() - pending.at <= NOTE_INJECTION_TTL_MS)) {
      this.noteMetrics?.recordOwnerUsage(owner, { type: 'turn', hits: pending?.hits ?? [] });
    }
    if (pending === undefined) return;
    this.pendingNoteInjections.delete(record.sessionKey);
    // 登记后一直没等到自己那一轮（消息被丢弃、会话创建失败），别让后来不相干的一轮替它结算
    if (!ok || Date.now() - pending.at > NOTE_INJECTION_TTL_MS) return;
    const metrics = this.noteMetrics;
    if (metrics === undefined) return;
    metrics.recordInjection(pending.hits);

    const judge = this.config.notes?.judge;
    // 开团时用户消息多是行动宣告，和共享笔记天然对不上，评出来的低分不说明笔记没用
    if (this.noteJudge === undefined || judge?.enabled !== true || pending.campaignRunning) return;
    if (Math.random() >= judge.sampleRate) return;
    const route = this.getEffectiveModel(record.scope, record.peerId);
    // 和接话打分用同一个模型：那边通常已经配了便宜的小模型，没配就退回会话主模型
    const replyJudge = this.config.replyDesire?.judge;
    const provider = replyJudge?.provider || route?.provider || this.config.provider;
    const model = replyJudge?.model || route?.model || this.config.model;
    if (!provider || !model) return;
    const contextLimit = replyJudge?.contextMessages ?? 6;
    const contextLines = pending.contextLines
      ?? (record.scope === 'c2c' ? recentSessionLines(record.agent, contextLimit) : undefined);
    const policy = { minSamples: judge.minSamples, muteBelow: judge.muteBelow };
    void this.noteJudge.enqueue({
      provider,
      model,
      reasoningEffort: replyJudge?.reasoningEffort ?? '',
      query: pending.query,
      ...(contextLines !== undefined && contextLines.length > 0 ? { contextLines } : {}),
      ...(turn?.reply ? { reply: turn.reply } : {}),
      ...(turn?.toolsUsed !== undefined && turn.toolsUsed.length > 0 ? { toolsUsed: turn.toolsUsed } : {}),
      notes: pending.hits.map((hit, i) => ({ file: hit.file, heading: hit.heading, text: pending.snippets[i] ?? '' })),
    }).then((scores) => {
      if (scores === undefined) return;
      const muted = metrics.recordJudgement(pending.hits, scores, policy);
      this.logger.debug(`note-judge: ${pending.hits.map((hit, i) => `${hit.file}=${scores[i]}`).join(' ')}`);
      for (const key of muted) this.logger.info(`im-qqbot: 笔记相关性长期偏低，已停止自动注入: ${key}`);
    }).catch(() => undefined);
  }

  /** 原生读图：把本地图片提交为 attachment，返回可直接放进 user message 的 ImageBlock */
  async createImageBlock(
    path: string,
    options?: { ignoreNativeFlag?: boolean; maxBytes?: number },
  ): Promise<ImageBlock | undefined> {
    if (!options?.ignoreNativeFlag && !this.config.vision.native) return undefined;
    const attachments = this.ctx.get('attachments') as AttachmentStoreLike | undefined;
    if (attachments === undefined) {
      if (!options?.ignoreNativeFlag) {
        this.logger.warn('im-qqbot: vision.native 已开启，但 attachments 服务不可用，回退到图片路径');
      }
      return undefined;
    }
    const maxBytes = options?.maxBytes ?? this.config.vision.maxBytes;
    try {
      return await loadNativeImageBlock(attachments, path, maxBytes);
    } catch (err) {
      this.logger.warn(`im-qqbot: 原生图片附件创建失败，回退到图片路径: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** 当前 provider/model 是否声明 image 输入（旧会话切模型前不能硬塞 ImageBlock） */
  async supportsImageInput(provider: string, model: string): Promise<boolean> {
    const llm = this.ctx.get('llm') as {
      resolveModelInfo(provider: string, model: string): Promise<{ inputModalities?: readonly string[] }>;
    } | undefined;
    if (llm === undefined) return false;
    try {
      const info = await llm.resolveModelInfo(provider, model);
      return info.inputModalities?.includes('image') ?? false;
    } catch {
      return false;
    }
  }

  /** 当前 provider/model 是否原生支持 audio/video 输入，并返回路由允许的字节上限 */
  async nativeMediaLimits(
    provider: string,
    model: string,
    kind: 'audio' | 'video',
    signal?: AbortSignal,
  ): Promise<NativeMediaLimits | undefined> {
    if (!canStoreNativeFiles(getHostService<FileAttachmentStoreLike>(this.ctx, 'attachments'))) return undefined;
    const llm = getHostService<NativeMediaLlmLike>(this.ctx, 'llm');
    return resolveNativeMediaLimits(llm, provider, model, kind, signal, { requireAdapterLimits: kind === 'audio' });
  }

  /** 原生音视频文件或已解码的 QQ 语音。失败或超限时由入站层回退。 */
  async createNativeMediaBlock(
    source: string | { data: Uint8Array; name: string },
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<ContentBlock | undefined> {
    const attachments = getHostService<FileAttachmentStoreLike>(this.ctx, 'attachments');
    if (attachments === undefined) return undefined;
    try {
      const ref = typeof source === 'string'
        ? await saveLocalFileAttachment(attachments, source, { maxBytes, verifySignature: true, signal })
        : await saveVoiceAttachment(attachments, source, maxBytes, signal);
      if (signal?.aborted) return undefined;
      return ref === undefined ? undefined : toFileContentBlock(ref);
    } catch (err) {
      if (!signal?.aborted) this.logger.warn(`im-qqbot: 原生音视频附件创建失败: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** 记录一条因平台限制未送达的文本，等下一次用户消息时提示模型补发 */
  addUnsent(sessionKey: string, text: string): void {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    const list = this.unsent.get(sessionKey) ?? [];
    list.push(trimmed.slice(0, 8000));
    while (list.length > 3) list.shift();
    this.unsent.set(sessionKey, list);
  }

  /**
   * 记下模型写成正文文字、没有真正执行的工具（`[::dnd_move::]{…}` 这类）。
   * 文字已经从群消息里剥掉，但模型以为调过了，会接着说「已经写好/已经挪过去」；下一条用户消息时提醒它。
   */
  addSkippedCalls(sessionKey: string, names: readonly string[]): void {
    if (names.length === 0) return;
    const set = this.skippedCalls.get(sessionKey) ?? new Set<string>();
    for (const name of names) if (name) set.add(name);
    this.skippedCalls.set(sessionKey, set);
  }

  /** 取出并清空该会话没执行的伪工具调用名 */
  takeSkippedCalls(scope: ChatScope, peerId: string): string[] | undefined {
    const key = this.sessionKey(scope, peerId);
    const set = this.skippedCalls.get(key);
    if (set === undefined || set.size === 0) return undefined;
    this.skippedCalls.delete(key);
    return [...set];
  }

  /** 取出并清空该会话的未送达文本 */
  takeUnsent(scope: ChatScope, peerId: string): string | undefined {
    const key = this.sessionKey(scope, peerId);
    const list = this.unsent.get(key);
    if (list === undefined || list.length === 0) return undefined;
    this.unsent.delete(key);
    return list.join('\n\n---\n\n').slice(0, 8000);
  }

  /** 在 getOrCreate 成功后调用，返回未能原地改绑的任务提示。 */
  takeScheduleMigration(scope: ChatScope, peerId: string): Promise<string | undefined> {
    return this.schedules.take(this.sessionKey(scope, peerId), () => this.getScheduleService(), () => this.sessionIdFor(scope, peerId));
  }

  private getScheduleService(): ScheduleServiceLike | undefined {
    return getHostScheduleService(this.ctx);
  }

  /** 供 /bot-doctor 审计与安全修复复用宿主 schedule 服务 */
  public getScheduleServiceForAudit(): ScheduleServiceLike | undefined {
    return this.getScheduleService();
  }

  /** 探测某个 sessionId 在进程内或宿主持久化层中的健康状态（只读，不创建新会话、不抢占写锁） */
  public async probeSessionHealth(sessionId: string): Promise<'ok' | 'missing' | 'corrupt'> {
    if (!sessionId || sessionId.trim() === '') return 'missing';
    if (this.agents.get(sessionId) !== undefined) return 'ok';
    interface SessionPersistenceProbeLike {
      stat?(id: string): Promise<unknown>;
      open?(id: string, access: 'read' | 'write'): Promise<{ read?(offset?: number, length?: number): Promise<unknown>; close?(): Promise<void> }>;
      load?(id: string): Promise<unknown>;
    }
    const persistence = getHostService<SessionPersistenceProbeLike>(this.ctx, 'sessionPersistence');
    if (typeof persistence?.stat === 'function') {
      try {
        const snap = await persistence.stat(sessionId);
        if (snap === undefined || snap === null) return 'missing';
        if (typeof persistence.open === 'function') {
          const handle = await persistence.open(sessionId, 'read');
          try {
            await handle.read?.(0, 1);
          } finally {
            await handle.close?.().catch(() => {});
          }
        }
        return 'ok';
      } catch (err) {
        return isSessionNotFoundError(err) ? 'missing' : 'corrupt';
      }
    }
    if (typeof persistence?.load === 'function') {
      try {
        await persistence.load(sessionId);
        return 'ok';
      } catch (err) {
        return isSessionNotFoundError(err) ? 'missing' : 'corrupt';
      }
    }
    return 'missing';
  }

  /**
   * 汇总本 bot（当前 appId）全部已知 QQ peer 的活跃与历史人设会话绑定关系。
   * 覆盖内存活跃会话、persona-state.json、model-prefs.json 以及已配置白名单群/私聊派生默认会话。
   */
  public listPeerScheduleBindings(): PeerScheduleBinding[] {
    const appId = this.config.appId ?? '';
    const prefix = `qqbot:${appId}:`;
    const peerMap = new Map<string, { scope: ChatScope; peerId: string; personaSessions: Record<string, string> }>();
    const addPeer = (scope: ChatScope, peerId: string): { scope: ChatScope; peerId: string; personaSessions: Record<string, string> } | undefined => {
      const trimmed = peerId.trim();
      if (!trimmed) return undefined;
      const mapKey = `${scope}:${trimmed}`;
      let entry = peerMap.get(mapKey);
      if (entry === undefined) {
        entry = { scope, peerId: trimmed, personaSessions: {} };
        peerMap.set(mapKey, entry);
      }
      return entry;
    };
    const parseKey = (sessionKey: string): { scope: ChatScope; peerId: string } | undefined => {
      if (!sessionKey.startsWith(prefix)) return undefined;
      const rest = sessionKey.slice(prefix.length);
      if (rest.startsWith('group:')) {
        const peerId = rest.slice('group:'.length);
        return peerId ? { scope: 'group', peerId } : undefined;
      }
      if (rest.startsWith('c2c:')) {
        const peerId = rest.slice('c2c:'.length);
        return peerId ? { scope: 'c2c', peerId } : undefined;
      }
      return undefined;
    };

    // 1. 内存中活跃会话
    for (const record of this.sessions.values()) {
      addPeer(record.scope, record.peerId);
    }

    // 2. persona-state.json 中记录的所有 peer 及历史人设会话
    const personaList = this.personaStore?.listPeerSessions?.() ?? [];
    for (const snap of personaList) {
      const entry = addPeer(snap.scope, snap.peerId);
      if (entry !== undefined) {
        for (const [personaId, sid] of Object.entries(snap.sessions)) {
          if (personaId && sid) entry.personaSessions[personaId] = sid;
        }
      }
    }

    // 3. model-prefs.json 中属于本 bot 的 sessionKey（单一读路径：readStoredPrefsSnapshot）
    if (this.prefsPath !== undefined || this.modelResolver instanceof ModelResolver) {
      const snapshot = readStoredPrefsSnapshot(this.prefsPath);
      for (const sessionKey of snapshot.knownKeys) {
        const parsed = parseKey(sessionKey);
        if (parsed !== undefined) addPeer(parsed.scope, parsed.peerId);
      }
    }

    // 4. 群历史记忆目录中已落盘的群（覆盖开放模式下升级前从未写过 prefs/persona-state 的派生默认群会话）
    if (appId !== '') {
      const memDir = this.memoryDir ?? qqbotMemoryDir();
      const filePrefix = `${sanitizeStorageKey(appId)}-`;
      try {
        for (const name of readdirSync(memDir)) {
          if (!name.startsWith(filePrefix)) continue;
          const rest = name.slice(filePrefix.length);
          let groupId: string | undefined;
          if (rest.endsWith('.cursor.json')) groupId = rest.slice(0, -'.cursor.json'.length);
          else if (rest.endsWith('.aliases.json')) groupId = rest.slice(0, -'.aliases.json'.length);
          else if (rest.endsWith('.jsonl')) groupId = rest.slice(0, -'.jsonl'.length);
          if (groupId) addPeer('group', groupId);
        }
      } catch {
        // 群记忆目录不存在或不可读时跳过
      }
    }

    // 5. 配置/白名单中已知的群与用户（支持尚未写入 prefs/persona-state 的派生默认会话）
    for (const g of this.config.access?.groupAllow ?? []) addPeer('group', g);
    for (const g of this.config.toolAccess?.fullAccessGroups ?? []) addPeer('group', g);
    for (const g of this.toolAccess?.store?.groups ?? []) addPeer('group', g);
    if (this.config.ownerOpenid) addPeer('c2c', this.config.ownerOpenid);
    for (const u of this.config.adminOpenids ?? []) addPeer('c2c', u);
    for (const u of this.config.access?.c2cAllow ?? []) addPeer('c2c', u);

    const out: PeerScheduleBinding[] = [];
    for (const entry of peerMap.values()) {
      const key = this.sessionKey(entry.scope, entry.peerId);
      const activeSessionId = this.sessionIdFor(entry.scope, entry.peerId);
      const activePersonaId = this.personaStore?.currentId?.(entry.peerId, entry.scope) ?? DEFAULT_PERSONA_ID;
      const seenOtherIds = new Set<string>([activeSessionId]);
      const otherPersonaSessions: Array<{ personaId: string; sessionId: string }> = [];
      for (const [personaId, sid] of Object.entries(entry.personaSessions)) {
        if (!sid || seenOtherIds.has(sid)) continue;
        seenOtherIds.add(sid);
        otherPersonaSessions.push({ personaId, sessionId: sid });
      }
      const derivedId = this.deriveSessionId(key);
      if (!seenOtherIds.has(derivedId)) {
        seenOtherIds.add(derivedId);
        otherPersonaSessions.push({ personaId: DEFAULT_PERSONA_ID, sessionId: derivedId });
      }
      out.push({
        scope: entry.scope,
        peerId: entry.peerId,
        activeSessionId,
        activePersonaId,
        otherPersonaSessions,
      });
    }
    return out.sort((a, b) => a.scope.localeCompare(b.scope) || a.peerId.localeCompare(b.peerId));
  }

  /**
   * 响应宿主 `schedule/resolve-agent` 瀑布钩子：
   * 仅接管属于本 bot 某个 QQ peer「当前活跃绑定 sessionId」的会话，将其恢复并注册进 `sessions`
   * （`replyTarget = { scope, targetId: peerId }`），确保定时触发的回复能路由回 QQ；
   * 非本 bot 活跃绑定（如 Web 会话、旧人设会话或未绑定孤儿会话）一律 `return next()` 放行，绝不劫持。
   */
  public async resolveScheduleAgent(
    sessionId: string,
    next: () => Promise<DshAgent>,
  ): Promise<DshAgent> {
    if (this.disposing || !sessionId) return next();

    // 1. 已在本 bot 活跃会话表中直接复用（保留已有 replyTarget / msgId）
    for (const record of this.sessions.values()) {
      if (record.sessionId === sessionId) {
        record.lastActivity = Date.now();
        return record.agent;
      }
    }

    // 2. 反查本 bot 当前活跃 QQ peer 绑定（仅匹配 activeSessionId，不匹配 retired / 旧人设）
    const binding = this.listPeerScheduleBindings().find((item) => item.activeSessionId === sessionId);
    if (binding === undefined) return next();

    await this.waitForPersonaSwitch(binding.scope, binding.peerId);
    await this.waitForDndTransition(binding.scope, binding.peerId);
    if (this.disposing) return next();

    const key = this.sessionKey(binding.scope, binding.peerId);
    // 若入站 getOrCreate 正在打开同一 peer 会话，先等它落地，避免两路同时对同一 sessionId 调 agents.resume
    await this.openingSessions.get(key)?.catch(() => undefined);
    if (this.disposing) return next();

    // 等待期间若已发生 /new 或人设切换导致该 sessionId 不再是当前活跃会话，放行而不劫持
    if (this.sessionIdFor(binding.scope, binding.peerId) !== sessionId) return next();

    const existing = this.sessions.get(key);
    if (existing !== undefined) {
      if (existing.sessionId === sessionId) {
        existing.lastActivity = Date.now();
        return existing.agent;
      }
      return next();
    }

    const inflight = this.scheduleResolving;
    const running = inflight.get(key);
    if (running !== undefined) {
      const agent = await running;
      if (agent.session.id === sessionId) return agent;
      return next();
    }

    const work = this.resumePeerForSchedule(binding.scope, binding.peerId, sessionId);
    inflight.set(key, work);
    try {
      return await work;
    } finally {
      if (inflight.get(key) === work) inflight.delete(key);
    }
  }

  /** 为宿主定时唤醒恢复指定活跃 QQ 会话并注册到 `sessions`（不创建新 UUID，不覆盖并发已就绪的 replyTarget 或 /new 切走的会话） */
  private async resumePeerForSchedule(
    scope: ChatScope,
    peerId: string,
    expectedSessionId: string,
  ): Promise<DshAgent> {
    const key = this.sessionKey(scope, peerId);
    await this.waitForReleasingHandle(key);
    const existing = this.sessions.get(key);
    if (existing !== undefined && existing.sessionId === expectedSessionId) {
      existing.lastActivity = Date.now();
      return existing.agent;
    }

    const sessionId = SessionId(expectedSessionId);
    let agent: DshAgent;
    let handle: DshAgentHandle | undefined;
    let agentPreset: string | undefined;

    const live = this.agents.get(sessionId);
    if (live !== undefined) {
      agent = live;
      agentPreset = live.session?.header?.agentPreset;
      this.logger.info(`schedule/resolve-agent reusing live agent: key=${key} sessionId=${expectedSessionId}`);
    } else {
      const composed = await this.sessionPreset(key, sessionId);
      agentPreset = composed.agentPreset;
      const resumeRoute = this.modelResolver.getResumeRoute(key);
      const resumed = await this.resumeWithOwnershipRetry(sessionId, resumeRoute, composed.setup);
      agent = resumed.agent;
      handle = resumed;
      this.logger.info(`schedule/resolve-agent resumed QQ session: key=${key} sessionId=${expectedSessionId} preset=${agentPreset ?? 'none'}`);
    }

    // await 期间若已发生 /new / 人设切换（currentSessionId 漂移）、disposing，或已有会话写入 this.sessions：
    // 绝不把过期会话写进 this.sessions，避免悄悄回滚 /new 或覆盖入站记录导致 agent 泄漏。
    const raced = this.sessions.get(key);
    if (raced !== undefined) {
      if (raced.sessionId === expectedSessionId) {
        raced.lastActivity = Date.now();
        if (handle !== undefined && handle.agent !== raced.agent) {
          await this.releaseHandle(key, handle);
        }
        return raced.agent;
      }
      this.logger.warn(`schedule/resolve-agent skipped registering stale session (raced with ${raced.sessionId}): key=${key} expected=${expectedSessionId}`);
      return agent;
    }
    if (this.disposing || this.currentSessionId(key) !== expectedSessionId) {
      this.logger.warn(`schedule/resolve-agent skipped registering stale session (active now ${this.currentSessionId(key)}): key=${key} expected=${expectedSessionId}`);
      return agent;
    }

    const record = this.attachSession({
      sessionKey: key, scope, peerId, senderId: '', replyTarget: { scope, targetId: peerId },
      agent, agentPreset, handle,
    }, 'schedule');
    await this.applyPersonaHandoff(record);
    return record.agent;
  }

  /** 将 model-prefs 中的新 sessionId 同步写回 persona-state.json 当前人设槽位，消除双文件漂移 */
  private syncPersonaSessionBinding(scope: ChatScope, peerId: string, sessionId: string): void {
    const store = this.personaStore;
    if (store === undefined || typeof store.rememberSession !== 'function') return;
    const personaId = store.currentId(peerId, scope);
    if (store.sessionFor?.(peerId, personaId, scope) === sessionId) return;
    try {
      store.rememberSession(peerId, personaId, sessionId, scope);
    } catch (err) {
      this.logger.warn(`sync persona session failed: key=${this.sessionKey(scope, peerId)} persona=${personaId} err=${err instanceof Error ? err.message : String(err)}`);
    }
  }

  getStatus(scope: ChatScope, peerId: string): SessionStatus {
    const record = this.getSessionRecord(scope, peerId);
    const key = this.sessionKey(scope, peerId);
    const liveAgent = record ? undefined : this.findLiveMainAgent(key);
    const activeAgent = record?.agent ?? liveAgent;
    const route = record !== undefined && this.combatAgents?.isChild(record.agent)
      ? record.agent.session.requestHeader?.()?.config ?? this.config.dnd?.combatAgent
      : this.resolveRoute(key, activeAgent);
    const effort = normalizeOptionalEffort(route?.reasoningEffort);
    const persistedPreset = record?.agentPreset ?? activeAgent?.session?.header?.agentPreset;
    const presetUnknown = record === undefined && liveAgent !== undefined && liveAgent.session?.header === undefined;

    return {
      active: activeAgent !== undefined,
      sessionId: record?.sessionId ?? liveAgent?.session?.id,
      provider: route?.provider,
      model: route?.model,
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      preset: persistedPreset,
      ...(presetUnknown ? { presetUnknown: true } : {}),
      lastActivity: record?.lastActivity,
      messageCount: countMessages(readSessionEvents(activeAgent?.session)),
    };
  }

  getTokenUsage(scope: ChatScope, peerId: string): TokenUsageStats {
    return tokenUsage(sessionEventsOf(this.getSessionRecord(scope, peerId)));
  }

  exportMarkdown(scope: ChatScope, peerId: string): string {
    const record = this.getSessionRecord(scope, peerId);
    return record ? sessionMarkdown(record.sessionId, sessionEventsOf(record)) : '';
  }

  // ── Session 生命周期管理 ──

  sessionKey(scope: ChatScope, peerId: string): string {
    return `qqbot:${this.config.appId}:${scope}:${peerId}`;
  }

  private deriveSessionId(sessionKey: string): string {
    const hash = createHash('sha256').update(sessionKey).digest('hex');
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
  }

  private currentSessionId(sessionKey: string): string {
    return this.modelResolver.getSessionId(sessionKey) ?? this.deriveSessionId(sessionKey);
  }

  /** 该 peer 当前主会话（或下一次 getOrCreate 将使用）的 sessionId；不随临时战斗子代理漂移，保证群历史游标连续 */
  sessionIdFor(scope: ChatScope, peerId: string): string {
    const key = this.sessionKey(scope, peerId);
    return this.sessions.get(key)?.sessionId ?? this.currentSessionId(key);
  }

  private async composePreset(presetId?: string): Promise<PresetComposition> {
    const presets = this.getPresetsService();
    if (!presets) return {};

    try {
      const resolved = await presets.resolve(presetId);
      const resolvedId = resolved.id;
      return {
        agentPreset: resolvedId,
        setup: async (agentCtx: Context) => {
          await presets.mount(agentCtx, resolvedId);
        },
      };
    } catch (err) {
      this.logger.warn(
        `im-qqbot: preset ${presetId ?? '(default)'} unavailable: ${err instanceof Error ? err.message : String(err)} — using host composition`,
      );
      return {};
    }
  }

  /** 记一个发过消息的人（合并消息里除触发者以外的发送者） */
  noteSender(record: SessionRecord, senderId: string): void {
    if (senderId) noteSender(record, senderId);
  }

  /** 获取或恢复或创建会话（get → resume → create） */
  async getOrCreate(
    scope: ChatScope,
    peerId: string,
    senderId: string,
    replyTarget: ReplyTarget,
  ): Promise<SessionRecord> {
    await this.waitForPersonaSwitch(scope, peerId);
    await this.waitForDndTransition(scope, peerId);
    const key = this.sessionKey(scope, peerId);
    await this.scheduleResolving.get(key)?.catch(() => undefined);
    const record = await this.openSession(scope, peerId, senderId, replyTarget);
    await this.applyPersonaHandoff(record);
    return record;
  }

  private async applyPersonaHandoff(record: SessionRecord): Promise<void> {
    const route = this.personaRoutes.get(record.sessionKey);
    if (route) {
      const current = this.routeOf(record);
      if (!sameModelRoute(current, route)) this.modelSelection.apply(this.ctx, record.agent, route);
      this.personaRoutes.delete(record.sessionKey);
    }
    const persona = this.personaStore?.currentId(record.peerId, record.scope) ?? 'default';
    if (this.dndService?.active(record.sessionKey)) {
      this.restarts.retire(record.sessionKey, persona, record.sessionId, this.personaStore?.handoffs);
      return;
    }
    await this.receivePersonaHandoff(record);
    if (this.sessions.get(record.sessionKey) === record) this.restarts.receive(record, persona, this.personaStore?.handoffs);
  }

  async waitForPersonaSwitch(scope: ChatScope, peerId: string): Promise<void> {
    const key = this.sessionKey(scope, peerId);
    await this.personaTransitions.get(key);
    this.recoverPersonaTransition(scope, peerId);
  }

  async waitForDndTransition(scope: ChatScope, peerId: string): Promise<void> {
    const key = this.sessionKey(scope, peerId);
    while (true) {
      const pending = this.dndTransitions.get(key);
      if (pending === undefined) break;
      await pending.catch(() => undefined);
    }
  }

  private ensureDndDiskRecoveredOnce(key: string): void {
    const seen = this.recoveredDndKeys;
    if (seen.has(key)) return;
    seen.add(key);
    this.recoverDndDiskState(key);
  }

  private recoverDndDiskState(key: string, options?: { allowDuringTransition?: boolean }): void {
    const service = this.dndService;
    if (service === undefined) return;
    try {
      service.recoverTransactions?.(key);
    } catch (err) {
      this.logger.warn(`im-qqbot: 恢复跑团事务日志失败 key=${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const allow = options?.allowDuringTransition === true;
    if (!this.dndEndPreparing.has(key) && (allow || !this.dndTransitions.has(key))) {
      try {
        const recovered = service.recoverOrphanEndPrep?.(key);
        if (recovered) {
          this.logger.warn(`im-qqbot: 检测到重启残留孤儿 endPrep，已自动清理 key=${key}`);
        }
      } catch (err) {
        this.logger.warn(`im-qqbot: 清理孤儿 endPrep 失败 key=${key}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private registerDndEndPreparing(
    sessionKey: string,
    id: string,
    releaseLock: () => void,
    stage: 'preparing' | 'awaiting_handoff',
  ): DndEndPreparingEntry {
    const prev = this.dndEndPreparing.get(sessionKey);
    if (prev !== undefined) {
      this.dndEndPreparing.delete(sessionKey);
      prev.releaseLock();
      prev.resolveDone();
    }
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const entry: DndEndPreparingEntry = { id, releaseLock, done, resolveDone, stage };
    this.dndEndPreparing.set(sessionKey, entry);
    return entry;
  }

  private finishDndEndPreparing(sessionKey: string, id?: string): void {
    const cur = this.dndEndPreparing.get(sessionKey);
    if (cur !== undefined && (id === undefined || cur.id === id)) {
      this.dndEndPreparing.delete(sessionKey);
      cur.releaseLock();
      cur.resolveDone();
    }
    this.dndService?.completeEndPreparation(sessionKey, id);
  }

  clearDndEndPreparing(sessionKey: string): void {
    const cur = this.dndEndPreparing.get(sessionKey);
    if (cur === undefined) return;
    this.dndEndPreparing.delete(sessionKey);
    cur.releaseLock();
    cur.resolveDone();
  }

  private handleCombatPausedHandoff(sessionKey: string, main: SessionRecord, handedOff: boolean): void {
    const cur = this.dndEndPreparing.get(sessionKey);
    if (cur === undefined || cur.stage !== 'awaiting_handoff') return;
    if (!handedOff) {
      this.finishDndEndPreparing(sessionKey, cur.id);
      return;
    }
    cur.stage = 'preparing';
    if (typeof main.agent?.whenIdle === 'function') {
      void main.agent.whenIdle()
        .catch(() => {})
        .finally(() => this.finishDndEndPreparing(sessionKey, cur.id));
    } else {
      this.finishDndEndPreparing(sessionKey, cur.id);
    }
  }

  private currentDndBlocker(
    key: string,
  ): { reason: Exclude<DndWaitBlockerReason, 'disposing'>; pending: Promise<unknown> } | undefined {
    const persona = this.personaTransitions.get(key);
    if (persona !== undefined) return { reason: 'persona', pending: persona };
    const transition = this.dndTransitions.get(key);
    if (transition !== undefined) return { reason: 'transition', pending: transition };
    const prep = this.dndEndPreparing.get(key);
    if (prep !== undefined) return { reason: 'end_prep', pending: prep.done };
    const mainAgent = this.findLiveMainAgent(key);
    if (mainAgent !== undefined && mainAgent.status !== 'idle' && typeof mainAgent.whenIdle === 'function') {
      return { reason: 'agent_busy', pending: mainAgent.whenIdle() };
    }
    return undefined;
  }

  /**
   * 统一 DND 生命周期互斥获取器（无微任务间隙、无锁序死锁）：
   * 仅在 personaTransitions / dndTransitions / dndEndPreparing / 主 Agent 全部空闲时同步抢占 dndTransitions。
   */
  private async runWithDndTransition<T>(
    key: string,
    waitMs: number,
    lockReason: string,
    work: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false; reason: DndWaitBlockerReason }> {
    const deadline = Date.now() + Math.max(0, waitMs);
    while (true) {
      if (this.disposing) return { acquired: false, reason: 'disposing' };
      const blocker = this.currentDndBlocker(key);
      if (blocker === undefined) {
        const releaseLock = this.contextLocks.acquire(key, lockReason, 60_000);
        const transition = Promise.resolve().then(async () => {
          try {
            return await work();
          } finally {
            releaseLock();
            if (this.dndTransitions.get(key) === transition) {
              this.dndTransitions.delete(key);
            }
          }
        });
        this.dndTransitions.set(key, transition);
        return { acquired: true, value: await transition };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { acquired: false, reason: blocker.reason };
      }
      const before = Date.now();
      const timedOut = await waitPromiseWithTimeout(blocker.pending, remaining);
      if (timedOut) {
        if (this.disposing) return { acquired: false, reason: 'disposing' };
        const still = this.currentDndBlocker(key);
        if (still === undefined) continue;
        return { acquired: false, reason: still.reason };
      }
      // 同毫秒内 whenIdle 立即 resolve 但 status 尚未翻转时做最小退避，避免忙等又不误判真实快速轮次为 busy
      if (blocker.reason === 'agent_busy' && Date.now() - before === 0) {
        const backoff = Math.min(10, Math.max(0, deadline - Date.now()));
        if (backoff > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, backoff));
        }
      }
    }
  }

  private async cancelMainAgentIfRunning(
    key: string,
    waitMs: number,
    reason: string,
  ): Promise<void> {
    const liveMain = this.findLiveMainAgent(key);
    if (liveMain === undefined) return;
    const isIdle = (): boolean => liveMain.status === 'idle';
    if (isIdle()) return;
    try {
      liveMain.cancel({ kind: 'user', reason });
    } catch {
      // best effort
    }
    if (waitMs > 0 && typeof liveMain.whenIdle === 'function' && !isIdle()) {
      const timedOut = await waitPromiseWithTimeout(liveMain.whenIdle(), waitMs);
      if (timedOut && !isIdle()) {
        this.logger.warn(`im-qqbot: 停团等待主 DM 回合收敛超时（${waitMs}ms），继续执行 key=${key}`);
      }
    }
  }

  /** `/dnd start` 与 `/dnd new` 的统一并发编排入口 */
  async startDndSession(params: {
    scope: ChatScope;
    peerId: string;
    adventureId?: string;
    fresh: boolean;
    keepParty?: boolean;
    ruleset?: DndRuleset;
    waitMs?: number;
    cancelWaitMs?: number;
  }): Promise<StartDndSessionOutcome> {
    if (this.dndService === undefined) {
      return { status: 'error', message: '跑团功能未启用（配置 dnd.enabled）' };
    }
    const { scope, peerId, fresh } = params;
    const key = this.sessionKey(scope, peerId);
    const waitMs = params.waitMs ?? DEFAULT_DND_TRANSITION_WAIT_MS;
    const cancelWaitMs = Math.max(0, params.cancelWaitMs ?? DEFAULT_DND_CANCEL_WAIT_MS);
    const acquired = await this.runWithDndTransition<StartDndSessionOutcome>(
      key,
      waitMs,
      'dnd-transition',
      async () => {
        if (this.disposing) return { status: 'busy', message: formatDndBusyMessage('disposing', fresh ? '重开新团' : '开团') };
        this.recoverDndDiskState(key, { allowDuringTransition: true });
        const service = this.dndService!;
        try {
          const existing = service.store.load(key);
          const targetId = params.adventureId ?? existing?.adventureId ?? service.library.list()[0]?.id;
          const targetAdventure = targetId === undefined ? undefined : service.library.get(targetId);
          if (targetAdventure === undefined) {
            const ids = service.library.list().map((a) => a.id).join('、');
            return { status: 'error', message: `没有这个模组: ${targetId ?? '(空)'}。可用：${ids}` };
          }
          const isReplacingCampaign = fresh || (existing !== undefined && existing.adventureId !== targetAdventure.id);
          if (isReplacingCampaign && this.combatAgents !== undefined) {
            await this.combatAgents.clearSessionState(key, {
              reason: fresh ? 'dnd_new' : 'dnd_switch_module',
              childIdleWaitMs: cancelWaitMs,
            });
          }
          const started = service.start(key, targetAdventure.id, fresh, {
            ...(params.keepParty !== undefined ? { keepParty: params.keepParty } : {}),
            ...(params.ruleset !== undefined ? { ruleset: params.ruleset } : {}),
          });
          const alreadyActive = started.alreadyActive === true;
          if (!alreadyActive) {
            this.retireChatRestart(scope, peerId);
            this.dndButtons?.resetSession(key);
          }
          return {
            status: 'started',
            campaign: started.campaign,
            adventure: started.adventure,
            resumed: started.resumed,
            alreadyActive,
            carried: started.carried,
          };
        } catch (err) {
          return { status: 'error', message: err instanceof Error ? err.message : String(err) };
        }
      },
    );
    if (!acquired.acquired) {
      return { status: 'busy', message: formatDndBusyMessage(acquired.reason, fresh ? '重开新团' : '开团') };
    }
    return acquired.value;
  }

  /** `/dnd switch <target>` 的统一并发编排入口 */
  async switchDndSession(params: {
    scope: ChatScope;
    peerId: string;
    target: string;
    waitMs?: number;
    cancelWaitMs?: number;
  }): Promise<SwitchDndSessionOutcome> {
    if (this.dndService === undefined) {
      return { status: 'error', message: '跑团功能未启用（配置 dnd.enabled）' };
    }
    const { scope, peerId, target } = params;
    const key = this.sessionKey(scope, peerId);
    const waitMs = params.waitMs ?? DEFAULT_DND_TRANSITION_WAIT_MS;
    const cancelWaitMs = Math.max(0, params.cancelWaitMs ?? DEFAULT_DND_CANCEL_WAIT_MS);
    const acquired = await this.runWithDndTransition<SwitchDndSessionOutcome>(
      key,
      waitMs,
      'dnd-transition',
      async () => {
        if (this.disposing) return { status: 'busy', message: formatDndBusyMessage('disposing', '切换团档') };
        this.recoverDndDiskState(key, { allowDuringTransition: true });
        const service = this.dndService!;
        const current = service.store.load(key);
        if (current?.active === true) {
          return { status: 'error', message: '当前团还在进行中，请先发送 /dnd end 暂停当前团档后再切换。' };
        }
        try {
          const result = service.switchArchive(key, target);
          this.retireChatRestart(scope, peerId);
          await this.combatAgents?.clearSessionState(key, {
            reason: 'dnd_switch',
            childIdleWaitMs: cancelWaitMs,
          });
          this.dndButtons?.resetSession(key);
          return {
            status: 'switched',
            switchedTo: result.switchedTo,
            adventure: result.adventure,
            ...(result.archivedPrevious !== undefined ? { archivedPrevious: result.archivedPrevious } : {}),
          };
        } catch (err) {
          return { status: 'error', message: err instanceof Error ? err.message : String(err) };
        }
      },
    );
    if (!acquired.acquired) {
      return { status: 'busy', message: formatDndBusyMessage(acquired.reason, '切换团档') };
    }
    return acquired.value;
  }

  /** `dnd_end` 工具的统一收口入口：与 `/dnd end` 共享 endPrep、dndEndPreparing、contextLocks 与按钮清理语义 */
  commitToolDndEnd(
    record: SessionRecord,
    options?: { summary?: string; isChild?: boolean },
  ): CommitToolDndEndResult {
    const service = this.dndService;
    if (service === undefined) throw new Error('跑团功能未启用（配置 dnd.enabled）');
    const key = record.sessionKey;
    const summary = options?.summary;
    const isChild = options?.isChild ?? (this.combatAgents?.isChild(record.agent) === true);
    this.recoverDndDiskState(key);
    const wasActive = service.active(key) !== undefined;
    if (wasActive && this.dndTransitions.has(key)) {
      throw new Error('当前正在处理跑团状态切换，请勿重复停团。');
    }
    if (!wasActive) {
      const stopped = service.stop(key, summary);
      return { stopped, wasActive: false, isChild };
    }
    const endPrepId = randomUUID();
    const stopped = service.stop(key, summary, { endPrepId });
    if (stopped === undefined) {
      return { stopped: undefined, wasActive: false, isChild };
    }
    this.dndButtons?.resetSession(key);
    const releaseLock = this.contextLocks.acquire(key, 'dnd-end-prep', 3 * 60_000);
    const entry = this.registerDndEndPreparing(key, endPrepId, releaseLock, isChild ? 'awaiting_handoff' : 'preparing');
    if (isChild && this.combatAgents !== undefined) {
      if (this.combatAgents.onPausedHandoff === undefined) {
        this.combatAgents.onPausedHandoff = (k, main, handedOff) => this.handleCombatPausedHandoff(k, main, handedOff);
      }
    } else if (typeof record.agent?.whenIdle === 'function') {
      void record.agent.whenIdle()
        .catch(() => {})
        .finally(() => this.finishDndEndPreparing(key, entry.id));
    } else {
      this.finishDndEndPreparing(key, entry.id);
    }
    return { stopped, wasActive: true, isChild };
  }

  async endDndSession(params: {
    scope: ChatScope;
    peerId: string;
    senderId: string;
    target: ReplyTarget;
    summary?: string;
    cancelWaitMs?: number;
  }): Promise<EndDndSessionOutcome> {
    const { scope, peerId } = params;
    const key = this.sessionKey(scope, peerId);
    if (this.disposing) return { status: 'busy', message: formatDndBusyMessage('disposing', '停团') };
    if (this.dndTransitions.has(key)) {
      return { status: 'busy', message: formatDndBusyMessage('transition', '停团') };
    }
    if (this.dndEndPreparing.has(key)) {
      return { status: 'busy', message: '⏳ 当前已在停团备团收尾中，请等待 DM 完成停团确认。' };
    }
    // 严格遵守锁序（先在 dndTransitions 外等待 personaTransitions），彻底消除双向互等死锁
    if (this.personaTransitions.has(key)) {
      await this.waitForPersonaSwitch(scope, peerId);
      if (this.disposing) return { status: 'busy', message: formatDndBusyMessage('disposing', '停团') };
      if (this.dndTransitions.has(key) || this.personaTransitions.has(key)) {
        return { status: 'busy', message: formatDndBusyMessage('transition', '停团') };
      }
      if (this.dndEndPreparing.has(key)) {
        return { status: 'busy', message: '⏳ 当前已在停团备团收尾中，请等待 DM 完成停团确认。' };
      }
    }
    if (this.dndService === undefined) return { status: 'error', message: '跑团功能未启用（配置 dnd.enabled）' };
    this.recoverDndDiskState(key);
    const precheck = this.dndService.validateStop(key, params.summary);
    if (!precheck.ok) {
      return precheck.reason === 'inactive'
        ? { status: 'inactive' }
        : { status: 'error', message: precheck.message ?? '结团摘要无效' };
    }

    const cancelWaitMs = Math.max(0, params.cancelWaitMs ?? DEFAULT_DND_CANCEL_WAIT_MS);
    const transition = Promise.resolve().then(async (): Promise<EndDndSessionOutcome> => {
      if (this.disposing) return { status: 'busy', message: formatDndBusyMessage('disposing', '停团') };
      const releaseLock = this.contextLocks.acquire(key, 'dnd-end-prep', 3 * 60_000);
      let handedOff = false;
      const endPrepId = randomUUID();
      try {
        let stopped = false;
        const stopNow = async (): Promise<void> => {
          await this.cancelMainAgentIfRunning(key, cancelWaitMs, 'dnd_end');
          stopped = this.dndService!.stop(key, params.summary, { endPrepId, skipStateChange: true }) !== undefined;
        };
        const combatPaused = this.combatAgents !== undefined
          ? await this.combatAgents.pauseForSessionEnd(key, stopNow, { childIdleWaitMs: cancelWaitMs })
          : (await stopNow(), undefined);
        if (!stopped) return { status: 'inactive' };
        this.dndButtons?.resetSession(key);
        if (this.dndService!.onStateChange !== undefined) {
          this.dndService!.onStateChange(key);
        } else {
          this.syncDndTools(key);
        }
        try {
          const main = combatPaused?.main ?? this.sessions.get(key) ?? await this.openSession(scope, peerId, params.senderId, params.target);
          main.replyTarget = params.target;
          main.lastActivity = Date.now();
          if (params.senderId) noteSender(main, params.senderId);
          this.dndToolScope?.sync(main);
          const prompt = this.dndService!.buildEndPreparationPrompt(key, {
            ...(params.summary !== undefined ? { userSummary: params.summary } : {}),
            ...(combatPaused?.handoff !== undefined ? { combatHandoff: combatPaused.handoff } : {}),
          });
          const entry = this.registerDndEndPreparing(key, endPrepId, releaseLock, 'preparing');
          main.agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }));
          handedOff = true;
          void main.agent.whenIdle()
            .catch(() => {})
            .finally(() => this.finishDndEndPreparing(key, entry.id));
          return { status: 'handed_off' };
        } catch (err) {
          const cur = this.dndEndPreparing.get(key);
          if (cur?.id === endPrepId) {
            this.dndEndPreparing.delete(key);
            cur.resolveDone();
          }
          this.dndService?.completeEndPreparation(key, endPrepId);
          this.logger.warn(`im-qqbot: 停团自动唤醒 DM 备团失败 key=${key}: ${err instanceof Error ? err.message : String(err)}`);
          return { status: 'paused_fallback', message: '⏸ 进度、角色卡与停团交接已保存（自动唤醒 DM 备团失败，可稍后 @ 我备团）。' };
        }
      } finally {
        if (!handedOff) releaseLock();
        if (this.dndTransitions.get(key) === transition) {
          this.dndTransitions.delete(key);
        }
      }
    });
    this.dndTransitions.set(key, transition);
    return await transition;
  }

  getPersonaSwitchState(scope: ChatScope, peerId: string): PersonaSwitchState {
    const key = this.sessionKey(scope, peerId);
    if (this.personaTransitions.has(key)) return 'transitioning';
    if (this.personaStore?.getTransition?.(peerId, scope) !== undefined) return 'recovering';
    return 'idle';
  }

  /** 启动/重连检测到上次人设切换中途崩溃的事务标记时，按阶段清理悬挂或补齐会话指向。 */
  recoverPersonaTransition(scope: ChatScope, peerId: string): void {
    const tr = this.personaStore?.getTransition?.(peerId, scope);
    if (tr === undefined) return;
    const key = this.sessionKey(scope, peerId);
    const releaseLock = this.contextLocks.acquire(key, 'persona-recovery', 60_000);
    try {
      this.logger.warn(`persona transition recovery: key=${key} phase=${tr.phase} ${tr.fromPersona}->${tr.toPersona}`);
      if (tr.phase === 'handoff') {
        this.personaStore?.handoffs?.recoverInterrupted?.(key, '人设切换中途中断，保留原人设');
        this.personaStore?.finishTransition?.(peerId, scope);
      } else if (tr.phase === 'committing') {
        if (tr.sourceSessionId !== tr.targetSessionId) {
          this.schedules.capture(key, tr.sourceSessionId);
          this.retiredSessionIds.set(tr.sourceSessionId, key);
        }
        this.modelResolver.setSessionId(key, tr.targetSessionId);
        this.personaStore?.finishTransition?.(peerId, scope);
      }
    } finally {
      releaseLock();
    }
  }

  private async openSession(
    scope: ChatScope,
    peerId: string,
    senderId: string,
    replyTarget: ReplyTarget,
  ): Promise<SessionRecord> {
    const key = this.sessionKey(scope, peerId);
    // 上一代会话还在释放写句柄时先等它结束：`dispose()` 先注销 agent、后释放
    // 句柄，这中间的窗口里 resume 会撞 "already owned by an active write handle"。
    await this.waitForReleasingHandle(key);
    this.ensureDndDiskRecoveredOnce(key);
    const existing = this.sessions.get(key);

    // 归档会话不会跑任何 model step：投递前先判一次，让入站层能给出可操作提示。
    const candidateId = existing?.sessionId ?? this.currentSessionId(key);
    if (candidateId) {
      this.assertSessionNotArchived(candidateId);
    }

    if (existing) {
      existing.replyTarget = replyTarget;
      existing.lastActivity = Date.now();
      noteSender(existing, senderId);
      return existing;
    }

    const inflight = this.openingSessions;
    const running = inflight.get(key);
    if (running !== undefined) {
      const record = await running;
      this.assertSessionNotArchived(record.sessionId);
      record.replyTarget = replyTarget;
      record.lastActivity = Date.now();
      if (senderId) noteSender(record, senderId);
      return record;
    }

    const work = this.openSessionInner(key, scope, peerId, senderId, replyTarget);
    inflight.set(key, work);
    try {
      return await work;
    } finally {
      if (inflight.get(key) === work) inflight.delete(key);
    }
  }

  private async openSessionInner(
    key: string,
    scope: ChatScope,
    peerId: string,
    senderId: string,
    replyTarget: ReplyTarget,
  ): Promise<SessionRecord> {
    const route = this.modelResolver.getEffectiveRoute(key);
    const sessionId = SessionId(this.currentSessionId(key));
    let replacement: string | undefined;
    this.logger.info(`getOrCreate: key=${key} route=${route ? `${route.provider}/${route.model}` : 'host-default'} sessionId=${sessionId}`);

    let agent: DshAgent;
    let handle: DshAgentHandle | undefined;
    let agentPreset: string | undefined;

    const live = this.agents.get(sessionId);
    if (live) {
      agent = live;
      agentPreset = live.session?.header?.agentPreset;
      this.logger.info(`reusing live agent: key=${key}`);
    } else {
      const composed = await this.sessionPreset(key, sessionId);
      agentPreset = composed.agentPreset;
      const create = (sessionId: string) => this.agents.create({
        sessionId,
        meta: { cwd: this.config.cwd || process.cwd(), ...(agentPreset && { agentPreset }) },
        ...(route && { agentOptions: route }),
        ...(composed.setup && { setup: composed.setup }),
      });
      try {
        const resumeRoute = this.modelResolver.getResumeRoute(key);
        const resumed = await this.resumeWithOwnershipRetry(sessionId, resumeRoute, composed.setup);
        agent = resumed.agent;
        handle = resumed;
        this.logger.info(`resumed session: key=${key} preset=${agentPreset ?? 'none'} route=${resumeRoute ? `${resumeRoute.provider}/${resumeRoute.model}` : 'session-own'}`);
      } catch (resumeErr) {
        // 写句柄被占用 = 会话正在被使用，任何情况下都不能回退 create 或换新 UUID
        if (classifySessionError(resumeErr) === 'session-busy') throw resumeErr;
        try {
          handle = await create(sessionId);
          agent = handle.agent;
          this.logger.info(`created new session: key=${key} preset=${agentPreset ?? 'none'}`);
        } catch (createErr) {
          // 挂在同一个 id 上的会话还活着（插件重组、宿主重启、上一个 agent 没 dispose 都会这样）：
          // resume 没接上、create 又报 already exists。先再挂一次；还不行就换新 id 记下来，
          // 否则这个群之后每条消息都在同一处撞车。
          const message = createErr instanceof Error ? createErr.message : String(createErr);
          if (!/already exists/i.test(message)) throw createErr;
          try {
            const retried = await this.resumeWithOwnershipRetry(sessionId, this.modelResolver.getResumeRoute(key), composed.setup);
            agent = retried.agent;
            handle = retried;
            this.logger.warn(`session 已存在，改为重新挂载: key=${key} sessionId=${sessionId}`);
          } catch (retryErr) {
            if (classifySessionError(retryErr) === 'session-busy') throw retryErr;
            const fresh = randomUUID();
            handle = await create(SessionId(fresh));
            agent = handle.agent;
            replacement = fresh;
          }
        }
      }
    }

    // resume/create 等待期间绑定可能已切换。冲突换号也必须通过原绑定校验后再写入。
    const raced = this.sessions.get(key);
    if (this.disposing || this.currentSessionId(key) !== sessionId || raced) {
      if (handle && raced?.agent !== agent) await this.releaseHandle(key, handle);
      if (!this.disposing && raced?.sessionId === sessionId && this.sessions.get(key) === raced
        && this.currentSessionId(key) === sessionId) {
        raced.replyTarget = replyTarget;
        raced.lastActivity = Date.now();
        if (senderId) noteSender(raced, senderId);
        return raced;
      }
      throw new SessionBusyError(sessionId);
    }
    if (replacement) {
      this.modelResolver.setSessionId(key, replacement);
      this.syncPersonaSessionBinding(scope, peerId, replacement);
      this.logger.warn(`session id 冲突且重挂失败，换新会话: key=${key} ${sessionId} -> ${replacement}`);
    }
    return this.attachSession({ sessionKey: key, scope, peerId, senderId, replyTarget, agent, agentPreset, handle }, 'inbound');
  }

  /** 普通入站和定时唤醒在各自完成竞态复查后，共用主会话登记和模型监听接管。 */
  private attachSession(
    input: Pick<SessionRecord, 'sessionKey' | 'scope' | 'peerId' | 'senderId' | 'replyTarget' | 'agent' | 'agentPreset'>
      & { handle?: DshAgentHandle },
    origin: 'inbound' | 'schedule',
  ): SessionRecord {
    const { sessionKey: key, agent, handle } = input;
    const record: SessionRecord = {
      ...input,
      sessionId: agent.session.id, // 恢复失败时可能已换建会话，始终使用实际 agent 的 ID
      handle: handle ?? { agent, dispose: async () => {} },
      lastActivity: Date.now(),
      contextTokens: latestContextTokens(tryReadSessionEvents(agent.session)),
    };
    if (record.senderId) noteSender(record, record.senderId);
    this.sessions.set(key, record);
    if (origin === 'schedule') {
      this.ensureDndDiskRecoveredOnce(key);
    } else if (this.modelResolver.getSessionId(key) === undefined) {
      // 开放模式首次入站也要落盘派生 ID，确保重启后定时任务能反查 peer。
      this.modelResolver.setSessionId(key, record.sessionId);
    }
    this.sessionToolScope?.sync(record);
    this.dndToolScope?.sync(record);

    if (handle) {
      this.syncExplicitRoute(record);
    } else {
      // 已存活的 agent 保留 Web 选择，避免重载时用旧偏好覆盖。
      this.modelSelection.adopt(this.ctx, agent);
      if (origin === 'inbound' && !this.personaRoutes.has(key)) {
        const recorded = newerHostSelection(agent);
        if (recorded && (!sameModelRoute(recorded, this.modelResolver.getFailover()) || this.modelResolver.hasOverride(key))) {
          this.syncHostModelSelection(record.sessionId, recorded);
        }
      }
    }
    markLiveSelectionWatermark(agent);
    return record;
  }

  /** 团开始或暂停后，让这个会话看得到的跑团工具跟上；会话不在内存里时等它下次创建再定 */
  syncDndTools(sessionKey: string): void {
    if (this.dndService?.active(sessionKey) !== undefined) this.clearDndEndPreparing(sessionKey);
    const record = this.sessions.get(sessionKey);
    if (record !== undefined) this.dndToolScope?.sync(record);
    const child = this.combatAgents?.current(sessionKey);
    if (child !== undefined) this.dndToolScope?.sync(child);
  }

  /** 权限白名单变更后同步目标会话可见工具；会话不在内存里时等下次创建再定 */
  syncSessionTools(scope: ChatScope, peerId: string): void {
    const record = this.sessions.get(this.sessionKey(scope, peerId));
    if (record !== undefined) this.sessionToolScope?.sync(record);
  }

  findBySessionId(sessionId: string): SessionRecord | undefined {
    const child = this.combatAgents?.findSession(sessionId);
    if (child !== undefined) return child;
    for (const record of this.sessions.values()) {
      if (record.sessionId === sessionId) return record;
    }
    const currentKey = this.retiredSessionIds.get(sessionId);
    return currentKey === undefined ? undefined : this.sessions.get(currentKey);
  }

  findByAgent(agent: DshAgent): SessionRecord | undefined {
    const child = this.combatAgents?.findAgent(agent);
    if (child !== undefined) return child;
    for (const record of this.sessions.values()) {
      if (record.agent === agent) return record;
    }
    return undefined;
  }

  canStartPersonaConsult(record: SessionRecord): boolean {
    const key = record.sessionKey;
    return !this.disposing && this.sessions.get(key) === record && record.agent.status === 'running'
      && this.getPersonaSwitchState(record.scope, record.peerId) === 'idle' && !this.dndTransitions.has(key)
      && !this.dndEndPreparing.has(key) && !this.dndService?.active(key) && !record.compacting
      && !this.activeCompactions.has(key) && !this.restarts.unfinished(key, record.sessionId);
  }

  switchPersona(peerId: string, personaId: string, scope: ChatScope = 'group'): Promise<SwitchPersonaOutcome> {
    const key = this.sessionKey(scope, peerId);
    if (this.personaTransitions.has(key) || this.activeCompactions.has(key) || this.personaConsult?.busy(key)) return Promise.resolve('busy');
    if (this.restarts.unfinished(key, this.sessionIdFor(scope, peerId))) return Promise.resolve('restart-pending');
    // 下一微任务才开始，确保恢复旧会话之前，入站等待锁已经存在。
    const transition = Promise.resolve().then(() => this.performPersonaSwitch(peerId, personaId, scope));
    this.personaTransitions.set(key, transition);
    void transition.finally(() => { this.personaTransitions.delete(key); }).catch(() => {});
    return transition;
  }

  private async performPersonaSwitch(peerId: string, personaId: string, scope: ChatScope): Promise<SwitchPersonaOutcome> {
    if (this.disposing) return 'busy';
    const key = this.sessionKey(scope, peerId);
    await this.waitForDndTransition(scope, peerId);
    if (this.disposing || this.dndTransitions.has(key) || this.dndEndPreparing.has(key)) return 'busy';
    this.recoverDndDiskState(key);
    this.recoverPersonaTransition(scope, peerId);
    const store = this.personaStore;
    const currentId = store?.currentId(peerId, scope);
    if (store === undefined || currentId === personaId) return 'same';
    // 开团的存档跟着会话走，中途换人设 DM 就换人了
    if (this.dndService?.active(key) !== undefined) return 'dnd';
    let record = this.sessions.get(key);
    if (record !== undefined && (record.agent.status !== 'idle' || record.compacting)) return 'busy';

    const releaseLock = this.contextLocks.acquire(key, 'persona-switch', 5 * 60_000);
    let transitionStarted = false;
    const abortTransition = (): void => {
      if (!transitionStarted) return;
      transitionStarted = false;
      try {
        store.finishTransition?.(peerId, scope);
      } catch (err) {
        this.logger.warn(`persona transition cleanup failed: key=${key} err=${err instanceof Error ? err.message : String(err)}`);
      }
    };

    try {
      let incomplete = false;
      let sourceRoute: ModelRoute | undefined;
      let sourceSessionId = record?.sessionId ?? this.currentSessionId(key);
      const targetSessionId = personaSession(store, key, peerId, personaId, scope) ?? randomUUID();
      const targetBusy = () => this.personaConsult?.ownsChat(scope, peerId)
        && this.agents.get(SessionId(targetSessionId))?.status === 'running';
      if (targetBusy()) return 'busy';

      const ensureTransitionBegun = (): boolean => {
        if (transitionStarted) return true;
        try {
          store.beginTransition?.({
            scope,
            peerId,
            fromPersona: currentId!,
            toPersona: personaId,
            sourceSessionId,
            targetSessionId,
          });
          transitionStarted = true;
          return true;
        } catch (err) {
          this.logger.warn(`persona transition persistence failed: key=${key} err=${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      };

      if (store.handoffs !== undefined) {
        try {
          // 空闲回收或进程重启后，也要先恢复来源历史；不能把“不在内存”当成没有对话。
          record ??= await this.openSession(scope, peerId, peerId, { scope, targetId: peerId });
          if (record.agent.status !== 'idle' || record.compacting) return 'busy';
          sourceSessionId = record.sessionId;
          if (!ensureTransitionBegun()) return 'failed';
          sourceRoute = this.routeOf(record);
          const events = [...readSessionEvents(record.agent.session)];
          const previous = store.handoffs.read(key);
          const latest = activeHandoff(previous);
          const prior = previousWindow(previous, record.sessionId);
          const input = collectHandoffInput(record.sessionId, events, record.agent.session.surface?.nodes,
            handoffSince(previous, currentId!, record.sessionId), prior);
          // /new 后首句之前，交接可能只在磁盘，或者只进入了待送收件箱，尚无 user/message。
          const restart = previous.window?.sessionId === record.sessionId ? previous.window : undefined;
          if (restart) input.transcript = restartTranscript(input.transcript, restart);
          else if (previous.pending) input.incomplete = latest?.incomplete;
          input.schedules = await listScheduleMigrations(this.getScheduleService(), scheduleStorageHome(), record.sessionId);
          const attempt = input.transcript || previous.pending ? store.handoffs.begin(key, currentId!, input) : undefined;
          let summary: string | undefined;
          let failure: unknown;
          let maintenance: AbortSignal | undefined;
          if (attempt) {
            try {
              summary = await record.agent.runMaintenance((signal) => {
                maintenance = signal;
                const llm = getHostService<JudgeLlm>(this.ctx, 'llm');
                if (!llm || !sourceRoute?.provider || !sourceRoute.model) throw new Error('交接模型不可用');
                const background = latest && !restart ? `版本 ${latest.version}；时间 ${latest.at}\n${latest.summary}` : '';
                const { fromPersona, at, cursor } = attempt;
                return generatePersonaHandoff(llm, { provider: sourceRoute.provider, model: sourceRoute.model },
                  background, attempt.transcript, signal, {
                    resume: attempt.progress, source: { fromPersona, at, cursor },
                    save: (chars, draft) => store.handoffs.checkpoint(key, attempt.id, chars, draft),
                  });
              });
            } catch (err) {
              failure = err;
            }
          }
          const after = readSessionEvents(record.agent.session);
          if (maintenance?.aborted || record.agent.status !== 'idle' || this.sessions.get(key) !== record
            || after.length !== events.length || after.at(-1)?.seq !== events.at(-1)?.seq || !sameModelRoute(sourceRoute, this.routeOf(record))) {
            if (attempt) store.handoffs.fail(key, attempt.id, maintenance?.aborted ? '人设切换已取消' : '生成期间历史发生变化，请重新切换');
            abortTransition();
            return 'busy';
          }
          if (attempt) {
            if (summary !== undefined) {
              store.handoffs.complete(key, attempt.id, summary);
            } else {
              incomplete = true;
              const reason = failure instanceof Error ? failure.message : String(failure);
              store.handoffs.fail(key, attempt.id, reason);
              this.logger.warn(`persona handoff incomplete: key=${key} attempt=${attempt.id} err=${reason}`);
            }
          }
        } catch (err) {
          // 落盘失败不能继续切换，否则连“哪些没覆盖”也无法保证。
          abortTransition();
          this.logger.warn(`persona handoff persistence failed: key=${key} err=${err instanceof Error ? err.message : String(err)}`);
          return 'failed';
        }
      }
      if (!ensureTransitionBegun()) return 'failed';
      if (this.disposing || this.dndTransitions.has(key) || this.dndEndPreparing.has(key) || targetBusy()) {
        abortTransition();
        return 'busy';
      }
      try {
        // 人格只改变设定和历史，不应把 Web 实际选用的模型悄悄换回聊天默认。
        if (sourceRoute) this.modelResolver.setOverride(key, sourceRoute);
        if (typeof store.commitTransition === 'function') {
          store.commitTransition(peerId, scope);
        } else {
          store.rememberSession(peerId, currentId!, sourceSessionId, scope);
          store.select(peerId, personaId, scope);
        }
      } catch (err) {
        abortTransition();
        this.logger.warn(`persona selection persistence failed: key=${key} err=${err instanceof Error ? err.message : String(err)}`);
        return 'failed';
      }
      if (sourceRoute) {
        this.personaRoutes.set(key, sourceRoute);
      }
      const targetLive = this.agents.get(SessionId(targetSessionId));
      markLiveSelectionWatermark(targetLive);
      this.restarts.retire(key, currentId!, sourceSessionId, store.handoffs);
      if (scope === 'group' && store.handoffs) {
        advanceRestartCursor(this.config.appId, peerId, sourceSessionId, targetSessionId, false);
      }
      await this.remove(scope, peerId, targetSessionId);
      store.finishTransition?.(peerId, scope);
      return incomplete ? 'handoff-incomplete' : 'ok';
    } finally {
      releaseLock();
    }
  }

  /**
   * 解析指定会话当前实际生效的 provider/model 路由（含 Web/命令切换、model/selection、最近请求头及配置解析链）。
   * reasoningEffort 仅在最近请求头与该路由一致且显式非空时透传，否则置为 null，避免战斗子代理回退复用主会话模型时强行塞入不兼容的推理档位导致 400。
   */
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

  /** 暂存记录或子代理优先使用自身路由，必要时再读取主会话。 */
  private routeOf(record: SessionRecord): ModelRoute | undefined {
    const { sessionKey, agent } = record;
    if (this.sessions.get(sessionKey)?.agent === agent) return this.resolveRoute(sessionKey, agent);
    return this.modelSelection.read(this.ctx, agent) ?? this.getEffectiveModel(record.scope, record.peerId);
  }

  /** 在目标人格自己的历史之后追加，成功写入会话后才记接收版本；下一条新消息在它之后。 */
  private async receivePersonaHandoff(record: SessionRecord): Promise<void> {
    const store = this.personaStore;
    if (!store?.handoffs || this.dndService?.active(record.sessionKey) !== undefined) return;
    const persona = store.currentId(record.peerId, record.scope);
    const session = record.agent.session;
    const events = readSessionEvents(session);
    const receipt = store.handoffs.read(record.sessionKey).received[persona];
    // 旧版曾在真正持久化前记接收；加载后没有交接事件时要补送，不能只信账本。
    // 收件箱的 inserted 是持久化输入；宿主在消费它时先建立 system head，
    // 不能在空 surface 上直接 append user/message。
    const deliveredMessages = events.flatMap((event, index) => {
      if (event.type !== 'agent/inbox/spliced' && event.type !== 'user/message') return [];
      const data = (event.data ?? event.message ?? event) as { inserted?: unknown[] };
      const messages = event.type === 'agent/inbox/spliced' ? data.inserted ?? [] : [data];
      return messages.flatMap(message => {
        const m = message as { source?: unknown; content?: Array<{ text?: string }> };
        return isPersonaHandoffSource(m?.source) ? [{ content: m.content, index }] : [];
      });
    });
    const hasDurableDelivery = deliveredMessages.some(({ content }) => {
      return content?.some((block) => {
        const text = block.text ?? '';
        return receipt !== undefined && (receipt.version === 0 || text.includes(`版本 ${receipt.version}；`))
          && (receipt.attemptId === undefined || text.includes(receipt.attemptId));
      });
    });
    const delivery = store.handoffs.delivery(record.sessionKey, persona, record.sessionId, !hasDurableDelivery);
    if (!delivery) return;
    if (!record.agent.send) throw new Error('当前宿主不支持交接持久化收件箱');
    // 会话已写入、接收账本尚未写入时崩溃：从正文识别已送达记录，避免再次追加。
    const alreadyWritten = deliveredMessages.find(({ content }) => content?.some(block => block.text === delivery.text));
    // 补记账本时定位到当初的交付时刻，不跳过此后追加的真实消息。
    const priorIndex = (alreadyWritten?.index ?? events.length) - 1;
    const priorSeq = events[priorIndex]?.seq ?? priorIndex;
    if (!alreadyWritten) record.agent.send(createPersonaHandoffMessage(delivery.text), 'next-step', false);
    store.handoffs.acknowledge(record.sessionKey, persona, record.sessionId, delivery.version, delivery.attemptId,
      priorSeq);
  }

  /** 开团成功后立刻撤销聊天补送，即使团内没有普通消息触发 getOrCreate。 */
  private retireChatRestart(scope: ChatScope, peerId: string): void {
    const key = this.sessionKey(scope, peerId);
    const persona = this.personaStore?.currentId(peerId, scope) ?? 'default';
    this.restarts.retire(key, persona, this.sessionIdFor(scope, peerId), this.personaStore?.handoffs);
  }

  /** 恢复已回收的旧会话只为取材，不新建，不把旧工具或预设挂到新会话。 */
  async startNewSession(scope: ChatScope, peerId: string, options: { handoff: boolean }): Promise<boolean | 'busy' | 'unavailable'> {
    const key = this.sessionKey(scope, peerId);
    // 命令在消息串行队列之外。维护阶段的 agent 对外也是 idle，须单独看压缩占用。
    const busy = () => this.disposing || this.isTransitioning(key) || this.openingSessions.has(key)
      || this.scheduleResolving.has(key) || this.activeCompactions.has(key) || this.sessions.get(key)?.compacting;
    if (busy()) return 'busy';
    const oldId = this.sessionIdFor(scope, peerId);
    const nextId = randomUUID();
    const store = this.personaStore?.handoffs;
    const persona = this.personaStore?.currentId(peerId, scope) ?? 'default';
    const carry = options.handoff && !this.dndService?.active(key) && !this.isSessionArchived(oldId);
    // 尚未领取的新人格交接比目标人格原来那份历史新。让新会话直接收它，不再搬旧话题。
    const incoming = carry && store?.delivery(key, persona, oldId);
    let input: RestartInput | undefined;
    let route: ModelRoute | undefined;
    let temp: DshAgentHandle | undefined;
    try {
      if (carry && !incoming) {
        let state = store?.read(key);
        const queued = state?.restarts?.[persona];
        if (state && queued?.sessionId === oldId && !queued.supplement) {
          input = { fallback: queued.text, window: previousWindow(state, oldId) ?? { lines: [queued.text] } };
        }
        let agent = this.findLiveMainAgent(key);
        if (!agent && !input) {
          await this.waitForReleasingHandle(key);
          const preset = await this.sessionPreset(key, oldId);
          if (busy() || this.sessionIdFor(scope, peerId) !== oldId) return 'busy';
          try {
            temp = await this.resumeWithOwnershipRetry(oldId, this.modelResolver.getResumeRoute(key), preset.setup);
            agent = temp.agent;
          } catch (err) {
            if (classifySessionError(err) === 'session-busy') return 'busy';
            if (!isSessionNotFoundError(err)) {
              this.logger.warn('/new 无法恢复来源会话，保留原绑定: key=' + key);
              return 'unavailable';
            }
          }
          state = store?.read(key);
        }
        if (agent) {
          if (agent.status !== 'idle' || busy()) return 'busy';
          const prior = state && previousWindow(state, oldId);
          const unfinished = this.restarts.unfinished(key, oldId);
          route = this.resolveRoute(key, agent);
          input = collectRestartInput(oldId, readSessionEvents(agent.session), agent.session.surface?.nodes,
            prior, state && handoffSince(state, persona, oldId), unfinished) ?? input;
        }
      }
      if (this.sessionIdFor(scope, peerId) !== oldId || busy()
        || (carry && (this.dndService?.active(key) || this.sessions.get(key)?.agent.status === 'running'))) return 'busy';
      // 先落盘保底内容，摘要完成时按目标 ID 更新，首句不等模型。
      this.restarts.stage(key, persona, oldId, nextId, store, input, !options.handoff,
        getHostService<JudgeLlm>(this.ctx, 'llm'), route, this.logger);
      if (!options.handoff) {
        this.unsent.delete(key);
        this.skippedCalls.delete(key);
      }
      if (scope === 'group' && !this.dndService?.active(key) && (carry || !options.handoff)) {
        advanceRestartCursor(this.config.appId, peerId, oldId, nextId, !options.handoff);
      }
      void this.remove(scope, peerId, nextId);
      return Boolean(input || incoming);
    } finally {
      if (temp && this.sessions.get(key)?.agent !== temp.agent) await this.releaseHandle(key, temp);
    }
  }

  async remove(
    scope: ChatScope,
    peerId: string,
    nextSessionId: string = randomUUID(),
  ): Promise<void> {
    const key = this.sessionKey(scope, peerId);
    const releaseCombat = this.combatAgents?.release(key);
    const record = this.sessions.get(key);
    // 默认派生 ID 未必写进偏好存储；插件重载/空闲回收后仍要捕获旧人设的任务。
    const oldSessionId = record?.sessionId ?? this.currentSessionId(key);
    if (oldSessionId !== nextSessionId) {
      this.schedules.capture(key, oldSessionId);
      this.retiredSessionIds.set(oldSessionId, key);
      while (this.retiredSessionIds.size > 100) {
        const first = this.retiredSessionIds.keys().next().value;
        if (first === undefined) break;
        this.retiredSessionIds.delete(first);
      }
    }
    // 切回用过的人设时，目标会话自己的任务仍在那里，不应再删除并重建。
    this.schedules.excludeTarget(key, nextSessionId);
    this.retiredSessionIds.delete(nextSessionId);
    this.modelResolver.setSessionId(key, nextSessionId);
    this.syncPersonaSessionBinding(scope, peerId, nextSessionId);
    this.clearDndEndPreparing(key);
    this.contextLocks.clear(key);

    if (record) {
      this.sessions.delete(key);
      markLiveSelectionWatermark(record.agent);
      record.agent.cancel({ kind: 'user' });
    }
    // 迁移只依赖新绑定。旧句柄、战斗子代理释放和后台交接都不能挡住调度目录的读取。
    const migration = oldSessionId === nextSessionId ? undefined
      : this.schedules.immediate(key, oldSessionId, nextSessionId, {
        service: () => this.getScheduleService(),
        currentId: () => this.currentSessionId(key),
        healthy: async () => await this.probeSessionHealth(nextSessionId) === 'ok',
      });
    const release = async () => {
      if (releaseCombat !== undefined) await releaseCombat;
      if (!record) return;
      if (oldSessionId === nextSessionId) await this.releaseHandle(key, record.handle);
      else await record.handle.dispose().catch(() => {});
      this.modelSelection.release(record.agent, this.agents);
      this.logger.info(`session removed: key=${key}`);
    };
    await Promise.all([migration, release()]);
  }

  private isTransitioning(key: string): boolean {
    return this.personaTransitions.has(key) || this.dndTransitions.has(key) || this.dndEndPreparing.has(key)
      || this.personaConsult?.busy(key) === true;
  }

  /**
   * 原地压缩当前会话历史（保留 sessionId，用摘要替换旧历史）。
   *
   * 会话未驻留内存时尝试仅从磁盘 resume 现有历史并压缩（绝不 create 空会话），压缩完若未被激活则释放句柄。
   * 需通过 agentPresets.serviceFor(agent, 'compaction') / agent.ctx / 根 ctx 解析；未挂载时优雅降级。
   * 这是「压缩上下文」的语义，区别于 remove() 的「换新会话」。
   */
  async compact(scope: ChatScope, peerId: string): Promise<CompactOutcome> {
    const key = this.sessionKey(scope, peerId);
    if (this.isTransitioning(key)) return { ok: false, reason: 'busy' };

    const id = this.sessionIdFor(scope, peerId);
    if (!id) return { ok: false, reason: 'no-session' };
    const stale = () => this.isTransitioning(key) || this.sessionIdFor(scope, peerId) !== id;
    await this.waitForReleasingHandle(key);
    // 等待期间可能已发生 /new 或人设切换，不能对新会话应用旧的压缩决策。
    if (stale()) return { ok: false, reason: 'busy' };
    if (this.isSessionArchived(id)) return { ok: false, reason: 'archived' };
    const sessionId = SessionId(id);
    const live = this.sessions.get(key)?.agent ?? this.agents.get(sessionId);
    if (live) return this.compactRecord(key, live);

    const composed = await this.sessionPreset(key, sessionId);
    if (stale()) return { ok: false, reason: 'busy' };
    const resumeRoute = this.modelResolver.getResumeRoute(key);
    let tempHandle: DshAgentHandle;
    try {
      tempHandle = await this.resumeWithOwnershipRetry(sessionId, resumeRoute, composed.setup);
    } catch (err) {
      if (classifySessionError(err) === 'session-busy') {
        return { ok: false, reason: 'in-use' };
      }
      this.logger.debug(
        `compact resume skipped: key=${key} sessionId=${sessionId} err=${err instanceof Error ? err.message : String(err)}`,
      );
      return { ok: false, reason: 'no-session' };
    }

    try {
      if (stale()) return { ok: false, reason: 'busy' };
      return await this.compactRecord(key, tempHandle.agent);
    } finally {
      if (this.sessions.get(key)?.agent !== tempHandle.agent && tempHandle.agent.status === 'idle') {
        await this.releaseHandle(key, tempHandle);
      }
    }
  }

  /** 仅压缩调用方指定的 agent。 */
  private async compactRecord(key: string, agent: DshAgent): Promise<CompactOutcome> {
    if (this.activeCompactions.has(key) || agent.status !== 'idle') return { ok: false, reason: 'busy' };
    this.activeCompactions.add(key);
    try {
      return await compactAgent(this.ctx, this.logger, key, agent, () => this.resolveRoute(key, agent));
    } finally {
      this.activeCompactions.delete(key);
    }
  }

  private canAutoCompact(record: SessionRecord, turnSignal?: AbortSignal): boolean {
    // 私聊默认只走宿主的保留尾部策略；手动 /compact 和交接不走此入口。
    if (record.scope === 'c2c' && !this.config.autoCompactPrivate) return false;
    const key = record.sessionKey;
    return !this.isTransitioning(key)
      && this.sessions.get(key) === record
      && !this.combatAgents?.current(key)
      && !this.combatAgents?.isCombatAgent(record.agent)
      && (turnSignal ? !turnSignal.aborted && record.agent.status === 'running' : record.agent.status === 'idle');
  }

  /** 群聊仅在 turn-stopping 期间压前缀，私聊仅在显式启用且回合结束后走旧入口。 */
  maybeAutoCompact(record: SessionRecord, turnSignal?: AbortSignal): Promise<void> | void {
    if ((record.scope === 'group') !== (turnSignal !== undefined)) return;
    const base = this.config.autoCompactTokens ?? 0;
    if (record.compacting || record.contextTokens === undefined || base <= 0 || record.contextTokens < base) return;
    if (this.canAutoCompact(record, turnSignal)) return this.autoCompact(record, { turnSignal });
  }

  /** 汇总事务租约、切换状态、待答问题/审批及未结算后台任务。 */
  getContextLockStatus(record: SessionRecord, now = Date.now()): { locked: boolean; reasons: string[] } {
    const key = record.sessionKey;
    const reasons = new Set(this.contextLocks.status(key, now).reasons);
    if (this.getPersonaSwitchState(record.scope, record.peerId) !== 'idle') reasons.add('persona-switch');
    if (this.dndTransitions.has(key)) reasons.add('dnd-transition');
    if (this.dndEndPreparing.has(key)) reasons.add('dnd-end-prep');
    if (this.questionChannel?.hasPending(key)) reasons.add('pending-question');
    if (this.approvalChannel?.hasPending(key)) reasons.add('pending-approval');
    if (hasOpenBackgroundJobs(tryReadSessionEvents(record.agent.session))) reasons.add('background-job');
    return { locked: reasons.size > 0, reasons: [...reasons] };
  }

  /** 每段空闲只尝试一次。事务锁推迟时不消耗这次机会。 */
  checkIdleCompact(now = Date.now()): void {
    const minIdleMs = (this.config.idleCompactMinutes ?? 0) * 60_000;
    const minTokens = this.config.idleCompactTokens ?? 0;
    if (minIdleMs <= 0 || minTokens <= 0) return;
    for (const record of this.sessions.values()) {
      const idleMs = now - record.lastActivity;
      if (idleMs < minIdleMs || record.compacting || record.idleCompactTriedAt === record.lastActivity) continue;
      if (!this.canAutoCompact(record)) continue;
      const lock = this.getContextLockStatus(record, now);
      const route = this.routeOf(record);
      const evaluation = evaluateIdleCompact({
        contextTokens: record.contextTokens, minTokens, idleMs, minIdleMs,
        provider: route?.provider, model: route?.model,
        providers: this.config.idleCompactProviders ?? '', contextLocked: lock.locked,
      });
      if (!evaluation.eligible) {
        const routeLabel = route ? `${route.provider}/${route.model}` : 'unknown';
        const lockDetail = lock.locked ? ` locks=[${lock.reasons.join(',')}]` : '';
        this.logger.debug(
          `im-qqbot: 空闲压缩未触发 key=${record.sessionKey} reason=${evaluation.reason} `
          + `route=${routeLabel} tokens=${record.contextTokens ?? 'unknown'}/${minTokens} `
          + `idle=${Math.round(idleMs / 60_000)}m${lockDetail}`,
        );
        continue;
      }
      record.idleCompactTriedAt = record.lastActivity;
      void this.autoCompact(record, { idleMinutes: Math.round(idleMs / 60_000) });
    }
  }

  private async autoCompact(
    record: SessionRecord, { idleMinutes, turnSignal }: { idleMinutes?: number; turnSignal?: AbortSignal | undefined },
  ): Promise<void> {
    const before = record.contextTokens;
    const label = idleMinutes === undefined ? '自动压缩' : '空闲压缩';
    const key = record.sessionKey;
    record.compacting = true;
    try {
      let detail: string;
      if (idleMinutes === undefined) {
        const contextWindow = await this.contextWindowOf(record);
        // 等待期间可能换了会话、进入战斗或已经开始下一轮。
        if (!this.canAutoCompact(record, turnSignal) || before !== record.contextTokens) return;
        const threshold = compactThreshold(record.scope, contextWindow, this.config);
        const lock = this.getContextLockStatus(record);
        const decision = decideAutoCompact({
          contextTokens: before, threshold, contextWindow,
          lastTurnUsedTools: lastTurnUsedTools(sessionEventsOf(record), turnSignal !== undefined),
          deferOnTools: this.config.autoCompactDeferOnTools, contextLocked: lock.locked,
        });
        if (decision === 'defer') {
          const reason = lock.locked ? `事务锁持有中（${lock.reasons.join('、')}）` : '本轮调用过工具';
          this.logger.info(
            `im-qqbot: 自动压缩推迟 key=${key} 上下文≈${before} tokens ≥ 阈值 ${threshold}，${reason}，等收尾轮或到 ${deferCeiling(threshold, contextWindow)} 再压`,
          );
        }
        if (decision !== 'compact') return;
        detail = `上下文≈${before} tokens（阈值 ${threshold}）`;
      } else {
        detail = `空闲 ${idleMinutes} 分钟，上下文≈${before} tokens`;
      }
      const outcome = turnSignal
        ? await compactGroupPrefix(this.ctx, record.agent, this.config.autoCompactTokens, turnSignal)
        : await this.compact(record.scope, record.peerId);
      if (outcome.ok) {
        if (record.contextTokens === before) record.contextTokens = undefined;
        this.logger.info(
          `im-qqbot: ${label} key=${key} ${detail} → 摘要替换 ${outcome.shadowed ?? 0} 条（约 ${outcome.tokens ?? 0} tokens）`,
        );
      } else {
        this.logger.warn(`im-qqbot: ${label}跳过 key=${key} reason=${outcome.reason}${outcome.message ? ` ${outcome.message}` : ''}`);
      }
    } catch (err) {
      this.logger.warn(`im-qqbot: ${label}失败 key=${key}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      record.compacting = false;
    }
  }

  /** 按会话实际路由的模型查上下文窗口（按 provider/model 缓存）；查不到返回 undefined，私聊退回固定阈值 */
  private async contextWindowOf(record: SessionRecord): Promise<number | undefined> {
    const route = this.routeOf(record);
    if (!route?.provider || !route.model) return undefined;
    const key = `${route.provider}/${route.model}`;
    if (this.contextWindows.has(key)) return this.contextWindows.get(key);

    let window: number | undefined;
    try {
      const llm = this.ctx.get('llm') as ModelInfoLlm | undefined;
      const info = await llm?.resolveModelInfo?.(route.provider, route.model);
      window = info?.context?.contextWindow;
    } catch (err) {
      this.logger.debug(`contextWindowOf ${key} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // 查不到也缓存，免得每轮都查；换模型会换 key
    this.contextWindows.set(key, window);
    return window;
  }

  async disposeAll(): Promise<void> {
    this.disposing = true;
    this.personaConsult?.dispose();
    this.restarts.dispose();
    this.evictor.dispose();
    clearInterval(this.idleCompactTimer);
    for (const entry of this.dndEndPreparing.values()) entry.resolveDone();
    this.dndEndPreparing.clear();
    this.contextLocks.clearAll();
    this.stagedNoteRecalls.clear();
    const records = [...this.sessions.values()];
    const trackedAgents = new Set<DshAgent>([
      ...records.map((r) => r.agent),
      ...this.modelSelection.trackedAgents(),
    ]);
    for (const agent of trackedAgents) {
      markLiveSelectionWatermark(agent);
    }
    this.sessions.clear();
    for (const record of records) {
      record.agent.cancel({ kind: 'user' });
    }
    await this.combatAgents?.dispose();
    await Promise.allSettled(records.map((r) => r.handle.dispose()));
    this.releasingHandles.clear();
    this.failureNoticeAt.clear();
    for (const agent of [...this.modelSelection.trackedAgents()]) {
      this.modelSelection.release(agent, this.agents);
    }
    this.logger.info(`all sessions disposed (count=${records.length})`);
  }

  get size(): number {
    return this.sessions.size;
  }
}

function sessionEventsOf(record: SessionRecord | undefined): readonly SessionEventLike[] {
  return readSessionEvents(record?.agent?.session);
}

function isSessionNotFoundError(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  if (typeof err === 'object') {
    const e = err as { name?: unknown; code?: unknown; message?: unknown };
    if (e.name === 'SessionPersistenceNotFoundError' || e.code === 'ENOENT' || e.code === 'session/not-found') {
      return true;
    }
    if (typeof e.message === 'string' && /\bnot found\b|enoent/i.test(e.message)) {
      return true;
    }
  }
  return false;
}
