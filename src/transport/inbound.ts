import { inboundOperations } from '../notes/operation-recall.ts';
/**
 * 入站处理器 — 经 SDK 中间件链处理后的消息 → dsh Agent followup
 *
 * 内容组装逻辑：
 * - Layer 1: userContent（文本 + 语音转录）
 * - Layer 2: quotePart（引用消息块）
 * - Layer 3: userMessage（带发送者标签）
 * - Layer 4: dynamicCtx（媒体元数据）
 * - Layer 5: agentBody（history + base 拼合）
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { readFile, stat } from 'node:fs/promises';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { classifySessionError } from '../session/errors.ts';
import type { SessionManager } from '../session/index.ts';
import { ARCHIVED_SESSION_NOTICE, SESSION_BUSY_NOTICE } from '../shared/session-notice.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { ChatScope, Logger, ProcessedAttachment, QuotedAttachment, RawAttachment, ReplyTarget } from '../types.ts';
import {
  classifyContentType,
  isVoiceContentType,
  type DownloadedFile,
  type MediaKind,
} from './attachment.ts';
import { clearGroupHistory } from '../features/history-store.ts';
import {
  isBotMemoryEntry,
  latestGroupMessageId,
  readGroupMessagesAfter,
  readHistoryCursor,
  writeHistoryCursor,
  type GroupMemoryEntry,
} from '../features/group-memory.ts';
import { historyFileContext, historyFileRef } from '../media/history-files.ts';
import {
  downloadRecentHistoryImages,
  historyImageTag,
  numberHistoryImages,
  type HistoryImage,
} from '../media/history-images.ts';
import { createForwardTagger, extractForwardImages, type ForwardImage, type TaggedForwardImage } from '../media/forward-images.ts';
import { registerMediaRef, shortenQqMediaUrls } from '../media/media-ref-store.ts';
import { ASR_OFFLINE_HINT } from '../media/asr.ts';
import { nativeMediaKindForPath, type NativeMediaLimits } from '../media/native-media.ts';
import { buildGifSheetNote, countGifFrames, isGifBytes, makeGifSheet, type GifSheet } from '../media/gif-sheet.ts';
import { formatMessageTime, makeSenderLabeler, MENTION_MARK, quoteHeader, type SenderLabeler } from '../features/message-format.ts';
import { SELF_SENDER_ID } from './self-sent.ts';
import { QUOTE_MISSING_NOTE, renderChatRecord, splitQuote } from '../features/chat-record.ts';
import { getSenderAliases } from '../features/sender-alias.ts';
import { isSelfMention, rememberSelfMentions, renderInboundMentions } from '../features/member-mention.ts';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { runInboundTurn } from './agent-turn.ts';
import { getTurnSlot, isSteeredContext } from './turn-steer.ts';
import type { QqLearnTextRange } from '../features/learn-inbox.ts';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'qqbot-learn-input': { kind: 'user'; qqbotLearnText: QqLearnTextRange };
  }
}

// ── 类型定义 ──

interface ProcessedMessage {
  rawEventType: string;
  kind: 'c2c' | 'group';
  senderId: string;
  senderName?: string;
  content: string;
  messageId: string;
  timestamp: string;
  groupOpenid?: string;
  msgType?: number;
  attachments?: RawAttachment[];
  [key: string]: unknown;
}

interface ResolvedQuote {
  text?: string;
  entry?: { senderId?: string; senderName?: string; content?: string };
  attachments?: QuotedAttachment[];
}

type HistoryEntry = GroupMemoryEntry;

interface MentionState {
  wasMentioned?: boolean;
  implicit?: boolean;
}

interface MergedQuoteEntry {
  quote: ResolvedQuote;
  senderId: string;
  senderName?: string;
}

interface MiddlewareState {
  quote?: ResolvedQuote;
  /** 多条排队消息携带不同引用时按顺序保留的全部引用（见 mergeWithSenders） */
  mergedQuotes?: MergedQuoteEntry[];
  history?: HistoryEntry[];
  historyFileHint?: string;
  isGroupCommand?: (content: string) => boolean;
  envelope?: string;
  mention?: MentionState;
  processedAttachments?: ProcessedAttachment[];
  downloadedFiles?: DownloadedFile[];
  downloadedQuoteFiles?: DownloadedFile[];
  /** 合并转发（聊天记录）里的图片（attachmentProcessor 已下载） */
  forwardImages?: ForwardImage[];
  /** concurrencyGuard 合并多条消息时的全部发送者（见 mergeWithSenders） */
  mergedSenders?: string[];
  /** concurrencyGuard 合并多条消息时的全部 messageId，用于去重群历史与推进游标 */
  mergedMessageIds?: string[];
  /** mergeWithSenders 已经给每行加了发送者标签和 (@you)，组装时不再整体加 */
  senderTagged?: boolean;
  [key: string]: unknown;
}

function stateQuotesOf(state: Pick<MiddlewareState, 'quote' | 'mergedQuotes'>): ResolvedQuote[] {
  if (state.mergedQuotes && state.mergedQuotes.length > 0) {
    return state.mergedQuotes.map((item) => item.quote);
  }
  return state.quote !== undefined ? [state.quote] : [];
}

// ── 主处理函数 ──

/**
 * 入站失败时的用户可见提示。
 *
 * 归档与占用都要说清"消息没有处理"并给出下一步；其余失败原因未知，
 * 只说没成功、请重发，不把内部错误文本抛给用户。
 */
export function sessionFailureReply(err: unknown): string {
  switch (classifySessionError(err)) {
    case 'session-archived':
      return ARCHIVED_SESSION_NOTICE;
    case 'session-busy':
      return SESSION_BUSY_NOTICE;
    default:
      return '⚠️ 这条消息没有处理成功，请稍后再发一次。\n'
        + '如果一直这样，可以在 DSH 里看看服务是否正常。';
  }
}

/**
 * 处理 QQ 入站消息（已经过 SDK 中间件链）
 */
export async function handleInbound(
  ctx: MiddlewareContext,
  manager: SessionManager,
  config: ImQQBotConfig,
  logger: Logger,
): Promise<void> {
  if (ctx.signal.aborted) return;
  const msg = ctx.message as unknown as ProcessedMessage;
  const mwState = ctx.state as MiddlewareState;
  const { bot } = ctx;

  const scope: ChatScope = msg.kind === 'group' ? 'group' : 'c2c';
  const peerId = scope === 'group' ? (msg.groupOpenid ?? msg.senderId) : msg.senderId;

  const replyTarget: ReplyTarget = {
    scope,
    targetId: peerId,
    msgId: msg.messageId,
    receivedAt: Date.now(),
  };

  await manager.waitForPersonaSwitch?.(scope, peerId);
  await manager.waitForDndTransition?.(scope, peerId);
  // ── 群历史：被 @/随机触发时读持久化群记忆，并按需下载最近几张历史图片 ──
  // 只注入上次注入之后的新消息：更早的已经在会话历史里了，重复注入只会让上下文越滚越大。
  // /new 会接续已读水位；没有适用游标时才回退到最近 N 条。
  const isGroupTrigger = scope === 'group'
    && ((mwState.mention?.wasMentioned ?? false) || (mwState.mention?.implicit ?? false));
  const historySessionId = isGroupTrigger ? manager.sessionIdFor(scope, peerId) : undefined;
  const cursor = isGroupTrigger ? readHistoryCursor(config.appId, peerId) : undefined;
  const cursorMessageId = cursor !== undefined && cursor.sessionId === historySessionId
    ? cursor.messageId
    : undefined;
  const excludedMessageIds = [msg.messageId, ...(mwState.mergedMessageIds ?? [])]
    .filter((id): id is string => typeof id === 'string' && id !== '');
  const includeHistory = (entry: HistoryEntry): boolean =>
    isBotMemoryEntry(entry) || mwState.isGroupCommand?.(entry.content ?? '') !== true;
  const history: HistoryEntry[] | undefined = isGroupTrigger
    ? readGroupMessagesAfter(config.appId, peerId, config.historyLimit, cursorMessageId, excludedMessageIds, {
      includeSelf: cursorMessageId === undefined,
      includeEntry: includeHistory,
    })
    : mwState.history?.filter(includeHistory);
  const historyImages = isGroupTrigger ? numberHistoryImages(history ?? []) : [];
  if (historyImages.length > 0) {
    try {
      await downloadRecentHistoryImages(historyImages, config.media, logger);
    } catch (err) {
      logger.warn(`im-qqbot: 历史图片下载失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ── 合并转发里的图片：附件行改写成 [图片#n: 路径]，编号接在历史图片后面 ──
  const forward = createForwardTagger(mwState.forwardImages, historyImages.length);
  const bodyMsg: ProcessedMessage = { ...msg, content: renderChatRecord(forward.rewrite(msg.content ?? '')) };
  const rewriteQuote = (quote: ResolvedQuote): ResolvedQuote => {
    const raw = quote.text || quote.entry?.content;
    return raw ? { ...quote, text: forward.rewrite(raw) } : quote;
  };
  const bodyState: MiddlewareState = {
    ...mwState,
    ...(mwState.quote !== undefined ? { quote: rewriteQuote(mwState.quote) } : {}),
    ...(mwState.mergedQuotes !== undefined
      ? { mergedQuotes: mwState.mergedQuotes.map((item) => ({ ...item, quote: rewriteQuote(item.quote) })) }
      : {}),
  };
  const forwardImages = forward.tagged;
  const quoteText = mwState.quote?.text || mwState.quote?.entry?.content;
  // 「仅 @ + 上下文」模式目前只见过渲染后的文本，留一份原始事件用来核对拆分对不对
  if (quoteText && splitQuote(quoteText).context !== undefined) {
    const elements = JSON.stringify((msg as { msgElements?: unknown }).msgElements ?? null).replace(/https?:[^"\s]+/g, '<url>');
    logger.info(`quote-context: group=${peerId} ref=${(msg as { refMsgIdx?: string }).refMsgIdx ?? ''} entry=${mwState.quote?.entry !== undefined} elements=${elements.slice(0, 1500)}`);
  }

  // ── 组装 agentBody（下载结果经 mwState.downloadedFiles 提供） ──
  // 群里给模型看的发送者标签用群内短别名（#U3）；私聊只有一个对话者，引用块里称「对方」
  const turnSlot = getTurnSlot(ctx);
  const steered = isSteeredContext(ctx);
  const aliasOf = (id: string): string => getSenderAliases().aliasFor(config.appId, peerId, id);
  const label: SenderLabeler = scope === 'group' ? makeSenderLabeler(aliasOf) : () => '对方';
  // 正文或引用已经带文件时，不顺带下载上一批无关附件。
  if (isGroupTrigger && !msg.attachments?.some(a => classifyContentType(a.content_type) === 'file')
    && !stateQuotesOf(mwState).some(q => q.attachments?.some(a => classifyContentType(a.contentType) === 'file'))) {
    bodyState.historyFileHint = await historyFileContext({
      appId: config.appId, groupId: peerId, limit: config.historyLimit, text: msg.content ?? '',
      exclude: excludedMessageIds, fresh: history ?? [], label, media: config.media, logger, signal: ctx.signal,
    });
    if (ctx.signal.aborted) return;
  }
  const assembled = await assembleAgentBody(bodyMsg, bodyState, scope, manager, history, historyImages, forwardImages, label, steered);
  // 正文、历史、引用里的 <@openid> 统一换成 #U 编号，模型才认得出 @ 的是谁，也能照着 @ 回去
  if (scope === 'group') rememberSelfMentions((msg as { mentions?: unknown }).mentions);
  const agentBody = scope === 'group' && assembled
    ? renderInboundMentions(assembled, aliasOf, (id) => isSelfMention(id, config.appId))
    : assembled;

  if (!agentBody) return;

  logger.info(`Processing: scope=${scope} peerId=${peerId} body="${agentBody.slice(0, 200)}"`);

  // ── 获取或创建会话 ──
  let record;
  let migrationHint: string | undefined;
  try {
    record = await manager.getOrCreate(scope, peerId, msg.senderId, replyTarget);
    // 待迁移定时任务须在 getOrCreate 创建/恢复主会话之后再原地改绑，避免宿主 validateTarget 拒绝尚不存在的新 UUID
    try {
      migrationHint = await manager.takeScheduleMigration(scope, peerId);
    } catch (migrationErr) {
      logger.warn(`schedule migration failed after getOrCreate: scope=${scope} peerId=${peerId} err=${migrationErr instanceof Error ? migrationErr.message : String(migrationErr)}`);
    }
    // 排队合并进来的其他人也算这段时间说过话（跑团的 declared_by 校验要用）
    for (const id of mwState.mergedSenders ?? []) {
      if (id !== msg.senderId) manager.noteSender(record, id);
    }
    record = await manager.routeDndRecord(record);
  } catch (err) {
    logger.error(`ERROR creating session: ${err instanceof Error ? err.message : String(err)}`);
    // 同一会话同一种原因连续失败时只提示一次：用户刚收到过同样的说明，
    // 再刷几条只会淹没有效信息（日志仍然逐条记录）。
    const kind = classifySessionError(err);
    if (manager.shouldNotifyFailure?.(scope, peerId, kind) === false) {
      logger.info(`failure notice suppressed (repeated ${kind}): key=${scope}:${peerId}`);
      return;
    }
    // 兜底回复：会话创建失败时告知用户，避免静默无响应
    try {
      await bot.sendMarkdown(replyTarget, sessionFailureReply(err));
    } catch (sendErr) {
      logger.error(`fallback reply failed: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`);
    }
    return;
  }

  // Arm before any assistant stream frame; late tool-result hooks cannot retract QQ output.
  const mediaOperations = inboundOperations(msg.content ?? '', [
    ...(msg.attachments ?? []).map(a => a.type),
    ...(mwState.downloadedFiles ?? []).map(f => f.contentType),
    ...(mwState.downloadedQuoteFiles ?? []).map(f => f.contentType),
    ...(quoteText && inboundOperations(quoteText, []).includes('media.video.inspect') ? ['video'] : []),
    ...(forwardImages.length ? ['image'] : []),
  ].filter((value): value is string => typeof value === 'string'));
  const fullViewing = mediaOperations.includes('media.video.full');
  // Without the range tool a native attachment can still be watched directly, but it has no tool ledger.
  if (!manager.videoToolRegistered && fullViewing) mediaOperations.splice(mediaOperations.indexOf('media.video.full'), 1);
  manager.mediaReview?.arm(record.agent, mediaOperations);

  // ── 构建 UserMessage → followup ──
  const bodyWithMigration = migrationHint ? `${migrationHint}\n${agentBody}` : agentBody;
  let text = steered ? bodyWithMigration : (manager.combatAgents?.decorateInboundText(record, bodyWithMigration) ?? bodyWithMigration);
  const directText = (msg.content ?? '').trim();
  // For eligible private input, assembleAgentBody puts the original current text at the end.
  // Record its range before appending any media hints; never search for rendered delimiters.
  const learnTextRange = directText && scope === 'c2c' && manager.learnInbox?.allows(record)
    && !mwState.senderTagged && !msg.attachments?.length
    && (mwState.mergedMessageIds?.length ?? 0) <= 1 && !manager.dndService?.active(record.sessionKey)
    // The middleware's forwardImages includes references too; only check the current input.
    && (!mwState.forwardImages?.length || extractForwardImages(directText).length === 0)
    && bodyMsg.content.trim() === directText && text === bodyWithMigration && agentBody.endsWith(directText)
    ? { start: text.length - directText.length, end: text.length } : undefined;
  const header = (record.agent as unknown as {
    session?: { requestHeader?: () => { config?: { provider?: string; model?: string } } };
  }).session?.requestHeader?.()?.config;
  const activeProvider = header?.provider ?? config.provider ?? '';
  const activeModel = header?.model ?? config.model ?? '';
  let nativeImages = false;
  if (config.vision.native) {
    // 旧会话可能仍是 text-only 路由；按会话实际 requestHeader 判断，不能只看全局 config。
    nativeImages = await manager.supportsImageInput(activeProvider, activeModel);
    if (!nativeImages) {
      text += `\n[图片未原生注入：当前会话模型 ${activeProvider}/${activeModel} 不支持 image 输入；需要看图请调用 qqbot_describe_image。]`;
    }
  }
  const content: ContentBlock[] = [{ type: 'text' as const, text }];
  if (fullViewing) content.push({ type: 'text', text: '[本次要求看完视频。按原片时间连续读取，核对到片尾。即使只回一句也不缩短观看范围；失败时说明未读范围。]' });

  // 原生读图：主模型路由声明 image 输入时，直接把原图作为 ImageBlock 交给模型，
  // 不再先经过 qqbot_describe_image 的「图片 → 文字描述」链路。
  if (nativeImages) {
    const seen = new Set<string>();

    // 历史图片只在当前消息像是在说图时才原生附上：否则模型会去点评一屏历史图，
    // 忽略真正触发它的那句话。没附上的仍在历史文本里留路径，需要时自己看。
    const attachHistory = wantsHistoryImages(
      [
        msg.content ?? '',
        ...stateQuotesOf(mwState).map((q) => q.text ?? q.entry?.content ?? ''),
      ].join('\n'),
      [...(mwState.downloadedFiles ?? []), ...(mwState.downloadedQuoteFiles ?? [])].some((file) => file.contentType === 'image'),
    );
    const hasNativeImage = (attachHistory && historyImages.some((image) => image.localPath !== undefined))
      || forwardImages.some((image) => image.localPath !== undefined)
      || [...(mwState.downloadedFiles ?? []), ...(mwState.downloadedQuoteFiles ?? [])]
        .some((file) => file.contentType === 'image');
    if (hasNativeImage) {
      content.push({
        type: 'text' as const,
        text: '[图片已原生附上，不用调用 qqbot_describe_image。]',
      });
    }

    // 历史图片在前，每张前加编号标签，和历史文本里的 [图片#n] 对应
    let historyAttached = 0;
    for (const image of attachHistory ? historyImages : []) {
      if (image.localPath === undefined || seen.has(image.localPath)) continue;
      seen.add(image.localPath);
      const prepared = await attachableImageFor(image.localPath, manager.ffmpegPath, logger);
      const block = await manager.createImageBlock(prepared.path);
      if (block === undefined) continue;
      content.push({ type: 'text', text: `[历史图片#${image.index}]` });
      if (prepared.note !== undefined) content.push({ type: 'text', text: prepared.note });
      content.push(block);
      historyAttached++;
    }

    const images = [
      ...(mwState.downloadedFiles ?? []),
      ...(mwState.downloadedQuoteFiles ?? []),
    ];
    let currentLabeled = false;
    for (const file of images) {
      if (file.contentType !== 'image' || seen.has(file.localPath)) continue;
      seen.add(file.localPath);
      // 动图先抽帧拼宫格：宿主的图片归一化只留单帧，动画会整个丢掉
      const prepared = await attachableImageFor(file.localPath, manager.ffmpegPath, logger);
      if (prepared.note !== undefined) content.push({ type: 'text', text: prepared.note });
      const block = await manager.createImageBlock(prepared.path);
      if (block === undefined) continue;
      if (historyAttached > 0 && !currentLabeled) {
        content.push({ type: 'text', text: '[当前消息的图片]' });
        currentLabeled = true;
      }
      content.push(block);
    }

    // 合并转发里的图片：用户主动转发/引用的，下载成功的都附上，标签和文本里的 [图片#n] 对应
    for (const image of forwardImages) {
      if (image.localPath === undefined || seen.has(image.localPath)) continue;
      seen.add(image.localPath);
      const prepared = await attachableImageFor(image.localPath, manager.ffmpegPath, logger);
      const block = await manager.createImageBlock(prepared.path);
      if (block === undefined) continue;
      content.push({ type: 'text', text: `[转发图片#${image.index}]` });
      if (prepared.note !== undefined) content.push({ type: 'text', text: prepared.note });
      content.push(block);
    }
  }

  // 原生读音视频：当主模型路由声明 video/audio 输入（如 Google Gemini）时，
  // 直接把 QQ 下载到本地的音频/视频作为 FileBlock 交给模型，省去额外转述/转写调用；
  // 超过路由上限（如代理路由 >15 MiB）的视频留给 qqbot_describe_video 压缩/分段处理。
  const mediaCandidates = [
    ...(mwState.downloadedFiles ?? []),
    ...(mwState.downloadedQuoteFiles ?? []),
  ].filter((file) => file.contentType !== 'image');
  if (mediaCandidates.length > 0 && activeProvider && activeModel && typeof manager.nativeMediaLimits === 'function') {
    const seenMedia = new Set<string>();
    let videoLimitsPromise: Promise<NativeMediaLimits | undefined> | undefined;
    let audioLimitsPromise: Promise<NativeMediaLimits | undefined> | undefined;
    const getVideoLimits = () => (videoLimitsPromise ??= manager.nativeMediaLimits(activeProvider, activeModel, 'video'));
    const getAudioLimits = () => (audioLimitsPromise ??= manager.nativeMediaLimits(activeProvider, activeModel, 'audio'));
    const nativeMediaBlocks: ContentBlock[] = [];
    let attachedVideos = 0;
    let onDemandVideo = false;
    let attachedAudios = 0;
    let oversizedVideoLimitMb: number | undefined;

    for (const file of mediaCandidates) {
      if (seenMedia.has(file.localPath)) continue;
      seenMedia.add(file.localPath);
      const kind = file.contentType === 'video' ? 'video' : nativeMediaKindForPath(file.localPath);
      if (kind === undefined) continue;
      // For a full watch use the same range-aware tool as links, not a second untracked attachment.
      if (kind === 'video' && fullViewing && manager.videoToolRegistered) continue;
      const limits = kind === 'video' ? await getVideoLimits() : await getAudioLimits();
      if (limits === undefined) continue;
      const fileStat = await stat(file.localPath).catch(() => undefined);
      if (fileStat === undefined || !fileStat.isFile() || fileStat.size <= 0) continue;
      if (fileStat.size > limits.maxBytes) {
        if (kind === 'video') oversizedVideoLimitMb = Math.max(1, Math.round(limits.maxBytes / (1024 * 1024)));
        continue;
      }
      const block = await manager.createNativeMediaBlock(file.localPath, limits.maxBytes);
      if (block === undefined) continue;
      nativeMediaBlocks.push(block);
      if (kind === 'video') {
        attachedVideos++;
        onDemandVideo = limits.videoRead === 'client';
      } else attachedAudios++;
    }

    if (attachedVideos > 0) {
      content.push({
        type: 'text' as const,
        text: onDemandVideo
          ? '[视频附件可按需读取。请用随附的读取工具看画面和听原声；随手分享时自行判断是否续看，只描述实际读取的内容。]'
          : '[视频已原生附上（含原音轨），可直接看画面和听声音。]',
      });
    }
    if (attachedAudios > 0) {
      content.push({
        type: 'text' as const,
        text: '[音频已原生附上，可直接听原声，不用调用 qqbot_transcribe。]',
      });
    }
    if (oversizedVideoLimitMb !== undefined) {
      content.push({
        type: 'text' as const,
        text: `[部分视频超过当前路由 ${oversizedVideoLimitMb} MB 原生直传上限，请调用 qqbot_describe_video 查看。]`,
      });
    }
    content.push(...nativeMediaBlocks);
  }

  const message = createUserMessage({
    content,
    source: learnTextRange ? { kind: 'user', qqbotLearnText: learnTextRange } : { kind: 'user' },
  });

  // 共享笔记自动召回不在 userMessage 正文里拼接：暂存检索条件，由 agent/pre-step
  // 进入模型步骤时独立生成 `qqbot-notes-recall` 上下文消息插在 userMessage 之前。
  const notesQuery = buildNotesQuery(bodyMsg, bodyState);
  const noteMediaTypes = [
    ...(msg.attachments ?? []).map((a) => a.type),
    ...(mwState.downloadedFiles ?? []).map((f) => f.contentType),
    ...(mwState.downloadedQuoteFiles ?? []).map((f) => f.contentType),
    ...(forwardImages.length ? ['image'] : []),
  ].filter((value): value is string => typeof value === 'string');
  const operations = inboundOperations(notesQuery, noteMediaTypes);
  if (!ctx.signal.aborted) {
    if (learnTextRange) {
      manager.learnInbox?.stage(record, message.id, msg.messageId, directText);
    }
    manager.stageNoteRecall?.(message.id, {
      query: notesQuery,
      operations,
      scope,
      peerId,
      messageId: msg.messageId,
      steered,
    });
  }

  // 阻塞等待本轮 turn 收敛，避免后续消息在 turn 运行期间被 followup 打断（短时消息经 turnSlot 自动 steer）
  let submitted = false;
  try {
    await runInboundTurn(
      record.agent,
      message,
      ctx.signal,
      () => {
        submitted = true;
        logger.info(`→ ${steered ? 'steer' : 'followup'} sent: key=${scope}:${peerId}`);
        if (scope === 'group') {
          clearGroupHistory(config.appId, msg.groupOpenid ?? msg.senderId);
        }
        if (isGroupTrigger) {
          const cursorCandidates = [
            ...excludedMessageIds,
            ...(history ?? []).map((h) => h.messageId),
          ];
          const nextCursorId = latestGroupMessageId(config.appId, peerId, cursorCandidates) ?? msg.messageId;
          writeHistoryCursor(config.appId, peerId, { sessionId: historySessionId ?? record.sessionId, messageId: nextCursorId });
        }
      },
      { slot: turnSlot, tracker: manager.turnSteer },
    );
  } catch (err) {
    logger.warn(`whenIdle rejected: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (!submitted) manager.unstageNoteRecall?.(message.id);
    // Accepted steers can return before the host commits their user/message.
    if (!submitted || !steered) manager.learnInbox?.unstage(message.id);
  }

  // 群聊已在 turn-stopping 处理，不能在这里再触发一次不留尾部的压缩。
  if (scope === 'c2c' && !steered && !ctx.signal.aborted) void manager.maybeAutoCompact(record);
}

// ══════════════════════════════════════════════════════════════
// Body Assembly（5 层组装）
// ══════════════════════════════════════════════════════════════

/**
 * 组装 agentBody — AI 实际看到的完整上下文
 */
async function assembleAgentBody(
  msg: ProcessedMessage,
  state: MiddlewareState,
  scope: ChatScope,
  manager: SessionManager,
  history: HistoryEntry[] | undefined,
  historyImages: HistoryImage[],
  forwardImages: readonly TaggedForwardImage[],
  label: SenderLabeler,
  steered = false,
): Promise<string | null> {
  const isGroup = scope === 'group';
  const wasMentioned = state.mention?.wasMentioned ?? false;
  const implicit = state.mention?.implicit ?? false;

  const userContent = buildUserContent(msg, state);

  if (isEmptyMessage(userContent, msg.attachments, isGroup, wasMentioned)) return null;

  const quotePart = buildQuotesPart(state, label, isGroup);
  const userMessage = buildUserMessage(userContent, quotePart, {
    tag: isGroup ? label(msg.senderId, msg.senderName) : '',
    isGroup,
    wasMentioned,
    senderTagged: state.senderTagged === true,
    time: formatMessageTime(msg.timestamp),
  });

  const dynamicCtx = buildDynamicCtx(msg, state);
  const stickerHints = buildStickerHints(state.downloadedFiles, manager);
  const peerId = isGroup ? (msg.groupOpenid ?? msg.senderId) : msg.senderId;
  const unsent = manager.takeUnsent(scope, peerId);
  const unsentHint = unsent === undefined
    ? ''
    : `[上次未送达]\n上一次发给本会话的消息因平台限制失败，内容如下。现在用户重新说话了，可以把它作为回复补发（太长就发摘要）：\n${unsent}`;
  const skipped = manager.takeSkippedCalls(scope, peerId);
  const skippedHint = skipped === undefined
    ? ''
    : `[上次的工具调用没有执行]\n你上一条回复里把 ${skipped.join('、')} 写成了正文文字（[::…::] 格式），它们没有执行，群里也没看到这段文字。`
      + '你在那条里说「已经写好 / 已经记下 / 已经移动」的事都没有发生。需要的话现在用真正的工具调用重做，并在回复里如实更正；工具调用不要写进正文。';
  const forwardHint = buildForwardHint(forwardImages);
  const replyStyleHint = buildReplyStyleHint(state.replyDesire as { mode?: string } | undefined);
  const steerHint = steered
    ? '[补充消息] 在上一条消息尚未回复完成时紧接着收到以下补充/跟进，请连同上面尚未回复的内容一并处理：'
    : '';

  const base = [dynamicCtx, stickerHints, forwardHint, unsentHint, skippedHint, replyStyleHint, steerHint, userMessage].filter(Boolean).join('\n');
  const agentBody = buildAgentBody(base, history, isGroup, wasMentioned || implicit, label, historyImages);

  return agentBody;
}

/** 构造共享笔记自动召回的检索 query（仅含当前正文与真正被引用的原文，剥除平台组装伪影） */
export function buildNotesQuery(msg: ProcessedMessage, state: MiddlewareState): string {
  const userContent = buildUserContent(msg, state);
  const quotedParts = stateQuotesOf(state)
    .map((q) => {
      const rawQuote = q.text || q.entry?.content || '';
      return rawQuote ? (splitQuote(rawQuote).quote ?? q.entry?.content ?? '') : '';
    })
    .filter(Boolean);
  return sanitizeNotesQuery([userContent, ...quotedParts].filter(Boolean).join('\n'));
}

/** 笔记检索查询里需要剥掉的平台/组装伪影（本地路径、合并标签、占位符等），防止误触发精确匹配强命中 */
const NOTES_QUERY_NOISE: readonly RegExp[] = [
  /<@!?[^>\s]+>/g,
  /<faceType=[^>]*>/g,
  /<attachmentType=[^>]*>/g,
  /【表情[^】]*】/g,
  /\[附件\d+\][^\n]*/g,
  /\[图片#\d+:\s*[^\]]*\](?:\s*尺寸:\S+)?/g,
  /\bqqref:[0-9a-f]{8,16}\b/gi,
  /\[群聊的聊天记录\]/g,
  /\[聊天记录，共\s*\d+\s*条\]/g,
  /^===\s*消息\s*\d+\s*===$/gm,
  /^---\s*第\d+条\s*---$/gm,
  /^\[(?:发送者|消息类型)\][^\n]*/gm,
  /^\[(?:消息内容|关联消息)\]\s*/gm,
  /（平台没给内容[^）]*）/g,
  /（平台没给被引用的原文[^）]*）/g,
  /\[Voice message(?:\s*\(\d+s\))?\]\s*/g,
  /\[[^\]\n]*#[Uu]\d{1,4}\]\s*/g,
  /\(@you\)/g,
  /\[(?:图片|视频|文件|表情包|表情|动画表情)\]/g,
];

const LOCAL_FS_PATH = /(?:(?:file:\/\/\/)?[A-Za-z]:[\\/]|(?<![A-Za-z0-9_:/])\/(?:Users|home|tmp|var|opt|mnt|private)\/)[^\s\]"')<>，。；！？、`]+/g;

/**
 * 清洗送去检索笔记的查询文本：
 * 1. 剥除转发/历史图片本地路径、原始附件标签、QQ 表情框、合并消息的 `[昵称 #U3]` 与 `(@you)`、纯媒体占位词；
 * 2. 用户正文里粘贴的本机路径只保留末尾文件名，避免 `C:\Users\alice\Desktop\...` 目录前缀把带路径的笔记误判成强字面命中。
 */
export function sanitizeNotesQuery(raw: string): string {
  let cleaned = raw;
  for (const pattern of NOTES_QUERY_NOISE) {
    cleaned = cleaned.replace(pattern, ' ');
  }
  cleaned = cleaned.replace(LOCAL_FS_PATH, (matched) => {
    const parts = matched.split(/[\\/]+/).filter(Boolean);
    const tail = parts[parts.length - 1] ?? '';
    return /^[A-Za-z]:$/.test(tail) ? ' ' : ` ${tail} `;
  });
  return cleaned
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** 回复欲望放行的表情包：提示用表情包回应 / 跟着复读，而不是长篇文字 */
export function buildReplyStyleHint(desire: { mode?: string } | undefined): string {
  if (desire?.mode === 'sticker') {
    return '[回复方式] 对方发了一张表情包，在回应你或接着和你聊。像真人一样用表情包回：优先只发一张合适的收藏表情（qqbot_send_file），'
      + '最多配一句很短的话，不要长段文字。';
  }
  if (desire?.mode === 'sticker-chain') {
    return '[回复方式] 群友在接龙复读这张表情包。跟一张：用 qqbot_send_file 把当前消息里这张表情包原样发出去，不要配文字。';
  }
  return '';
}

/** 合并转发图片的说明：哪些已下载到本地、怎么看 */
export function buildForwardHint(images: readonly TaggedForwardImage[]): string {
  if (images.length === 0) return '';
  const local = images.filter((image) => image.localPath !== undefined).map((image) => `#${image.index}`);
  const remote = images.filter((image) => image.localPath === undefined).map((image) => `#${image.index}`);
  const parts = ['[转发聊天记录里的图片] 文中 [图片#n: …] 是聊天记录里的图片'];
  if (local.length > 0) {
    parts.push(`${local.join(' ')} 已下载到本地，可直接看（原生附图时标为「[转发图片#n]」）或用 qqbot_describe_image 传路径查看`);
  }
  if (remote.length > 0) {
    parts.push(`${remote.join(' ')} 未下载，已记为短引用（qqref:...，可能已过期），需要时把 qqref:... 传给 qqbot_describe_image 查看`);
  }
  return parts.join('；') + '。';
}

/**
 * 判断消息是否为空：无文本/语音/附件，且非群聊 @。
 * 群聊被 @ 视为有效触发信号，即使内容为空也保留给 agent。
 */
function buildStickerHints(files: DownloadedFile[] | undefined, manager: SessionManager): string {
  if (files === undefined || files.length === 0) return '';
  const lines: string[] = [];
  for (const file of files) {
    if (file.contentType !== 'image') continue;
    const match = manager.matchSticker(file.localPath);
    if (match === undefined) continue;
    const note = match.note !== undefined ? `；备注：${match.note}` : '';
    lines.push(
      `[本地表情库] 命中「${match.emotion}」→ ${match.file}（${match.bytes} bytes${note}）。`
      + '可直接用这个情绪，或用 qqbot_send_file 发出这张表情。',
    );
  }
  return lines.join('\n');
}

function isEmptyMessage(
  userContent: string,
  attachments: RawAttachment[] | undefined,
  isGroup: boolean,
  wasMentioned: boolean,
): boolean {
  if (userContent) return false;
  if (attachments && attachments.length > 0) return false;
  if (isGroup && wasMentioned) return false;
  return true;
}

/**
 * Layer 1: 用户文本内容 + 语音转录 + 附件类型标签（媒体路径由 buildDynamicCtx 提供）
 */
function buildUserContent(msg: ProcessedMessage, state: MiddlewareState): string {
  const parts: string[] = [];

  const text = (msg.content ?? '').trim();
  if (text) {
    parts.push(text);
  }

  const voiceTexts = extractVoiceTexts(msg.attachments, state.processedAttachments);
  if (voiceTexts.length > 0) {
    for (const vt of voiceTexts) {
      const durationTag = vt.duration ? ` (${vt.duration}s)` : '';
      parts.push(`[Voice message${durationTag}] ${vt.text}`);
    }
  }

  // 附件类型标签（媒体路径由 buildDynamicCtx 提供，这里只提示「带了什么」）
  const attachmentTags = buildAttachmentTags(msg.attachments, state.senderTagged === true ? text : undefined);
  if (attachmentTags) {
    parts.push(attachmentTags);
  }

  return parts.join('\n');
}

/**
 * Layer 2: 引用消息块（带被引用那条的发送者）
 */
export function buildQuotePart(
  quote: ResolvedQuote | undefined,
  label: SenderLabeler,
  excludeContext?: (content: string) => boolean,
): string {
  if (!quote?.text && !quote?.entry?.content) return '';

  const { quote: quoted, context } = splitQuote(quote.text || quote.entry?.content || 'Original content unavailable', excludeContext);
  // 平台没给原文时，ref 索引里记过的那条（入站或 bot 自己发的）还能补回来
  const rawQuoteText = quoted ?? quote.entry?.content ?? QUOTE_MISSING_NOTE;
  const quoteText = shortenQqMediaUrls(rawQuoteText);

  const from = quote.entry?.senderId === SELF_SENDER_ID
    ? '你自己'
    : quote.entry?.senderId ? label(quote.entry.senderId, quote.entry.senderName) : undefined;
  const contextPart = context !== undefined
    ? `[Platform context begins]\n${shortenQqMediaUrls(context)}\n[Platform context ends]\n`
    : '';
  return `${contextPart}${quoteHeader(from)}\n${quoteText}\n[Quoted message ends]\n`;
}

/** 多条合并消息携带多条不同引用时，按顺序渲染全部引用块；单条引用退回 buildQuotePart */
export function buildQuotesPart(
  state: Pick<MiddlewareState, 'quote' | 'mergedQuotes' | 'senderTagged' | 'isGroupCommand'>,
  label: SenderLabeler,
  isGroup: boolean,
): string {
  const merged = state.mergedQuotes;
  if (!merged || merged.length <= 1) {
    return buildQuotePart(state.quote, label, state.isGroupCommand);
  }
  const blocks: string[] = [];
  for (const item of merged) {
    const rendered = buildQuotePart(item.quote, label, state.isGroupCommand);
    if (!rendered) continue;
    if (isGroup && state.senderTagged === true) {
      blocks.push(`（${label(item.senderId, item.senderName)} 引用）\n${rendered}`);
    } else {
      blocks.push(rendered);
    }
  }
  return blocks.join('');
}

interface CurrentSender {
  /** 当前发送者的标签（[昵称 #U3]）；私聊不用 */
  tag: string;
  isGroup: boolean;
  wasMentioned: boolean;
  /** 内容已按行带了发送者标签（多人排队合并） */
  senderTagged: boolean;
  /** 已格式化的发送时间，空串时省略 */
  time: string;
}

/**
 * Layer 3: 带发送者标签的用户消息。
 * 群聊固定以 [Current message] 起头、标签紧跟其后，模型一眼看到「要回的是这条、是这个人说的」。
 * 私聊只有一个对话者，不加标签；有引用时才用 [Current message] 把引用和正文分开。
 */
export function buildUserMessage(userContent: string, quotePart: string, sender: CurrentSender): string {
  if (!sender.isGroup) {
    return quotePart ? `${quotePart}[Current message]\n${userContent}` : userContent;
  }

  const header = sender.time ? `[Current message] ${sender.time}` : '[Current message]';
  if (sender.senderTagged) {
    return `${quotePart}${header}\n${userContent}`;
  }
  const mentionTag = sender.wasMentioned ? ` ${MENTION_MARK}` : '';
  return `${quotePart}${header}\n${sender.tag} ${userContent}${mentionTag}`;
}

/**
 * Layer 4: 媒体元数据上下文（图片/视频/文件本地路径 + 语音 ASR + 引用附件）
 */
function buildDynamicCtx(msg: ProcessedMessage, state: MiddlewareState): string {
  const lines: string[] = [];
  if (state.historyFileHint) lines.push(state.historyFileHint);

  if (msg.attachments && msg.attachments.length > 0) {
    const downloadedByFilename = new Map((state.downloadedFiles ?? []).map(d => [d.filename, d]));
    const voices: RawAttachment[] = [];

    // 一次遍历归类 + 生成媒体行
    for (const att of msg.attachments) {
      const kind = classifyContentType(att.content_type);
      if (kind === 'voice') {
        voices.push(att);
        continue;
      }
      const d = downloadedByFilename.get(att.filename);
      lines.push(`- ${renderMediaLine(kind, att.filename, d?.localPath, att.url, att.size)}`);
    }

    // 语音：有 ASR 文本才带文本，否则只带链接（纯文本模型无法消费音频）
    if (voices.length > 0) {
      const transcribed = (state.processedAttachments ?? [])
        .filter(pa => pa.type === 'voice' && pa.voiceText)
        .map(pa => pa.voiceText);
      const asrTexts = transcribed.length > 0 ? transcribed : voices.map(a => a.asr_refer_text).filter(Boolean);
      if (asrTexts.length > 0) {
        lines.push(`- ASR: ${asrTexts.join(' | ')}`);
      } else if ((state.processedAttachments ?? []).some(pa => pa.type === 'voice' && pa.asrOffline)) {
        lines.push(`- Voice: (${ASR_OFFLINE_HINT})`);
      } else {
        if (voices.some((a) => Boolean(a.url))) {
          lines.push(`- Voice: (未转写，${voices.length} 条语音，音频链接已省略)`);
        }
      }
    }
  }

  // 引用消息的附件（独立于当前消息媒体，不受上一步为空影响；支持合并批次中的多条引用）
  const seenQuoteAtt = new Set<string>();
  const quoteAttachments: QuotedAttachment[] = [];
  for (const q of stateQuotesOf(state)) {
    for (const qa of q.attachments ?? []) {
      const key = qa.url || qa.filename || '';
      if (key && seenQuoteAtt.has(key)) continue;
      if (key) seenQuoteAtt.add(key);
      quoteAttachments.push(qa);
    }
  }
  if (quoteAttachments.length > 0) {
    const downloadedQuote = new Map((state.downloadedQuoteFiles ?? []).map(d => [d.filename, d]));
    lines.push('[Reference attachments]');
    for (const qa of quoteAttachments) {
      const kind = classifyContentType(qa.contentType);
      const d = downloadedQuote.get(qa.filename ?? '');
      if (kind === 'voice') {
        if (qa.asrText) lines.push(`  - Voice: ${qa.asrText}`);
        continue;
      }
      lines.push(`  - ${renderMediaLine(kind, qa.filename, d?.localPath, qa.url, undefined)}`);
    }
  }

  return lines.length > 0 ? lines.join('\n') + '\n\n' : '';
}

/**
 * 渲染单个媒体附件（image/video/file）的上下文行内容，不含列表前缀。
 * 当前消息与引用消息共用，保证附件格式统一。语音不在此处理（见 buildDynamicCtx）。
 */
export function renderMediaLine(
  kind: Exclude<MediaKind, 'voice'>,
  filename: string | undefined,
  localPath: string | undefined,
  url: string | undefined,
  size: number | undefined,
): string {
  switch (kind) {
    case 'image':
      if (localPath) return `Image: ${localPath}`;
      if (url && /^(?:https?:)?\/\//i.test(url)) {
        const ref = registerMediaRef(url, { filename });
        return `Image: ${ref} (${filename ? `${filename}, ` : ''}未下载)`;
      }
      return `Image: ${filename ?? 'image'} (download failed)`;
    case 'video':
      return localPath
        ? `Video: ${localPath}`
        : `Video: ${filename ?? 'video'} (download failed)`;
    case 'file':
      return localPath
        ? `File: ${localPath}`
        : `File: ${filename ?? 'file'} (${formatFileSize(size ?? 0)})`;
  }
}

/** 当前消息（含引用原文）里指向图片/前文的说法 */
const HISTORY_IMAGE_CUE = /图|照片|截图|表情|这张|那张|上面|上边|楼上|前面|刚才|刚刚|之前发|meme|pic|image/i;

/** 图片/表情消息自带的占位文字：「[图片]」「【表情: …】」本身就含「图」「表情」，不能算在说前面的图 */
const IMAGE_PLACEHOLDER = /<@!?[^>]*>|<faceType=[^>]*>|【表情[^】]*】|\[(图片|表情|动画表情)\]/g;

/**
 * 是否要把历史图片原生附给模型：当前消息像是在说前面的图，或者只 @ 了 bot 没说话
 * （常见于「@bot」让它对刚才的内容做反应）。其余情况只留文本标记，避免模型点评一屏历史图。
 * 只发了一张图（ownImages）说的就是这张图：以前占位文字会命中「图」，每张单发的图都捎上
 * 三四张旧图，模型就把旧图也挨个评一遍。
 */
export function wantsHistoryImages(currentText: string, ownImages = false): boolean {
  const text = currentText.replace(IMAGE_PLACEHOLDER, '').trim();
  if (text.length === 0) return !ownImages;
  return HISTORY_IMAGE_CUE.test(text);
}

/**
 * Layer 5: 最终 agentBody 拼合
 */
export function buildAgentBody(
  base: string,
  history: HistoryEntry[] | undefined,
  isGroup: boolean,
  wasMentioned: boolean,
  label: SenderLabeler,
  historyImages: readonly HistoryImage[] = [],
  now: number = Date.now(),
): string {
  if (!isGroup || !wasMentioned || !history || history.length === 0) {
    return base;
  }

  const imagesByMessage = new Map<string, HistoryImage[]>();
  for (const image of historyImages) {
    const list = imagesByMessage.get(image.messageId) ?? [];
    list.push(image);
    imagesByMessage.set(image.messageId, list);
  }

  const historyLines = history.map(h => {
    const tags = (imagesByMessage.get(h.messageId) ?? []).map((image) => historyImageTag(image));
    h.files?.forEach((file, index) => {
      tags.push('[文件: ' + file.filename + '] ' + historyFileRef(h.messageId, index, file));
    });
    const time = formatMessageTime(h.timestamp, now);
    const senderLabel = isBotMemoryEntry(h) ? '[你自己]' : label(h.senderId, h.senderName);
    const line = `${senderLabel} ${[shortenQqMediaUrls(renderChatRecord(h.content)), ...tags].filter(Boolean).join(' ')}`;
    return time ? `${time} ${line}` : line;
  });

  const notes = [
    '（以上是群聊背景，可以顺着接话；别逐条回一遍，也别把答过的再答一次。）',
  ];
  if (history.some(h => h.files?.length)) {
    notes.push('当前请求需要群文件时，优先用已附的本地路径；只有文件名和 qqfile: 引用时用 qqbot_fetch_file 按需获取。');
  }
  if (historyImages.length > 0) {
    notes.push('[图片#n] 是历史消息里的图片。当前消息问到它们时：消息末尾附了「[历史图片#n]」的直接看，'
      + '其余的用 qqbot_describe_image 传路径或 qqref:... 短引用查看（未下载的引用可能已过期）。');
  }

  return [
    '[Chat history begins]',
    ...historyLines,
    '',
    '[Chat history ends]',
    ...notes,
    base,
  ].join('\n');
}

// ══════════════════════════════════════════════════════════════
// 辅助函数
// ══════════════════════════════════════════════════════════════

interface VoiceText {
  text: string;
  duration?: number;
  source: 'stt' | 'asr' | 'fallback';
}

function extractVoiceTexts(
  attachments?: RawAttachment[],
  processed?: ProcessedAttachment[],
  _logger?: Logger,
): VoiceText[] {
  const results: VoiceText[] = [];

  if (processed) {
    for (const pa of processed) {
      if (pa.type === 'voice' && pa.voiceText) {
        results.push({
          text: pa.voiceText,
          duration: pa.duration,
          source: pa.voiceSource ?? 'stt',
        });
      }
    }
  }

  if (results.length === 0 && attachments) {
    for (const att of attachments) {
      if (isVoiceContentType(att.content_type) && att.asr_refer_text) {
        results.push({
          text: att.asr_refer_text.trim(),
          source: 'asr',
        });
      }
    }
  }

  return results;
}

/**
 * 附件类型标签（Layer 1 用户消息主体里的轻量提示）。
 * 只标注「带了什么类型的附件」，去重；媒体本地路径在 buildDynamicCtx 提供。
 */
function buildAttachmentTags(attachments?: RawAttachment[], alreadyInText?: string): string {
  if (!attachments || attachments.length === 0) return '';

  const labels: Record<string, string> = {
    image: '[图片]',
    video: '[视频]',
    file: '[文件]',
  };

  const seen = new Set<string>();
  const tags: string[] = [];

  for (const att of attachments) {
    const kind = classifyContentType(att.content_type);
    if (kind === 'voice' || seen.has(kind)) continue;
    seen.add(kind);
    const label = labels[kind];
    if (label && !(alreadyInText?.includes(label) ?? false)) tags.push(label);
  }

  return tags.join(' ');
}

/**
 * 动图 GIF → 关键帧宫格。静态图、读不到的图、ffmpeg 抽帧失败都返回 undefined，
 * 调用方照常附原图，不让这一层挡住整条消息。
 */
async function gifSheetFor(path: string, ffmpegPath?: string, logger?: Logger): Promise<GifSheet | undefined> {
  const head = await readFile(path).catch(() => undefined);
  if (head === undefined) { logger?.warn(`im-qqbot: GIF 检查读不到文件，按静态图处理 ${path}`); return undefined; }
  if (!isGifBytes(head)) return undefined;
  const sheet = await (async () => {
    const first = await makeGifSheet(path, ffmpegPath ?? '', (message) => {
      logger?.warn(`im-qqbot: GIF 抽帧未产出（ffmpeg=${ffmpegPath || 'PATH'}）：${message}`);
    });
    if (first !== undefined) return first;
    // ffprobe 报不出帧数时按字节兜底，避免明明是多帧动图却被当静态图
    const declared = countGifFrames(head);
    if (declared <= 1) return undefined;
    logger?.warn(`im-qqbot: ffprobe 未给出帧数，按字节判定 ${declared} 帧重试`);
    return makeGifSheet(path, ffmpegPath ?? '', (message) => {
      logger?.warn(`im-qqbot: GIF 抽帧（字节帧数兜底）未产出：${message}`);
    }, declared);
  })().catch((err: unknown) => {
    logger?.warn(`im-qqbot: GIF 抽帧异常：${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  });
  if (sheet !== undefined) logger?.info(`im-qqbot: GIF 抽帧宫格 ${sheet.frames} 帧 → ${sheet.path.split(/[\\\\/]/).pop()}`);
  return sheet;
}

/**
 * 图片附件可能是动图：动图先抽帧拼宫格（宿主归一化只留单帧），静态图原样返回。
 * 返回 note 时调用方必须把它一起塞进 content，否则模型会把九宫格当成九张无关的图。
 */
export async function attachableImageFor(
  path: string,
  ffmpegPath?: string,
  logger?: Logger,
): Promise<{ path: string; note?: string }> {
  const sheet = await gifSheetFor(path, ffmpegPath, logger);
  if (sheet === undefined) return { path };
  return { path: sheet.path, note: buildGifSheetNote(sheet) };
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
