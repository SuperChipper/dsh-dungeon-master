/**
 * 出站处理器 — dsh session/event → QQ 消息发送
 *
 * 采用路由器模式：OutboundRouter 持有会话级状态（文本缓冲、工具调用记录），
 * 事件解析归一化在 events.ts，路由按事件类型分发到私有方法。
 */
import type { SessionManager, SessionRecord } from '../session/index.ts';
import { resolveGroupTriggerPolicy, type ImQQBotConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { ARCHIVED_SESSION_NOTICE } from '../shared/session-notice.ts';
import { PERSONA_ASK } from '../session/persona-consult.ts';
import type { StickerStore } from '../media/sticker-store.ts';
import { resolveStickerPrefix } from '../features/persona-store.ts';
import { extractBracketToolCalls, extractPseudoStickerCalls, sanitizePseudoToolText } from '../media/pseudo-sticker-call.ts';
import { SEND_FILE_TOOL_NAME } from '../media/send-file-tool.ts';
import { stripCaptionEcho } from './caption-echo.ts';
import { dropTrailingPeriod, isBlankReply } from './text-guard.ts';
import { deliverMarkdown } from './markdown-delivery.ts';
import { OutboundBuffer, type QQBotSender } from './outbound-buffer.ts';
import { formatToolResult, type ToolsRegistryLike, type ToolResultData } from './tool-presenter.ts';
import { DND_TOOL_PREFIX } from '../dnd/dnd-tools.ts';
import { getEngagementTracker } from '../features/reply-desire.ts';
import { MediaReplyReviewBuffer, type ArmMediaReplyReview, type MediaReplyReviewState, type MediaReplyReviewer, type MediaReviewDecision } from '../features/media-reply-review.ts';
export type { ArmMediaReplyReview, MediaReplyReviewState, MediaReplyReviewer, MediaReviewDecision } from '../features/media-reply-review.ts';
import { isAutoSteerTurnEnd } from './turn-steer.ts';
import {
  parseEvent,
  extractTurnError,
  contextTokensOf,
  usageLogLine,
  type ChunkEvent,
  type MessageEvent,
  type ToolCallEvent,
  type ToolResultEvent,
  type TurnEndEvent,
  type TurnEndReason,
  type RawSessionEvent,
  type StreamDelta,
} from './events.ts';

export type { QQBotSender } from './outbound-buffer.ts';
export type { ToolsRegistryLike } from './tool-presenter.ts';
export { parseStreamFrame } from './events.ts';

/** 出站处理器签名（注册到 ctx.on('session/event')） */
export type OutboundHandler = (session: SessionLike, event: RawSessionEvent) => void;

export interface SilentCaptureResult {
  ok: boolean;
  text: string;
  error?: string;
}

export interface SilentCaptureChannel {
  armSilentCapture(sessionId: string): Promise<SilentCaptureResult>;
  clearSilentCapture(sessionId: string): void;
  isSilentCapturing(sessionId: string): boolean;
}

/** 出站事件入口集合：durable 事件 + 实时流式帧 */
export interface OutboundHandlers extends SilentCaptureChannel {
  /** 同一会话真正送达的配文，原生工具与 PTC 共用。 */
  recordSentCaption(sessionId: string, caption: string): void;
  /** Arm before the turn's first stream frame; already published QQ output cannot be retracted. */
  armMediaReview(sessionId: string, options: ArmMediaReplyReview): void;
  updateMediaReviewEvidence(sessionId: string, evidence: unknown): void;
  getMediaReviewState(sessionId: string): MediaReplyReviewState | undefined;
  /** Parent awaits this in agent/turn-stopping and steers only a returned correct decision. */
  reviewMediaReply(sessionId: string, reviewer: MediaReplyReviewer, timeoutMs?: number, signal?: AbortSignal): Promise<MediaReviewDecision | undefined>;
  /** Parent persists the snapshot before clearing it. Pending turns cannot be cleared. */
  clearMediaReview(sessionId: string): void;
  /** durable session 事件入口（注册到 ctx.on('session/event')） */
  routeSessionEvent(session: SessionLike, event: RawSessionEvent): void;
  /**
   * 实时流式帧入口（注册到 ctx.on('agent/assistant-stream', ..., { global: true })）。
   */
  routeStreamFrame(agentId: string, delta: StreamDelta): void;
}

/** dsh Session 简化类型 */
export interface SessionLike {
  header: { id: string };
}

/** 工具调用记录（tool/call 建立，tool/result 消费） */
interface ToolCallRecord {
  name: string;
  args: string;
}

/** 静默捕获会话状态（仅收集文本与结果，绝不向 QQ 群/私聊产生外发或副作用） */
interface SilentCaptureEntry {
  texts: string[];
  resolve: (result: SilentCaptureResult) => void;
}

/** 不展示给用户的轮次错误码（底层传输/网络错误，对用户无意义，且常被重试兜住） */
const SILENT_TURN_ERROR_CODES = new Set(['STREAM_CLOSED']);

/** 宿主对「正常结束但零内容」的回复给的错误码（@deepseek-ai/dsh-llm 的 EMPTY_RESPONSE_CODE） */
const EMPTY_RESPONSE_CODE = 'EMPTY_RESPONSE';

/**
 * 出站路由器：持有会话级状态，按事件类型分发到处理器
 */
class OutboundRouter {
  private readonly mediaReviews = new Map<string, MediaReplyReviewBuffer>();
  private readonly endedMediaReviews = new Set<string>();
  private readonly silentCaptures = new Map<string, SilentCaptureEntry>();
  /** clearSilentCapture 时若宿主仍在 running，继续拦截该残余轮次直至收到非 auto-steer turn/end 或新 turn/start */
  private readonly drainingSilentCaptures = new Set<string>();
  private readonly publishedTurns = new Set<string>();

  public armSilentCapture(sessionId: string): Promise<SilentCaptureResult> {
    if (this.silentCaptures.has(sessionId) || this.drainingSilentCaptures.has(sessionId)) {
      throw new Error('Silent capture already armed for session');
    }
    if (this.mediaReviews.has(sessionId) || this.buffers.has(sessionId) || this.publishedTurns.has(sessionId)) {
      throw new Error('Silent capture cannot be armed during an active outbound turn');
    }
    return new Promise<SilentCaptureResult>((resolve) => {
      this.silentCaptures.set(sessionId, { texts: [], resolve });
    });
  }

  public clearSilentCapture(sessionId: string): void {
    const capture = this.silentCaptures.get(sessionId);
    if (capture === undefined) return;
    this.silentCaptures.delete(sessionId);
    this.streamAttempts.delete(sessionId);
    const pending = this.buffers.get(sessionId);
    pending?.cancel();
    this.buffers.delete(sessionId);
    if (this.manager.findBySessionId(sessionId)?.agent?.status === 'running') {
      this.drainingSilentCaptures.add(sessionId);
    }
    capture.resolve({
      ok: false,
      text: capture.texts.join('\n').trim(),
      error: 'CAPTURE_CLEARED',
    });
  }

  public isSilentCapturing(sessionId: string): boolean {
    return this.silentCaptures.has(sessionId) || this.drainingSilentCaptures.has(sessionId);
  }

  public armMediaReview(sessionId: string, options: ArmMediaReplyReview): void {
    if (this.isSilentCapturing(sessionId)) throw new Error('Silent capture is active for session');
    if (this.mediaReviews.has(sessionId)) throw new Error('Media review already armed; persist and clear previous state first');
    if (this.buffers.has(sessionId) || this.publishedTurns.has(sessionId)) throw new Error('Media review must be armed before assistant output');
    this.mediaReviews.set(sessionId, new MediaReplyReviewBuffer(sessionId, options));
  }

  public updateMediaReviewEvidence(sessionId: string, evidence: unknown): void {
    const review = this.mediaReviews.get(sessionId);
    if (review === undefined || this.endedMediaReviews.has(sessionId)) throw new Error('No active media review');
    review.updateEvidence(evidence);
  }

  public getMediaReviewState(sessionId: string): MediaReplyReviewState | undefined {
    return this.mediaReviews.get(sessionId)?.snapshot();
  }

  public reviewMediaReply(sessionId: string, reviewer: MediaReplyReviewer, timeoutMs?: number, signal?: AbortSignal): Promise<MediaReviewDecision | undefined> {
    return this.mediaReviews.get(sessionId)?.review(reviewer, timeoutMs, signal) ?? Promise.resolve(undefined);
  }

  public clearMediaReview(sessionId: string): void {
    if (this.mediaReviews.has(sessionId) && !this.endedMediaReviews.has(sessionId)) throw new Error('Media review turn is still active');
    this.mediaReviews.delete(sessionId);
    this.endedMediaReviews.delete(sessionId);
  }

  private readonly buffers = new Map<string, OutboundBuffer>();
  private readonly toolCalls = new Map<string, ToolCallRecord>();
  /** 每会话当前流式 attemptId：LLM 重试会发布新 attempt，用于 reset 与迟到帧过滤 */
  private readonly streamAttempts = new Map<string, string>();
  /** 每会话本轮已随 qqbot_send_file 发出的 caption（用于过滤复读），turn/end 清空 */
  private readonly captions = new Map<string, string[]>();
  /** 每会话本轮已发出的可见正文片段，turn/end 汇总给笔记相关性打分 */
  private readonly turnReplies = new Map<string, string[]>();
  /** 每会话本轮调用过的工具名（按顺序去重），turn/end 汇总给笔记相关性打分 */
  private readonly turnTools = new Map<string, string[]>();
  private readonly manager: SessionManager;
  private readonly bot: QQBotSender;
  private readonly config: ImQQBotConfig;
  private readonly logger: Logger;
  private readonly toolsRegistry: ToolsRegistryLike | undefined;
  private readonly stickerStore: StickerStore | undefined;

  public constructor(
    manager: SessionManager,
    bot: QQBotSender,
    config: ImQQBotConfig,
    logger: Logger,
    toolsRegistry: ToolsRegistryLike | undefined,
    stickerStore?: StickerStore,
  ) {
    this.manager = manager;
    this.bot = bot;
    this.config = config;
    this.logger = logger;
    this.toolsRegistry = toolsRegistry;
    this.stickerStore = stickerStore;
  }

  /** 事件分发入口 */
  public route(session: SessionLike, raw: RawSessionEvent): void {
    const record = this.manager.findBySessionId(session.header.id);
    if (record === undefined) return;
    if (raw.type === 'turn/start') {
      this.drainingSilentCaptures.delete(session.header.id);
    }
    const silentCapturing = this.isSilentCapturing(session.header.id);
    const steerAborted = raw.type === 'assistant/message'
      && this.manager.turnSteer?.isSteerAborted(session.header.id) === true;
    if (!silentCapturing) {
      this.manager.turnSteer?.onSessionEvent(session.header.id, raw);
    }
    const recoveringCombat = this.manager.combatAgents?.observe(record, raw) === true;

    const event = parseEvent(raw);
    if (event === undefined) return;

    switch (event.type) {
      case 'assistant/chunk':
        this.onChunk(session.header.id, record, event);
        break;
      case 'assistant/message':
        this.onMessage(session.header.id, record, event, steerAborted);
        break;
      case 'tool/call':
        this.onToolCall(session.header.id, event);
        break;
      case 'tool/result':
        this.onToolResult(session.header.id, record, event);
        break;
      case 'turn/end':
        this.onTurnEnd(session.header.id, record, event, recoveringCombat);
        break;
    }
  }

  /** durable assistant/chunk 事件的流式增量（历史格式兼容保留，当前宿主不再生产该事件） */
  private onChunk(sessionId: string, record: SessionRecord, event: ChunkEvent): void {
    if (this.isSilentCapturing(sessionId)) return;
    this.appendChunk(sessionId, record, event.text);
  }

  /**
   * 实时流式帧入口（瞬态 agent/assistant-stream 事件）。
   *
   * attempt 语义：start 帧即新内容起点，无条件重置 buffer——清空旧 attempt 的
   * 累积文本但保留流式会话（QQ 流式 update 是全量替换，用户看到同一条消息被
   * 新内容重写）。不用 attemptId 对比判断"新 attempt"：agent replacement 后
   * attempt 计数重启、attemptId 可能与旧 agent 重叠（官方按 frame revision 的
   * gap 检测处理同一问题）。迟到帧（attemptId 不匹配）仍直接丢弃，防止旧
   * attempt 的尾巴混进新内容。
   */
  public routeStreamFrame(agentId: string, delta: StreamDelta): void {
    if (this.isSilentCapturing(agentId)) return;
    if (delta.kind === 'attempt-start') {
      this.manager.turnSteer?.onStreamStart(agentId);
      this.streamAttempts.set(agentId, delta.attemptId);
      this.buffers.get(agentId)?.reset();
      return;
    }

    // text-delta：首帧未见 start 时自愈记录，迟到帧丢弃
    const current = this.streamAttempts.get(agentId);
    if (current === undefined) {
      this.streamAttempts.set(agentId, delta.attemptId);
    } else if (current !== delta.attemptId) {
      return;
    }

    const record = this.manager.findBySessionId(agentId);
    if (record === undefined) return;
    this.appendChunk(agentId, record, delta.text);
  }

  /** 获取或创建会话 buffer 并追加增量 */
  private appendChunk(sessionId: string, record: SessionRecord, text: string): void {
    if (!this.mediaReviews.has(sessionId)) this.publishedTurns.add(sessionId);
    let buffer = this.buffers.get(sessionId);
    if (buffer === undefined) {
      // 持有本轮 caption 列表的引用：flush 可能晚于 turn/end 清理才执行
      const captions = this.captionsOf(sessionId);
      buffer = new OutboundBuffer(
        record,
        this.bot,
        this.config.textChunkLimit,
        this.logger,
        !this.mediaReviews.has(sessionId) && this.shouldStream(record),
        (raw) => this.casualTone(record, this.salvage(record, raw, captions)),
        (raw) => stripCaptionEcho(sanitizePseudoToolText(raw), captions),
        (unsent) => this.markUnsent(record, unsent),
      );
      this.buffers.set(sessionId, buffer);
    }
    buffer.append(text);
  }

  /** 是否启用流式：配置开启 + c2c + 有 msgId（群聊不支持流式） */
  private shouldStream(record: SessionRecord): boolean {
    return this.config.streaming
      && record.voiceReplySentAt === undefined
      && record.replyTarget.scope === 'c2c'
      && !!record.replyTarget.msgId;
  }

  /** 完整 assistant 消息：有流式 buffer 则 flush，否则直接发送文本块 */
  private onMessage(sessionId: string, record: SessionRecord, event: MessageEvent, steerAborted = false): void {
    if (event.usage !== undefined) this.logger.info(usageLogLine(record.sessionKey, event.usage, event.content));

    // 记下当前上下文大小，供 turn 结束后判断是否自动压缩（旧 sessionId 的迟到事件不算）
    if (event.usage !== undefined && record.sessionId === sessionId) {
      record.contextTokens = contextTokensOf(event.usage);
    }

    const capture = this.silentCaptures.get(sessionId);
    if (capture !== undefined || this.drainingSilentCaptures.has(sessionId)) {
      if (event.interrupted) return;
      if (capture === undefined) return;
      const hasToolCall = event.content.some((b) => b.type === 'tool-call');
      const text = event.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('\n');
      if (hasToolCall && text.trimStart().startsWith('💭')) return;
      const cleaned = sanitizePseudoToolText(text).trim();
      if (cleaned) capture.texts.push(cleaned);
      return;
    }

    // 短时自动 steer 打断当前思考产生的半截消息不对外发送，留待合入补充消息后的下一轮统一回复
    if (event.interrupted && steerAborted) {
      const buf = this.buffers.get(sessionId);
      if (buf !== undefined && !buf.abortOrResetForSteer()) {
        this.buffers.delete(sessionId);
      }
      return;
    }

    const hasToolCall = event.content.some((b) => b.type === 'tool-call');
    const review = this.mediaReviews.get(sessionId);
    if (review !== undefined && !this.endedMediaReviews.has(sessionId)) {
      // Durable content is authoritative: transient frames may be missing or truncated.
      const text = event.content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n');
      this.buffers.get(sessionId)?.cancel();
      this.buffers.delete(sessionId);
      if (!(hasToolCall && text.trimStart().startsWith('💭'))) review.append(text);
      this.noteSkippedCalls(record, event.content);
      return;
    }
    this.publishedTurns.add(sessionId);
    this.noteSkippedCalls(record, event.content);
    const buffer = this.buffers.get(sessionId);
    if (buffer !== undefined && buffer.text.trim()) {
      // 调工具同一跳若模型以 💭 开头，整段都是上游漏进 content 的调工具前思考，直接丢弃
      if (hasToolCall && buffer.text.trimStart().startsWith('💭')) {
        buffer.cancel();
        this.buffers.delete(sessionId);
        return;
      }
      this.recordTurnReply(sessionId, buffer.text);
      void buffer.flush();
      this.buffers.delete(sessionId);
      return;
    }

    const textParts: string[] = [];
    for (const block of event.content) {
      if (block.type === 'text' && block.text) textParts.push(block.text);
    }
    const fullText = textParts.join('\n');
    if (!fullText.trim()) return;
    if (hasToolCall && fullText.trimStart().startsWith('💭')) {
      this.buffers.delete(sessionId);
      return;
    }
    this.recordTurnReply(sessionId, fullText);

    void this.send(record, fullText, 'sendMarkdown', this.captionsOf(sessionId));
    this.buffers.delete(sessionId);
  }

  /** 正文里写成 `[::tool::]{…}` 的调用不会执行；记下工具名，下一条用户消息时告诉模型 */
  private noteSkippedCalls(record: SessionRecord, content: MessageEvent['content']): void {
    const text = content.filter((b) => b.type === 'text').map((b) => (b as { text?: string }).text ?? '').join('\n');
    if (!text.includes('[::')) return;
    const { names } = extractBracketToolCalls(text.replace(/^\s*💭/, ''));
    if (names.length === 0) return;
    this.manager.addSkippedCalls(record.sessionKey, names);
    this.logger.warn(`im-qqbot: 模型把工具调用写成了正文文字，未执行: ${names.join(', ')} session=${record.sessionKey}`);
  }

  /** 记录本轮实际产出的可见正文（去伪工具块与配文复读），供 turn/end 笔记打分使用 */
  private recordTurnReply(sessionId: string, rawText: string): void {
    const cleaned = stripCaptionEcho(sanitizePseudoToolText(rawText), this.captions.get(sessionId) ?? []).trim();
    if (!cleaned || isBlankReply(cleaned)) return;
    let list = this.turnReplies.get(sessionId);
    if (list === undefined) {
      list = [];
      this.turnReplies.set(sessionId, list);
    }
    list.push(cleaned);
  }

  /** 取本轮 caption 列表（不存在则创建；同一轮内始终是同一个数组） */
  private captionsOf(sessionId: string): string[] {
    let list = this.captions.get(sessionId);
    if (list === undefined) {
      list = [];
      this.captions.set(sessionId, list);
    }
    return list;
  }

  public recordSentCaption(sessionId: string, caption: string): void {
    if (this.isSilentCapturing(sessionId)) return;
    const captions = this.captionsOf(sessionId);
    if (!captions.includes(caption)) captions.push(caption);
    this.recordTool(sessionId, SEND_FILE_TOOL_NAME);
  }

  private recordTool(sessionId: string, name: string): void {
    const tools = this.turnTools.get(sessionId) ?? [];
    if (!tools.includes(name)) tools.push(name);
    this.turnTools.set(sessionId, tools);
  }

  /** 工具调用：仅记录，不发送（避免刷屏，等待结果） */
  private onToolCall(sessionId: string, event: ToolCallEvent): void {
    if (this.isSilentCapturing(sessionId)) return;
    this.toolCalls.set(event.callId, { name: event.name, args: event.arguments });
    if (event.name) this.recordTool(sessionId, event.name);
  }

  /** 工具结果：错误始终发送，成功结果按开关 */
  private onToolResult(sessionId: string, record: SessionRecord, event: ToolResultEvent): void {
    if (this.isSilentCapturing(sessionId)) return;
    const call = this.toolCalls.get(event.callId);
    this.toolCalls.delete(event.callId);
    if (call === undefined) return;
    // 内部回信只返回给发起 Agent，由它决定如何回答，不能当作调试详情直接发到 QQ。
    if (this.manager.personaConsult?.consumePrivateResult(record.agent, event.callId) || call.name === PERSONA_ASK) return;

    const failed = event.error !== undefined || event.isError;

    if (!failed && !this.config.showToolResults) return;
    // 跑团工具结果里有 DC、怪物数值和 DM 笔记：无论开关都不发到聊天里
    if (call.name.startsWith(DND_TOOL_PREFIX)) return;
    // 群聊不刷工具报错：模型通常会自己换路子（如 web_fetch 被拦后改用 web_search），
    // 报错原文对群友只是噪音；私聊照常展示便于主人排查，开了 showToolResults 时群聊也展示。
    if (failed && record.replyTarget.scope === 'group' && !this.config.showToolResults) {
      this.logger.info(`im-qqbot: 群聊工具报错未展示 tool=${call.name} code=${event.error?.code ?? 'isError'}`);
      return;
    }

    const text = formatToolResult(
      call.name,
      call.args,
      event.raw as unknown as ToolResultData,
      this.toolsRegistry,
      record.agent,
    );
    if (!text) return;

    void this.send(record, text, 'sendToolResult');
  }

  /** 轮次结束：清理 buffer 与 attempt 跟踪状态，异常结束时告知用户 */
  private onTurnEnd(sessionId: string, record: SessionRecord, event: TurnEndEvent, recoveringCombat = false): void {
    if (isAutoSteerTurnEnd(event.reason)) {
      if (this.isSilentCapturing(sessionId)) {
        this.streamAttempts.delete(sessionId);
        this.logger.debug(`im-qqbot: turn/end (auto-steer, silent-capture) sessionId=${sessionId}`);
        return;
      }
      const buf = this.buffers.get(sessionId);
      if (buf !== undefined && !buf.abortOrResetForSteer()) {
        this.buffers.delete(sessionId);
      }
      this.streamAttempts.delete(sessionId);
      this.logger.debug(`im-qqbot: turn/end (auto-steer) sessionId=${sessionId}`);
      return;
    }

    if (this.drainingSilentCaptures.delete(sessionId)) {
      this.streamAttempts.delete(sessionId);
      const pending = this.buffers.get(sessionId);
      pending?.cancel();
      this.buffers.delete(sessionId);
      this.logger.debug(`im-qqbot: turn/end (draining silent-capture) sessionId=${sessionId}`);
      return;
    }

    const capture = this.silentCaptures.get(sessionId);
    if (capture !== undefined) {
      this.silentCaptures.delete(sessionId);
      this.streamAttempts.delete(sessionId);
      const pending = this.buffers.get(sessionId);
      pending?.cancel();
      this.buffers.delete(sessionId);
      const text = capture.texts.join('\n').trim();
      const error = extractSilentCaptureError(event.reason);
      if (error !== undefined) {
        capture.resolve({ ok: false, text, error });
      } else {
        capture.resolve({ ok: true, text });
      }
      this.logger.debug(`im-qqbot: turn/end (silent-capture) sessionId=${sessionId}`);
      return;
    }

    const review = this.mediaReviews.get(sessionId);
    if (review !== undefined && !this.endedMediaReviews.has(sessionId)) {
      const pending = this.buffers.get(sessionId);
      if (pending?.text.trim()) review.append(pending.text);
      pending?.cancel();
      this.buffers.delete(sessionId);
      this.endedMediaReviews.add(sessionId);
      // Capture the target now: a later inbound turn can mutate record.replyTarget.
      const deliveryRecord = { ...record, replyTarget: { ...record.replyTarget } };
      for (const text of review.finish()) {
        this.recordTurnReply(sessionId, text);
        void this.send(deliveryRecord, text, 'sendMarkdown', this.captionsOf(sessionId));
      }
    }
    this.publishedTurns.delete(sessionId);
    const buffer = this.buffers.get(sessionId);
    if (buffer !== undefined) {
      if (buffer.text.trim()) {
        this.recordTurnReply(sessionId, buffer.text);
        void buffer.flush();
      } else {
        buffer.cancel();
      }
      this.buffers.delete(sessionId);
    }
    this.streamAttempts.delete(sessionId);
    const sentCaptions = this.captions.get(sessionId) ?? [];
    const captionSent = sentCaptions.length > 0;
    this.captions.delete(sessionId);
    const replies = this.turnReplies.get(sessionId) ?? [];
    this.turnReplies.delete(sessionId);
    const toolsUsed = this.turnTools.get(sessionId) ?? [];
    this.turnTools.delete(sessionId);
    if (record.sessionId === sessionId) delete record.voiceReplySentAt;

    // 对话窗口从回复结束时起算（回复慢时不至于还没说完窗口就过期）
    const rd = this.config.replyDesire;
    if (record.scope === 'group' && rd !== undefined && resolveGroupTriggerPolicy(this.config).replyDesireEnabled) {
      getEngagementTracker().touch(record.peerId, Date.now(), rd.engagedMs);
    }

    const failure = extractTurnError(event.reason);
    // 归档门禁拒绝的回合没有 user/message 归属，只有 blocked 一条线索：
    // 这里再看一次归档集合，把"什么都没发生"变成一句可操作的话。
    const archived = failure?.code === 'TURN_BLOCKED' && this.sessionArchived(sessionId);
    // 带配文的图已经发出去了，模型没话要补才交了白卷：对群里和笔记结算来说这一轮都是正常结束的
    const saidItInCaption = failure?.code === EMPTY_RESPONSE_CODE && captionSent;
    const ok = failure === undefined || saidItInCaption;
    const replySummary = [
      ...sentCaptions.map((c) => `[配文] ${c.trim()}`),
      ...replies,
    ].join('\n').trim();
    if (record.sessionId !== sessionId) {
      this.logger.debug(`im-qqbot: retired turn does not settle current note recall sessionId=${sessionId}`);
    } else if (ok && (replySummary !== '' || toolsUsed.length > 0)) {
      this.manager.settleNoteInjection(record, true, {
        ...(replySummary !== '' ? { reply: replySummary } : {}),
        ...(toolsUsed.length > 0 ? { toolsUsed } : {}),
      });
    } else {
      this.manager.settleNoteInjection(record, ok);
    }
    if (saidItInCaption) this.logger.info(`im-qqbot: 配文已发出后的空回复，不报错 sessionId=${sessionId}`);
    if (failure !== undefined && !saidItInCaption && !recoveringCombat && !SILENT_TURN_ERROR_CODES.has(failure.code)) {
      void this.send(record, turnFailureNotice(failure, archived), 'sendTurnEndError');
    }

    this.logger.debug(`im-qqbot: turn/end sessionId=${sessionId}`);
  }

  /** 会话是否已归档；管理层未提供该能力时按未归档处理 */
  private sessionArchived(sessionId: string): boolean {
    return this.manager.isSessionArchived?.(sessionId) === true;
  }

  /**
   * 兜底：剥离模型误写的 <qqbot_save_sticker> / <qqbot_send_file> 文本块，并补执行收藏；
   * 再去掉对本轮已发 caption 的复读。
   */
  private salvage(record: SessionRecord, text: string, captions: readonly string[] = []): string {
    const { calls } = extractPseudoStickerCalls(text);
    const visible = stripCaptionEcho(sanitizePseudoToolText(text), captions);
    for (const call of calls) {
      if (this.stickerStore === undefined) {
        this.logger.warn('im-qqbot: 收到伪 qqbot_save_sticker 文本，但表情收藏未启用，已忽略');
        continue;
      }
      try {
        const personas = this.manager.personaStore;
        const persona = personas?.current?.(record.peerId, record.scope) ?? personas?.defaultPersona?.(record.scope);
        const result = this.stickerStore.save({
          stickerPrefix: resolveStickerPrefix(persona),
          source: call.image,
          emotion: call.emotion,
          ...(call.look !== undefined ? { look: call.look } : {}),
          ...(call.note !== undefined ? { note: call.note } : {}),
          ...(call.file !== undefined ? { file: call.file } : {}),
        });
        this.logger.info(
          result.saved
            ? `im-qqbot: 从文本伪调用补存表情 ${result.file}（情绪「${result.emotion}」）`
            : `im-qqbot: 文本伪调用命中重复表情 ${result.file}`,
        );
      } catch (err) {
        this.logger.warn(
          `im-qqbot: 文本伪调用补存表情失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return visible;
  }

  /** 群聊里模型自己说的短句去掉句末「。」 */
  private casualTone(record: SessionRecord, text: string): string {
    return record.scope === 'group' ? dropTrailingPeriod(text) : text;
  }

  /** 统一发送：切分 + 逐 chunk 发送 + 错误记录 */
  private async send(record: SessionRecord, text: string, tag: string, captions: readonly string[] = []): Promise<void> {
    const salvaged = this.salvage(record, text, captions);
    // 工具结果、报错是系统文字，不改
    const visible = tag === 'sendMarkdown' ? this.casualTone(record, salvaged) : salvaged;
    if (!visible.trim() || isBlankReply(visible)) {
      if (visible.trim()) this.logger.debug(`im-qqbot: 只有标点的空回复，丢弃: ${JSON.stringify(visible)}`);
      return;
    }
    const target = record.replyTarget;
    const failure = await deliverMarkdown(visible, this.config.textChunkLimit, (chunk) => this.bot.sendMarkdown(target, chunk));
    if (failure) {
      const { error, unsent } = failure;
      this.logger.error(`im-qqbot: ${tag} failed: ${error instanceof Error ? error.message : String(error)}`);
      this.markUnsent(record, unsent);
    }
  }

  /** 群主动消息无权限/被动窗口过期时，内容不能丢：等用户下次说话时注入提示补发 */
  private markUnsent(record: SessionRecord, text: string): void {
    this.manager.addUnsent(record.sessionKey, text);
    this.logger.warn(`im-qqbot: 消息未送达，已挂起到下一次用户消息 session=${record.sessionKey}`);
  }
}

/**
 * 回合失败的用户可见文案。
 *
 * `blocked` 只有归档门禁这一条成因是确定的，其余仍按通用"未处理成功"表述，
 * 避免把别的 pre-step 拒绝误说成归档。
 */
function turnFailureNotice(failure: { code: string; message: string }, archived: boolean): string {
  if (failure.code === 'TURN_BLOCKED') {
    return archived
      ? ARCHIVED_SESSION_NOTICE
      : '⚠️ 这一轮没有处理成功，请重新发一次。\n'
        + '如果一直这样，可以在 DSH 里查看这条对话的状态。';
  }
  return `⚠️ 本轮异常结束\n\`${failure.code}\`: ${failure.message}`;
}

/** 提取静默捕获轮次结束时的失败描述（兼容 error 与非 auto-steer 的 aborted/cancelled/failed） */
function extractSilentCaptureError(reason: TurnEndReason): string | undefined {
  const failure = extractTurnError(reason);
  if (failure !== undefined) {
    return `${failure.code}: ${failure.message}`;
  }
  if (reason.kind === 'aborted' || reason.kind === 'cancelled' || reason.kind === 'failed') {
    const nested = reason.reason;
    const detail = reason.error?.message
      ?? reason.failure?.message
      ?? reason.message
      ?? (typeof nested?.reason === 'string' && nested.reason ? nested.reason : undefined)
      ?? (typeof nested?.kind === 'string' && nested.kind ? nested.kind : undefined);
    const code = reason.error?.code ?? reason.failure?.code ?? reason.code ?? reason.kind.toUpperCase();
    return detail ? `${code}: ${detail}` : code;
  }
  return undefined;
}

/**
 * 创建出站事件处理器
 *
 * 返回 durable 事件与实时流式帧两个入口，分别注册到
 * ctx.on('session/event') 与 ctx.on('agent/assistant-stream', ..., { global: true })。
 * toolsRegistry 用于工具结果的结构化展示。
 */
export function createOutboundHandler(
  manager: SessionManager,
  bot: QQBotSender,
  config: ImQQBotConfig,
  logger: Logger,
  toolsRegistry?: ToolsRegistryLike,
  stickerStore?: StickerStore,
): OutboundHandlers {
  const router = new OutboundRouter(manager, bot, config, logger, toolsRegistry, stickerStore);
  return {
    recordSentCaption: (sessionId, caption) => router.recordSentCaption(sessionId, caption),
    armSilentCapture: (sessionId) => router.armSilentCapture(sessionId),
    clearSilentCapture: (sessionId) => router.clearSilentCapture(sessionId),
    isSilentCapturing: (sessionId) => router.isSilentCapturing(sessionId),
    armMediaReview: (sessionId, options) => router.armMediaReview(sessionId, options),
    updateMediaReviewEvidence: (sessionId, evidence) => router.updateMediaReviewEvidence(sessionId, evidence),
    getMediaReviewState: (sessionId) => router.getMediaReviewState(sessionId),
    reviewMediaReply: (sessionId, reviewer, timeoutMs, signal) => router.reviewMediaReply(sessionId, reviewer, timeoutMs, signal),
    clearMediaReview: (sessionId) => router.clearMediaReview(sessionId),
    routeSessionEvent: (session, event) => router.route(session, event),
    routeStreamFrame: (agentId, delta) => router.routeStreamFrame(agentId, delta),
  };
}
