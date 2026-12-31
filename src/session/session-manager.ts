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
import type { Context } from '@deepseek-ai/cordis';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { ImQQBotConfig } from '../config.ts';
import type { DndCombatAgents, DndService, DndToolScope, DndTurnButtons } from '../plugins/dnd/index.ts';
import type { ApprovalChannel } from '../features/approval-channel.ts';
import { ContextLockManager, latestContextTokens } from '../features/compact-policy.ts';
import type { EffortSwitch } from '../features/effort-switch.ts';
import type { LearnInbox } from '../features/learn-inbox.ts';
import type { MediaReviewCoordinator } from '../features/media-review-coordinator.ts';
import type { NoteJudge } from '../features/note-judge.ts';
import type { NoteStatsView } from '../features/note-stats.ts';
import type { PersonaStore } from '../features/persona-store.ts';
import type { PersonaSwitch } from '../features/persona-switch.ts';
import { PromptLatch } from '../features/prompt-latch.ts';
import type { QuestionChannel } from '../features/question-channel.ts';
import { RestartQueue } from '../features/session-handoff.ts';
import type { SessionToolScope } from '../features/session-tool-scope.ts';
import type { ToolAccess } from '../features/tool-access.ts';
import type { QQBotService } from '../gateway/public-service.ts';
import {
  getHostCommandsService,
  isHostSessionArchived,
  readSessionEvents,
  tryReadSessionEvents,
  unarchiveHostSession,
  type HostCommandDescriptor,
  type HostCommandResult,
} from '../host-adapter/index.ts';
import type { StickerStore } from '../media/sticker-store.ts';
import { ModelResolver, scopeFromSessionKey } from '../model/model-resolver.ts';
import type { ModelRoute } from '../model/types.ts';
import type { NoteMetricsStore } from '../notes/note-metrics.ts';
import type { NotesStore } from '../notes/notes-store.ts';
import { TurnSteerTracker } from '../transport/turn-steer.ts';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';
import { classifySessionError, isSessionOwnedError, SessionArchivedError, SessionBusyError } from './errors.ts';
import { IdleEvictor } from './idle-evictor.ts';
import type { PersonaConsult } from './persona-consult.ts';
import { noteSender } from './recent-senders.ts';
import { ScheduleCoordinator } from './schedule-coordinator.ts';
import { SessionCompaction } from './session-compaction.ts';
import { SessionDnd } from './session-dnd.ts';
import { countMessages, sessionMarkdown, tokenUsage } from './session-inspection.ts';
import { SessionMedia } from './session-media.ts';
import {
  markLiveSelectionWatermark,
  newerHostSelection,
  needsPersonaSync,
  normalizeOptionalEffort,
  sameModelRoute,
  SessionModelSelection,
} from './session-model-selection.ts';
import { SessionModels } from './session-models.ts';
import { SessionNotes, type NoteTurnSummary, type StagedNoteRecall } from './session-notes.ts';
import { SessionPersonas } from './session-personas.ts';
import { SessionPrompts } from './session-prompts.ts';
import { SessionSchedules } from './session-schedules.ts';
import { SessionTransitions, track } from './session-transitions.ts';
import type {
  DshAgent,
  DshAgentHandle,
  DshAgentRegistry,
  PresetComposition,
  SessionEventLike,
  SessionRecord,
  SessionStatus,
  TokenUsageStats,
  UnarchiveOutcome,
} from './types.ts';

/**
 * resume 撞上活跃写句柄时的重试间隔（ms）。
 *
 * 写句柄的释放发生在 `handle.dispose()` 内部（停循环 → 注销 agent → 释放句柄），
 * 注销与释放之间的窗口里 `agents.get()` 已查不到、resume 却仍会撞
 * "already owned by an active write handle"。空闲回收与插件热重载都会经过它，
 * 通常几十毫秒内释放完，短暂重试即可跨过。
 */
const RESUME_OWNERSHIP_RETRY_DELAYS_MS = [100, 250, 500] as const;

/** 同一会话同一种失败提示的最短间隔：连续失败只提示一次，避免刷屏。 */
const FAILURE_NOTICE_REPEAT_MS = 15_000;

export type { EndDndSessionOutcome, StartDndSessionOutcome, SwitchDndSessionOutcome, CommitToolDndEndResult } from './session-dnd.ts';
export { isDndAutoRecallCandidate, type NoteTurnSummary, type StagedNoteRecall } from './session-notes.ts';
export { promptEpoch, agentUserTurnTag, dndStateText, type DndStateThrottleOptions } from './session-prompts.ts';
export type { PeerScheduleBinding } from './schedule-migration.ts';
export { isRuntimeContextEvent } from './session-inspection.ts';
export { recentSenderIds } from './recent-senders.ts';

export type SessionRuntime = ReturnType<SessionManager['runtime']>;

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
  private readonly transitions = new SessionTransitions();
  private readonly modelSelection = new SessionModelSelection();
  private readonly evictor: IdleEvictor;
  private readonly idleCompactTimer: ReturnType<typeof setInterval>;
  private readonly modelResolver: ModelResolver;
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
  private readonly restarts = new RestartQueue();
  /** 多步关键事务/切换/待决交互期间阻止后台自动压缩与空闲压缩的锁表 */
  public contextLocks = new ContextLockManager();
  private disposing = false;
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
      value.onPausedHandoff = (k, main, handedOff) => this.services.dnd.handleCombatPausedHandoff(k, main, handedOff);
    }
  }
  /** 按团的状态隐藏用不上的 dnd_* 工具（由 bootstrap 注入） */
  public dndToolScope?: DndToolScope;
  /** 按会话与权限范围隐藏确定不可用的非跑团工具（由 bootstrap 注入） */
  public sessionToolScope?: SessionToolScope;
  /** 一段对话内锁住的 system prompt 文字（表情清单、本群笔记目录），见 PromptLatch */
  private readonly promptLatch: PromptLatch;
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

  private readonly services: {
    prompts: SessionPrompts;
    models: SessionModels;
    notes: SessionNotes;
    schedules: SessionSchedules;
    dnd: SessionDnd;
    personas: SessionPersonas;
    compression: SessionCompaction;
    media: SessionMedia;
  };

  constructor(
    private readonly ctx: Context,
    private readonly agents: DshAgentRegistry,
    private readonly config: ImQQBotConfig,
    private readonly logger: Logger,
    options?: { promptLatchFile?: string; pendingScheduleMigrationsFile?: string; prefsPath?: string; memoryDir?: string },
  ) {
    this.promptLatch = new PromptLatch(options?.promptLatchFile);
    this.schedules = new ScheduleCoordinator(logger, options?.pendingScheduleMigrationsFile);
    this.prefsPath = options?.prefsPath;
    this.memoryDir = options?.memoryDir;
    this.modelResolver = new ModelResolver(ctx, config, logger, key => {
      const scope = scopeFromSessionKey(key);
      const peer = key.slice(this.sessionKey(scope, '').length);
      return this.personaStore?.currentId(peer, scope) ?? 'default';
    }, options?.prefsPath);
    this.services = this.createServices();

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
        void this.transitions.release(key, record.handle, () => {
          this.modelSelection.release(record.agent, this.agents);
        });
        // 回收会话时统一清理其待答问题/待批审批，避免 pending 悬挂泄漏
        this.questionChannel?.cancelPending(key);
        this.approvalChannel?.cancelPending(key);
      },
    );

    this.idleCompactTimer = setInterval(() => this.checkIdleCompact(), 60_000);
    this.idleCompactTimer.unref?.();

    this.services.prompts.registerScopePromptInjection();
    this.services.prompts.registerRuntimeContexts();
    this.services.prompts.registerVoiceReplyDelivery();
    this.services.notes.registerOperationRecall();
    this.services.notes.registerPreStepNotesRecall();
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

  /** 只读宿主归档集合；旧宿主没有此接口时按未归档处理。 */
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
    const bound = this.sessions.get(key)?.sessionId ?? this.modelResolver.getSessionId(key);
    const sessionId = bound ?? this.deriveSessionId(key);
    if (!this.isSessionArchived(sessionId)) return bound === undefined ? 'no-session' : 'not-archived';
    if (!await unarchiveHostSession(this.ctx, sessionId, this.logger)) {
      this.logger.warn(`unarchive failed (host capability missing or call failed): sessionId=${sessionId}`);
      return 'failed';
    }
    this.logger.info(`session unarchived from QQ: sessionId=${sessionId}`);
    return 'ok';
  }

  /** 归档会话投递前明确报错，由用户决定是否恢复。 */
  private assertSessionNotArchived(sessionId: string): void {
    if (!this.isSessionArchived(sessionId)) return;
    this.logger.warn(`session is archived, refusing to deliver: sessionId=${sessionId}`);
    throw new SessionArchivedError(sessionId);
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

  // ── 会话状态 / 统计 ──

  getSessionRecord(scope: ChatScope, peerId: string): SessionRecord | undefined {
    const key = this.sessionKey(scope, peerId);
    return this.combatAgents?.current(key) ?? this.sessions.get(key);
  }

  /** 返回该 peer 当前正在运行回合的 agent（含战斗子代理及队列外直接唤醒的 live agent），空闲返回 undefined */
  getRunningAgent(scope: ChatScope, peerId: string): DshAgent | undefined {
    const key = this.sessionKey(scope, peerId);
    return [
      this.combatAgents?.current(key)?.agent,
      this.sessions.get(key)?.agent,
      this.agents.get(this.sessionIdFor(scope, peerId)),
    ].find(agent => agent?.status === 'running');
  }

  /** 该 peer 当前是否存在正在运行的回合（供入站合并与群忙期门控检查） */
  isPeerBusy(scope: ChatScope, peerId: string): boolean {
    return this.getRunningAgent(scope, peerId) !== undefined;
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

  getStatus(scope: ChatScope, peerId: string): SessionStatus {
    const record = this.getSessionRecord(scope, peerId);
    const key = this.sessionKey(scope, peerId);
    const liveAgent = record ? undefined : this.services.models.findLiveMainAgent(key);
    const activeAgent = record?.agent ?? liveAgent;
    const route = record !== undefined && this.combatAgents?.isChild(record.agent)
      ? record.agent.session.requestHeader?.()?.config ?? this.config.dnd?.combatAgent
      : this.services.models.resolveRoute(key, activeAgent);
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

  /** 短标记用于识别旧卡片和异步校验期间的换绑，不在群按钮中暴露会话 ID。 */
  modelBinding(scope: ChatScope, peerId: string): string {
    const persona = this.personaStore?.currentId(peerId, scope) ?? 'default';
    const route = this.getEffectiveModel(scope, peerId);
    const binding = [this.sessionIdFor(scope, peerId), persona, route?.provider, route?.model, route?.reasoningEffort];
    return createHash('sha256').update(JSON.stringify(binding)).digest('base64url').slice(0, 16);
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
    await this.transitions.waking.get(key)?.catch(() => undefined);
    const record = await this.openSession(scope, peerId, senderId, replyTarget);
    await this.services.personas.applyPersonaHandoff(record);
    return record;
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
    await this.transitions.waitForRelease(key, this.logger);
    this.ensureDndDiskRecoveredOnce(key);
    const existing = this.sessions.get(key);

    // 归档会话不会跑任何 model step：投递前先判一次，让入站层能给出可操作提示。
    const candidateId = existing?.sessionId ?? this.currentSessionId(key);
    if (candidateId) this.assertSessionNotArchived(candidateId);

    const inflight = this.transitions.opening;
    const pending = inflight.get(key);
    if (existing || pending) {
      const record = existing ?? await pending!;
      if (!existing) this.assertSessionNotArchived(record.sessionId);
      return this.updateReplyTarget(record, senderId, replyTarget);
    }

    const work = this.openSessionInner(key, scope, peerId, senderId, replyTarget);
    return track(inflight, key, work);
  }

  private updateReplyTarget(record: SessionRecord, senderId: string, target: ReplyTarget) {
    record.replyTarget = target;
    record.lastActivity = Date.now();
    this.noteSender(record, senderId);
    return record;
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
      const composed = await this.services.models.sessionPreset(key, sessionId);
      agentPreset = composed.agentPreset;
      const create = (sessionId: string) => this.agents.create({
        sessionId,
        meta: { cwd: this.config.cwd || process.cwd(), ...(agentPreset && { agentPreset }) },
        ...(route && { agentOptions: route }),
        ...(composed.setup && { setup: composed.setup }),
      });
      try {
        const resumeRoute = this.modelResolver.getResumeRoute(key);
        handle = await this.resumeWithOwnershipRetry(sessionId, resumeRoute, composed.setup);
        this.logger.info(`resumed session: key=${key} preset=${agentPreset ?? 'none'} route=${resumeRoute ? `${resumeRoute.provider}/${resumeRoute.model}` : 'session-own'}`);
      } catch (resumeErr) {
        // 写句柄被占用 = 会话正在被使用，任何情况下都不能回退 create 或换新 UUID
        if (classifySessionError(resumeErr) === 'session-busy') throw resumeErr;
        try {
          handle = await create(sessionId);
          this.logger.info(`created new session: key=${key} preset=${agentPreset ?? 'none'}`);
        } catch (createErr) {
          // 挂在同一个 id 上的会话还活着（插件重组、宿主重启、上一个 agent 没 dispose 都会这样）：
          // resume 没接上、create 又报 already exists。先再挂一次；还不行就换新 id 记下来，
          // 否则这个群之后每条消息都在同一处撞车。
          const message = createErr instanceof Error ? createErr.message : String(createErr);
          if (!/already exists/i.test(message)) throw createErr;
          try {
            handle = await this.resumeWithOwnershipRetry(sessionId, this.modelResolver.getResumeRoute(key), composed.setup);
            this.logger.warn(`session 已存在，改为重新挂载: key=${key} sessionId=${sessionId}`);
          } catch (retryErr) {
            if (classifySessionError(retryErr) === 'session-busy') throw retryErr;
            const fresh = randomUUID();
            handle = await create(SessionId(fresh));
            replacement = fresh;
          }
        }
      }
      agent = handle.agent;
    }

    // resume/create 等待期间绑定可能已切换。冲突换号也必须通过原绑定校验后再写入。
    const raced = this.sessions.get(key);
    if (this.disposing || this.currentSessionId(key) !== sessionId || raced) {
      if (handle && raced?.agent !== agent) await this.transitions.release(key, handle);
      if (!this.disposing && raced?.sessionId === sessionId && this.sessions.get(key) === raced
        && this.currentSessionId(key) === sessionId) {
        return this.updateReplyTarget(raced, senderId, replyTarget);
      }
      throw new SessionBusyError(sessionId);
    }
    if (replacement) {
      this.modelResolver.setSessionId(key, replacement);
      this.services.personas.syncPersonaSessionBinding(scope, peerId, replacement);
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
    this.noteSender(record, record.senderId);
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
      this.syncPersonaModel(key, agent);
    } else {
      // QQ 或定时唤醒先接管都要先对账 Web 的新选择，再区分切入人设与普通热重载。
      this.modelSelection.adopt(this.ctx, agent);
      const recorded = newerHostSelection(agent);
      if (recorded && (!sameModelRoute(recorded, this.modelResolver.getFailover()) || this.modelResolver.hasOverride(key))) {
        this.syncHostModelSelection(record.sessionId, recorded);
      } else if (needsPersonaSync(agent)) {
        this.syncPersonaModel(key, agent);
      }
    }
    markLiveSelectionWatermark(agent);
    return record;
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
    this.services.personas.syncPersonaSessionBinding(scope, peerId, nextSessionId);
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
        service: () => this.services.schedules.getScheduleService(),
        currentId: () => this.currentSessionId(key),
        healthy: async () => await this.probeSessionHealth(nextSessionId) === 'ok',
      });
    const release = async () => {
      if (releaseCombat !== undefined) await releaseCombat;
      if (!record) return;
      if (oldSessionId === nextSessionId) await this.transitions.release(key, record.handle);
      else await record.handle.dispose().catch(() => {});
      this.modelSelection.release(record.agent, this.agents);
      this.logger.info(`session removed: key=${key}`);
    };
    await Promise.all([migration, release()]);
  }

  private isTransitioning(key: string): boolean {
    return this.transitions.changing(key) || this.personaConsult?.busy(key) === true;
  }

  async disposeAll(): Promise<void> {
    this.disposing = true;
    this.personaConsult?.dispose();
    this.restarts.dispose();
    this.evictor.dispose();
    clearInterval(this.idleCompactTimer);
    this.transitions.dispose();
    this.contextLocks.clearAll();
    this.services.notes.dispose();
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
    this.failureNoticeAt.clear();
    for (const agent of [...this.modelSelection.trackedAgents()]) {
      this.modelSelection.release(agent, this.agents);
    }
    this.logger.info(`all sessions disposed (count=${records.length})`);
  }

  get size(): number {
    return this.sessions.size;
  }

  /** 协作者通过 Pick 声明各自使用的会话状态和操作。按需读取可变绑定，保留单一持有者。 */
  protected runtime() {
    const owner = this;
    return {
      transitions: this.transitions,
      logger: this.logger,
      get ctx() { return owner.ctx; },
      get config() { return owner.config; },
      promptLatch: this.promptLatch,
      sessions: this.sessions,
      retiredSessionIds: this.retiredSessionIds,
      get agents() { return owner.agents; },
      modelSelection: this.modelSelection,
      get modelResolver() { return owner.modelResolver; },
      schedules: this.schedules,
      prefsPath: this.prefsPath,
      memoryDir: this.memoryDir,
      get disposing() { return owner.disposing; },
      restarts: this.restarts,
      unsent: this.unsent,
      skippedCalls: this.skippedCalls,
      currentSessionId: (sessionKey: string) => owner.currentSessionId(sessionKey),
      routeOf: (record: SessionRecord) => owner.routeOf(record),
      deriveSessionId: this.deriveSessionId,
      sessionPreset: (key: string, sessionId: string) => owner.services.models.sessionPreset(key, sessionId),
      resumeWithOwnershipRetry: this.resumeWithOwnershipRetry.bind(this),
      attachSession: this.attachSession.bind(this),
      applyPersonaHandoff: (record: SessionRecord) => owner.services.personas.applyPersonaHandoff(record),
      findLiveMainAgent: (key: string) => owner.services.models.findLiveMainAgent(key),
      retireChatRestart: (scope: ChatScope, peerId: string) => owner.services.personas.retireChatRestart(scope, peerId),
      openSession: this.openSession.bind(this),
      recoverDndDiskState: (key: string, options?: { allowDuringTransition?: boolean }) => owner.services.dnd.recoverDndDiskState(key, options),
      getScheduleService: () => owner.services.schedules.getScheduleService(),
      isTransitioning: (key: string) => owner.isTransitioning(key),
      resolveRoute: (key: string, agent?: DshAgent) => owner.services.models.resolveRoute(key, agent),
      contextWindowOf: (record: SessionRecord) => owner.contextWindowOf(record),
    };
  }

  private createServices() {
    const state = this.runtime();
    return {
      prompts: new SessionPrompts(this, state),
      models: new SessionModels(this, state),
      notes: new SessionNotes(this, state),
      schedules: new SessionSchedules(this, state),
      dnd: new SessionDnd(this, state),
      personas: new SessionPersonas(this, state),
      compression: new SessionCompaction(this, state),
      media: new SessionMedia(this, state),
    };
  }

  // 以下方法兼容现有命令、网关和伴生插件调用。业务规则分别在各协作者中维护。

  // 模型选择、推理档位、预设及主备切换
  getEffectiveModel(scope: ChatScope, peerId: string) {
    return this.services.models.getEffectiveModel(scope, peerId);
  }
  getEffectivePreset(scope: ChatScope, peerId: string) {
    return this.services.models.getEffectivePreset(scope, peerId);
  }
  listPresets() { return this.services.models.listPresets(); }
  setModelOverride(scope: ChatScope, peerId: string, route: ModelRoute) {
    return this.services.models.setModelOverride(scope, peerId, route);
  }
  validateModelEffort(provider: string, model: string, rawEffort: string) {
    return this.services.models.validateModelEffort(provider, model, rawEffort);
  }
  inspectReasoningEffort(scope: ChatScope, peerId: string) {
    return this.services.models.inspectReasoningEffort(scope, peerId);
  }
  setReasoningEffort(scope: ChatScope, peerId: string, rawEffort: string | undefined) {
    return this.services.models.setReasoningEffort(scope, peerId, rawEffort);
  }
  syncHostModelSelection(sessionId: string, rawData: unknown) {
    return this.services.models.syncHostModelSelection(sessionId, rawData);
  }
  syncPersonaModel(key: string, agent: DshAgent, personaId?: string): void {
    this.services.models.syncPersonaModel(key, agent, personaId);
  }
  clearModelOverride(scope: ChatScope, peerId: string) {
    return this.services.models.clearModelOverride(scope, peerId);
  }
  setPresetOverride(scope: ChatScope, peerId: string, presetId: string) {
    return this.services.models.setPresetOverride(scope, peerId, presetId);
  }
  clearPresetOverride(scope: ChatScope, peerId: string) {
    return this.services.models.clearPresetOverride(scope, peerId);
  }
  switchAllSessions(route: ModelRoute) { return this.services.models.switchAllSessions(route); }
  clearFailoverRoute() { return this.services.models.clearFailoverRoute(); }
  getFailoverRoute() { return this.services.models.getFailoverRoute(); }
  listAvailableModels() { return this.services.models.listAvailableModels(); }
  listProviders() { return this.services.models.listProviders(); }
  getEffectiveSessionRoute(record: SessionRecord) {
    return this.services.models.getEffectiveSessionRoute(record);
  }
  private routeOf(record: SessionRecord) { return this.services.models.routeOf(record); }

  // 笔记检索、注入与回合结算
  buildNoteQueryContext(...args: Parameters<SessionNotes['buildNoteQueryContext']>) {
    return this.services.notes.buildNoteQueryContext(...args);
  }
  stageNoteRecall(messageId: string, spec: StagedNoteRecall) {
    return this.services.notes.stageNoteRecall(messageId, spec);
  }
  unstageNoteRecall(messageId: string) { return this.services.notes.unstageNoteRecall(messageId); }
  notesHint(...args: Parameters<SessionNotes['notesHint']>) { return this.services.notes.notesHint(...args); }
  noteStats(view: NoteStatsView, limit: number) { return this.services.notes.noteStats(view, limit); }
  settleNoteInjection(record: SessionRecord, ok: boolean, turn?: NoteTurnSummary) {
    return this.services.notes.settleNoteInjection(record, ok, turn);
  }

  // 定时唤醒只恢复已有会话，绝不创建或更换绑定
  takeScheduleMigration(scope: ChatScope, peerId: string) {
    return this.services.schedules.takeScheduleMigration(scope, peerId);
  }
  getScheduleServiceForAudit() { return this.services.schedules.getScheduleServiceForAudit(); }
  probeSessionHealth(sessionId: string) { return this.services.schedules.probeSessionHealth(sessionId); }
  listPeerScheduleBindings() { return this.services.schedules.listPeerScheduleBindings(); }
  resolveScheduleAgent(sessionId: string, next: () => Promise<DshAgent>) {
    return this.services.schedules.resolveScheduleAgent(sessionId, next);
  }

  // 跑团切换、战斗子代理交接与收尾
  routeDndRecord(record: SessionRecord) { return this.services.dnd.routeDndRecord(record); }
  sendDndFollowup(record: SessionRecord, message: unknown, isStillValid?: () => boolean) {
    return this.services.dnd.sendDndFollowup(record, message, isStillValid);
  }
  waitForDndTransition(scope: ChatScope, peerId: string) {
    return this.services.dnd.waitForDndTransition(scope, peerId);
  }
  private ensureDndDiskRecoveredOnce(key: string) { return this.services.dnd.ensureDndDiskRecoveredOnce(key); }
  clearDndEndPreparing(sessionKey: string) { return this.services.dnd.clearDndEndPreparing(sessionKey); }
  startDndSession(...args: Parameters<SessionDnd['startDndSession']>) {
    return this.services.dnd.startDndSession(...args);
  }
  switchDndSession(...args: Parameters<SessionDnd['switchDndSession']>) {
    return this.services.dnd.switchDndSession(...args);
  }
  commitToolDndEnd(record: SessionRecord, options?: { summary?: string; isChild?: boolean }) {
    return this.services.dnd.commitToolDndEnd(record, options);
  }
  endDndSession(...args: Parameters<SessionDnd['endDndSession']>) {
    return this.services.dnd.endDndSession(...args);
  }
  syncDndTools(sessionKey: string) { return this.services.dnd.syncDndTools(sessionKey); }

  // 人设切换、跨会话交接和 /new
  recoverPersonaTransition(scope: ChatScope, peerId: string) {
    return this.services.personas.recoverPersonaTransition(scope, peerId);
  }
  waitForPersonaSwitch(scope: ChatScope, peerId: string) {
    return this.services.personas.waitForPersonaSwitch(scope, peerId);
  }
  getPersonaSwitchState(scope: ChatScope, peerId: string) {
    return this.services.personas.getPersonaSwitchState(scope, peerId);
  }
  canStartPersonaConsult(record: SessionRecord) { return this.services.personas.canStartPersonaConsult(record); }
  switchPersona(...args: Parameters<SessionPersonas['switchPersona']>) {
    return this.services.personas.switchPersona(...args);
  }
  startNewSession(scope: ChatScope, peerId: string, options: { handoff: boolean }) {
    return this.services.personas.startNewSession(scope, peerId, options);
  }

  // 手动压缩、回合结束和空闲压缩
  compact(scope: ChatScope, peerId: string) { return this.services.compression.compact(scope, peerId); }
  maybeAutoCompact(record: SessionRecord, turnSignal?: AbortSignal) {
    return this.services.compression.maybeAutoCompact(record, turnSignal);
  }
  getContextLockStatus(...args: Parameters<SessionCompaction['getContextLockStatus']>) {
    return this.services.compression.getContextLockStatus(...args);
  }
  checkIdleCompact(...args: Parameters<SessionCompaction['checkIdleCompact']>) {
    return this.services.compression.checkIdleCompact(...args);
  }
  private contextWindowOf(record: SessionRecord) { return this.services.compression.contextWindowOf(record); }

  // 会话附件与模型原生输入能力
  matchSticker(path: string) { return this.services.media.matchSticker(path); }
  createImageBlock(path: string, options?: { ignoreNativeFlag?: boolean; maxBytes?: number }) {
    return this.services.media.createImageBlock(path, options);
  }
  supportsImageInput(provider: string, model: string) {
    return this.services.media.supportsImageInput(provider, model);
  }
  nativeMediaLimits(provider: string, model: string, kind: 'audio' | 'video', signal?: AbortSignal) {
    return this.services.media.nativeMediaLimits(provider, model, kind, signal);
  }
  createNativeMediaBlock(...args: Parameters<SessionMedia['createNativeMediaBlock']>) {
    return this.services.media.createNativeMediaBlock(...args);
  }
}

function sessionEventsOf(record: SessionRecord | undefined): readonly SessionEventLike[] {
  return readSessionEvents(record?.agent?.session);
}
