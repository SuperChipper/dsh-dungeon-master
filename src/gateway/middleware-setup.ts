/**
 * SDK 中间件编排
 *
 * 根据插件配置组装 SDK 内置中间件链（洋葱模型）。
 * 中间件负责过滤与上下文富化；最终消息统一由 bot.on('message') 处理转发。
 */
import type { MiddlewareContext, QQBot } from '@tencent-connect/qqbot-nodejs';
import {
  errorHandler,
  messageFilter,
  accessPolicy,
  mentionGate,
  contentSanitizer,
  rateLimiter,
  slashCommand,
  typingIndicator,
  quoteRef,
  MemoryRefIndexStore,
  historyBuffer,
  envelopeFormatter,
} from '@tencent-connect/qqbot-nodejs';
import type { Middleware, RefIndexStore, ResolvedQuote } from '@tencent-connect/qqbot-nodejs';
import { REPLY_JUDGE_DEFAULTS, resolveGroupTriggerPolicy, type ImQQBotConfig } from '../config.ts';
import type { SessionManager } from '../session/index.ts';
import type { Logger, RawAttachment } from '../types.ts';
import { classifyContentType, isImageContentType } from '../transport/attachment.ts';
import { collectGroupFiles } from '../media/history-files.ts';
import { SELF_SENDER_ID, type SelfSentIndex } from '../transport/self-sent.ts';
import { buildCommandList } from '../commands/index.ts';
import { notifyExplicitQueue, QUEUE_PREFIX, withQueuePrefix } from '../commands/queue.ts';
import { DEFAULT_STEER_WINDOW_MS } from '../features/turn-message.ts';
import { attachmentProcessor } from '../middleware/attachment.ts';
import { questionAnswer } from '../middleware/question-answer.ts';
import { createSerialMerge } from '../middleware/serial-merge.ts';
import { replyDecider, type JudgeDeps } from '../middleware/reply-decider.ts';
import { JudgeQueue, ReplyJudge, type JudgeLlm } from '../features/reply-judge.ts';
import { accessPolicyFromConfig } from '../shared/permissions.ts';
import { getHistoryStore, historyGroupKey } from '../features/history-store.ts';
import { appendDirectMessage, appendGroupMessage } from '../features/group-memory.ts';
import { isBroadcastWithoutSelf } from '../features/member-mention.ts';
import { makeSenderLabeler, MENTION_MARK, type SenderLabeler } from '../features/message-format.ts';
import { getSenderAliases } from '../features/sender-alias.ts';
import { createHostCommandBridgeMiddleware, parseHostSlashInput, resolveHostCommand } from '../features/host-commands.ts';
import type { HostCommandDescriptor } from '../host-adapter/index.ts';
import { reactionWindow } from '../dnd/campaign.ts';
import { classifyReactionReply, recordReactionReply, reactionReplyNote } from '../dnd/pending-attack.ts';

/** 多条排队消息携带不同引用时，在 state.mergedQuotes 中按顺序保留每条引用及发送者 */
export interface MergedQuoteItem {
  quote: ResolvedQuote;
  senderId: string;
  senderName?: string;
}

function extractResolvedQuote(ctx: MiddlewareContext): ResolvedQuote | undefined {
  const quote = ctx.state.quote as ResolvedQuote | undefined;
  if (quote === undefined) return undefined;
  const hasContent = Boolean(quote.text) || Boolean(quote.entry?.content) || (quote.attachments?.length ?? 0) > 0;
  return hasContent ? quote : undefined;
}

function inlineAttachmentTags(attachments: readonly RawAttachment[] | undefined, nextVoice: () => number): string {
  if (!attachments || attachments.length === 0) return '';
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const att of attachments) {
    const kind = classifyContentType(att.content_type);
    if (kind === 'image' || kind === 'video') {
      if (seen.has(kind)) continue;
      seen.add(kind);
      tags.push(kind === 'image' ? '[图片]' : '[视频]');
    } else if (kind === 'voice') {
      tags.push(`[语音#${nextVoice()}]`);
    } else {
      tags.push(att.filename ? `[文件: ${att.filename}]` : '[文件]');
    }
  }
  return tags.join(' ');
}

function hasMergeablePayload(ctx: MiddlewareContext): boolean {
  const msg = ctx.message as { content?: string; attachments?: RawAttachment[] };
  if (String(msg.content ?? '').trim() !== '') return true;
  if ((msg.attachments?.length ?? 0) > 0) return true;
  if ((ctx.state.mention as { wasMentioned?: boolean } | undefined)?.wasMentioned === true) return true;
  return extractResolvedQuote(ctx) !== undefined;
}

/**
 * 排队消息合并：保留最新一条有效上下文作为 survivor（最新的 messageId / timestamp / replyTarget），
 * 同时合并期间全部消息的正文、纯附件消息、@提及、引用与发送者列表：
 * - 多人合并时每行带「[昵称 #U3]」（纯图/纯附件消息补行内占位，不再串到他人名下），@ 了 bot 的行带 (@you)；
 * - 单人连发时不加行标签，由入站组装统一加；任一条显式 @bot 时合并保留 wasMentioned；
 * - 全部 messageId 记到 state.mergedMessageIds，供入站去重 [Chat history] 与推进群历史游标；
 * - 全部发送者记到 state.mergedSenders（跑团 declared_by 校验用）。
 */
export function mergeWithSenders(buffered: MiddlewareContext[], label: SenderLabeler): MiddlewareContext {
  const first = buffered[0]!;
  if (buffered.length === 1) return first;

  const payloadItems = buffered.filter(hasMergeablePayload);
  const effective = payloadItems.length > 0 ? payloadItems : buffered;
  const survivor = effective[effective.length - 1]!;
  const multiSender = new Set(effective.map((ctx) => ctx.message.senderId)).size > 1;

  const lines: string[] = [];
  // 与下游按附件顺序排列的原声或转写一一对应，避免多人排队时认错说话人。
  let voiceIndex = 0;
  for (const ctx of effective) {
    const msg = ctx.message as {
      senderId: string;
      senderName?: string;
      content?: string;
      attachments?: RawAttachment[];
    };
    const rawContent = String(msg.content ?? '');
    if (!multiSender) {
      if (rawContent !== '') lines.push(rawContent);
      continue;
    }
    const mentioned = (ctx.state.mention as { wasMentioned?: boolean } | undefined)?.wasMentioned === true;
    const attTag = inlineAttachmentTags(msg.attachments, () => ++voiceIndex);
    const body = [rawContent.trim(), attTag].filter(Boolean).join(' ');
    const prefix = label(msg.senderId, msg.senderName);
    const suffix = mentioned ? ` ${MENTION_MARK}` : '';
    lines.push(body ? `${prefix} ${body}${suffix}` : `${prefix}${suffix}`);
  }

  (survivor.message as { content: string }).content = lines.join('\n');
  if (multiSender) {
    survivor.state.senderTagged = true;
  } else {
    delete survivor.state.senderTagged;
  }

  const attachments = buffered.flatMap((ctx) => (ctx.message as { attachments?: RawAttachment[] }).attachments ?? []);
  if (attachments.length > 0) {
    (survivor.message as { attachments?: RawAttachment[] }).attachments = attachments;
  }

  const mentions = buffered.flatMap((ctx) => {
    const list = (ctx.message as { mentions?: unknown }).mentions;
    return Array.isArray(list) ? list : [];
  });
  if (mentions.length > 0) {
    (survivor.message as { mentions?: unknown[] }).mentions = mentions;
  }

  const anyMentioned = buffered.some((ctx) => (ctx.state.mention as { wasMentioned?: boolean } | undefined)?.wasMentioned === true);
  const anyImplicit = buffered.some((ctx) => (ctx.state.mention as { implicit?: boolean } | undefined)?.implicit === true);
  if (buffered.some((ctx) => ctx.state.mention !== undefined) || anyMentioned || anyImplicit) {
    const baseMention = survivor.state.mention as { reason?: 'no_mention' | 'other_mention' | 'passthrough' } | undefined;
    survivor.state.mention = {
      ...baseMention,
      wasMentioned: anyMentioned,
      implicit: anyImplicit,
      shouldAnswer: true,
      reason: baseMention?.reason ?? 'passthrough',
    };
  }

  const quotes: MergedQuoteItem[] = [];
  const seenRefKeys = new Map<string, number>();
  for (const ctx of buffered) {
    const quote = extractResolvedQuote(ctx);
    if (quote === undefined) continue;
    const item: MergedQuoteItem = {
      quote,
      senderId: ctx.message.senderId,
      ...(ctx.message.senderName !== undefined ? { senderName: ctx.message.senderName } : {}),
    };
    if (quote.refKey) {
      const existingIdx = seenRefKeys.get(quote.refKey);
      if (existingIdx !== undefined) {
        const prev = quotes[existingIdx]!.quote;
        const prevRich = Boolean(prev.entry) || (prev.attachments?.length ?? 0) > 0;
        const currRich = Boolean(quote.entry) || (quote.attachments?.length ?? 0) > 0;
        if (currRich && !prevRich) quotes[existingIdx] = item;
        continue;
      }
      seenRefKeys.set(quote.refKey, quotes.length);
    }
    quotes.push(item);
  }
  if (quotes.length === 0) {
    delete survivor.state.quote;
    delete survivor.state.mergedQuotes;
  } else if (quotes.length === 1) {
    survivor.state.quote = quotes[0]!.quote;
    delete survivor.state.mergedQuotes;
  } else {
    survivor.state.quote = quotes[quotes.length - 1]!.quote;
    survivor.state.mergedQuotes = quotes;
  }

  const modes = buffered.map((ctx) => (ctx.state.replyDesire as { mode?: string } | undefined)?.mode);
  const uniformDesireMode = !anyMentioned && modes[0] !== undefined && modes.every((m) => m === modes[0]);
  if (!uniformDesireMode) {
    delete survivor.state.replyDesire;
  }

  survivor.state.mergedSenders = [...new Set(buffered.map((ctx) => ctx.message.senderId))];
  const mergedMessageIds = [...new Set(
    buffered
      .map((ctx) => ctx.message.messageId)
      .filter((id): id is string => typeof id === 'string' && id !== ''),
  )];
  if (mergedMessageIds.length > 0) survivor.state.mergedMessageIds = mergedMessageIds;

  return survivor;
}

/** 这条群消息是不是在回应待结算攻击的反应询问 */
export function pendingReactionReply(
  message: MiddlewareContext['message'],
  manager: Pick<SessionManager, 'sessionKey' | 'dndService'>,
  commit = false,
): { note: string } | undefined {
  const groupId = message.groupOpenid;
  if (message.kind !== 'group' || groupId === undefined) return undefined;
  const campaign = manager.dndService?.active(manager.sessionKey('group', groupId))?.campaign;
  if (campaign === undefined || reactionWindow(campaign) === undefined) return undefined;
  const reply = classifyReactionReply(campaign, message.senderId, String(message.content ?? ''));
  if (reply === undefined) return undefined;
  if (commit && message.messageId) {
    return manager.dndService!.store.update(manager.sessionKey('group', groupId), (c) => {
      const decision = recordReactionReply(c, message.senderId, reply, message.messageId);
      return { note: reactionReplyNote(c, decision) };
    }, '玩家反应答复', { recordHistory: reply.kind !== 'question' });
  }
  return { note: reactionReplyNote(campaign, reply) };
}

/** 只有私聊和显式 @bot 的消息允许自动插话，隐式接话和显式排队除外。 */
export function canAutoSteer(ctx: MiddlewareContext): boolean {
  if (ctx.state.explicitQueue === true) return false;
  if (ctx.message.kind === 'c2c') return true;
  if (ctx.message.kind === 'group') {
    return (ctx.state.mention as { wasMentioned?: boolean } | undefined)?.wasMentioned === true;
  }
  return false;
}

/** 引用解析走了 msg_elements 时，从 ref store 补回被引用消息的发送者（原文和附件仍用 msg_elements 的） */
export function quoteSenderFill(store: RefIndexStore, selfSent?: SelfSentIndex): Middleware {
  return async (ctx, next) => {
    const quote = ctx.state.quote as ResolvedQuote | undefined;
    if (quote !== undefined && quote.entry === undefined && quote.refKey) {
      const entry = await store.get(quote.refKey);
      if (entry !== undefined) {
        ctx.state.quote = { ...quote, entry };
      } else {
        // SDK 的 ref 索引只记入站消息；自己发出去的那条要单独认回来，
        // 否则模型会把自己引用自己当成「未知发送者」
        const mine = selfSent?.get(quote.refKey);
        if (mine !== undefined) {
          ctx.state.quote = {
            ...quote,
            entry: {
              messageId: quote.refKey,
              senderId: SELF_SENDER_ID,
              content: mine.content,
              timestamp: mine.timestamp,
            },
          };
        }
      }
    }
    await next();
  };
}

export interface GroupTurnHooks {
  onTurn(peerId: string): void;
  onDirectTurn?(peerId: string): Promise<void> | void;
  isInterruptibleBusy(peerId: string): boolean;
}

export function setupMiddlewares(
  bot: QQBot,
  config: ImQQBotConfig,
  manager: SessionManager,
  logger: Logger,
  llm?: JudgeLlm,
  selfSent?: SelfSentIndex,
  groupTurnHooks?: GroupTurnHooks,
): (peer: string, scope?: 'group' | 'c2c') => boolean {
  const commands = buildCommandList({ manager, config, logger });
  const localCommandNames = new Set(commands.flatMap(({ name }) => name).map((name) => name.toLowerCase()));
  localCommandNames.add(QUEUE_PREFIX.name);

  // 1. 错误兜底（最外层洋葱皮）
  bot.use(errorHandler());

  // 2. 消息过滤：bot 回声 + 消息去重
  bot.use(messageFilter({ skipSelfEcho: false }));

  // 3. 访问控制（白名单/开放/禁用）
  //    allowlist 为空时 SDK 会 fail-closed；这里必须原样传列表，
  //    不能 fallback 成 ['*']（否则「只允许白名单」会变成「允许所有人」）。
  bot.use(accessPolicy({
    ...accessPolicyFromConfig(config),
    onBlock: (_mCtx, reason) => {
      if (config.debug) {
        logger.debug(`Access blocked: ${reason}`);
      }
    },
  }));

  // 4. 群历史缓冲和持久化记忆在门控之前保存普通聊天（含未 @bot）。命令只走命令路由。
  const recordHistory = historyBuffer({
    limit: config.historyLimit,
    store: getHistoryStore(),
    recordOnSkip: true,
    groupKey: (ctx) => {
      const gid = ctx.message.groupOpenid;
      if (ctx.message.kind !== 'group' || !gid) return undefined;
      return historyGroupKey(config.appId, gid);
    },
  });

  bot.use(async (ctx, next) => {
    const msg = ctx.message;
    const groupId = msg.groupOpenid;
    if (msg.kind !== 'group' || !groupId) {
      await next();
      return;
    }

    let hostCommands: readonly HostCommandDescriptor[] | undefined;
    const isGroupCommand = (content: string): boolean => {
      const parsed = parseHostSlashInput(content.replace(/<@!?[^>]+>\s*/g, ''));
      if (parsed === undefined) return false;
      if (localCommandNames.has(parsed.token)) return true;
      hostCommands ??= manager.listHostCommands('group', groupId);
      return resolveHostCommand(parsed.token, hostCommands).kind !== 'none';
    };
    ctx.state.isGroupCommand = isGroupCommand;
    if (isGroupCommand(msg.content ?? '')) {
      ctx.state.groupCommand = true;
      await next();
      return;
    }

    // 门控前只记元数据；不为未触发的群消息下载文件。
    const attachments = (msg as { attachments?: RawAttachment[] }).attachments ?? [];
    const files = collectGroupFiles(attachments);
    const images = attachments
      .filter((a) => isImageContentType(a.content_type) && a.url)
      .map((a) => ({ url: a.url, ...(a.filename ? { filename: a.filename } : {}) }));
    appendGroupMessage(config.appId, groupId, {
      messageId: msg.messageId,
      senderId: msg.senderId,
      senderName: msg.senderName,
      content: String(msg.content ?? '').replace(/<@!?\d+>/g, '').trim(),
      timestamp: Date.now(),
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files } : {}),
    });
    await recordHistory(ctx, next);
  });

  // 提前创建并发串行合并句柄，供群聊门控查询该群是否正忙（含队列外活跃回合）
  const serial = createSerialMerge({
    maxQueue: config.maxQueue,
    maxProcessingMs: config.processingTimeoutMs,
    get turnMessageMode() { return config.turnMessageMode; },
    steerWindowMs: () => config.steerWindowMs ?? DEFAULT_STEER_WINDOW_MS,
    canSteer: canAutoSteer,
    onQueue: notifyExplicitQueue,
    getExternalTurn: ({ scope, targetId }) => {
      if (scope !== 'c2c' && scope !== 'group') return undefined;
      const running = manager.getRunningAgent?.(scope, targetId);
      if (running === undefined) return undefined;
      return {
        isRunning: () => running.status === 'running',
        whenIdle: () => running.whenIdle(),
      };
    },
    onMerge: (buffered) => {
      const peer = buffered[0]!.message.groupOpenid ?? buffered[0]!.message.senderId;
      return mergeWithSenders(buffered, makeSenderLabeler((id) => getSenderAliases().aliasFor(config.appId, peer, id)));
    },
  });
  const isGroupBusy = (groupId: string): boolean =>
    serial.isBusy('group', groupId)
    || (manager.isPeerBusy?.('group', groupId) === true && !groupTurnHooks?.isInterruptibleBusy(groupId));

  // 5. 群聊 @bot 门控（由 groupTriggerMode 统一收敛；desire 模式 passthrough 给 5.5 打分）
  // SDK 的 mentionGate 和 slashCommand 各自信任 AT 事件和 is_you，需在两者之前统一纠正。
  bot.use(async (ctx, next) => {
    const msg = ctx.message;
    if (msg.kind === 'group' && isBroadcastWithoutSelf(msg.content ?? '', msg.mentions ?? [], config.appId)) {
      ctx.message = {
        ...msg,
        rawEventType: 'GROUP_MESSAGE_CREATE',
        mentions: msg.mentions?.map((m) => m?.is_you ? { ...m, is_you: false } : m),
      };
    }
    await next();
  });
  const trigger = resolveGroupTriggerPolicy(config);
  bot.use(mentionGate({
    requireMentionInGroup: trigger.requireMentionInGroup,
    passthrough: trigger.passthroughToDecider,
    isImplicitMention: (ctx) => {
      if (ctx.message.kind !== 'group') return false;
      // 待结算期间的反应回应不靠 @ 也不靠概率：玩家等着它落账，漏了这条窗口就白开了
      if (pendingReactionReply(ctx.message, manager) !== undefined) return true;
      const p = trigger.implicitProbability;
      if (!(p > 0 && Math.random() < p)) return false;
      const groupId = ctx.message.groupOpenid;
      // 上一轮尚未结束期间暂不随机插嘴，避免积压过期接话
      if (groupId !== undefined && isGroupBusy(groupId)) return false;
      // 跑团期间默认照样随机插嘴：这类消息不带 (@you)，DM 守则规定只吐槽、不当成行动宣告去结算。
      // dnd.interjections=false 时开团后只回 @
      if (config.dnd?.interjections !== false) return true;
      return groupId === undefined || manager.dndService?.active(manager.sessionKey('group', groupId)) === undefined;
    },
  }));

  // 5.5. 回复欲望门控：desire 模式下未 @ 的群消息默认全部走灰区模型打分（llm 不可用时降级为纯规则）；
  //      bot 上一轮未结束期间跳过打分，避免积压过期隐式回复
  if (trigger.replyDesireEnabled) {
    let judgeDeps: JudgeDeps | undefined;
    if (llm?.stream === undefined) {
      logger.warn('im-qqbot: llm 服务不可用，回复欲望的模型打分未启用（降级为纯规则）');
    } else {
      const judgeConfig = () => config.replyDesire?.judge ?? REPLY_JUDGE_DEFAULTS;
      judgeDeps = { judge: new ReplyJudge(llm, judgeConfig, logger), queue: new JudgeQueue(judgeConfig) };
    }
    bot.use(replyDecider(config, manager, logger, judgeDeps, { isBusy: isGroupBusy }));
  }

  // 6. 内容清洗（去 @marker、表情标签、多余空白）
  bot.use(contentSanitizer({
    parseFaceTags: true,
  }));

  // 6.5. 待结算期间给反应回应打标记：模型据此不把它当成新的回合行动
  //      放在清洗之后、合并之前，几个人的话合并成一条时每行还带着自己的标记
  bot.use(async (ctx, next) => {
    const reply = pendingReactionReply(ctx.message, manager, true);
    if (reply !== undefined) {
      const msg = ctx.message as { content?: string };
      msg.content = `${String(msg.content ?? '')}\n${reply.note}`;
    }
    await next();
  });

  // 7. 三层限流（sender / group / global）
  bot.use(rateLimiter());

  // 8. 斜杠命令（在 concurrencyGuard 之前，命令匹配后不排队直接响应）
  const slash = slashCommand({
    // 关闭 autoHelp：help 命令由 qqbot 注册为 /bot-help，
    // 避免 SDK 再自动注册一个无前缀的 /help 造成重复
    autoHelp: false,
    commands,
  });
  // /queue 后的正文直接进普通入站管线，避免被当成命令或正在等待的问题答案。
  bot.use(withQueuePrefix(
    slash.middleware,
    createHostCommandBridgeMiddleware({ manager, config, logger }),
    // SDK 未接管的已知群命令（例如群友漏了 @bot）也不进入问答、排队和模型输入。
    async (ctx, next) => {
      if (ctx.state.groupCommand === true) {
        ctx.stop('command:unhandled');
        return;
      }
      await next();
    },
    // 普通答案仍在 concurrencyGuard 之前直接作答，避免回合等待答案时死锁。
    questionAnswer(manager),
  ));

  // 经过准入、限流、命令及问答拦截后逐条记录，不混入引用、合并消息或模型提示。
  bot.use(async (ctx, next) => {
    const msg = ctx.message;
    if (msg.kind === 'c2c' && msg.senderId) {
      const tags = { image: '[图片]', video: '[视频]', voice: '[语音]', file: '[文件]' };
      const attachments = (msg as { attachments?: RawAttachment[] }).attachments ?? [];
      const content = [String(msg.content ?? '').trim(), ...attachments.map(a => tags[classifyContentType(a.content_type)])]
        .filter(Boolean).join(' ');
      appendDirectMessage(config.appId, msg.senderId, {
        messageId: msg.messageId, senderId: msg.senderId, senderName: msg.senderName, content, timestamp: Date.now(),
      });
    }
    await next();
  });

  // 8.8. 引用消息解析（放在 serialMerge 之前：每条排队消息各自记入 refStore 并解析引用，合并时不丢引用）
  //      preferMsgElements 命中时 SDK 只留 msg_elements 的原文和附件，丢掉 store 里的发送者；
  //      自己持有 store，紧接着补回 quote.entry，模型才知道被引用的是谁说的。
  const refStore = new MemoryRefIndexStore(500);
  bot.use(quoteRef({
    store: refStore,
    preferMsgElements: true,
  }));
  bot.use(quoteSenderFill(refStore, selfSent));

  // 8.9. 普通入站优先；私聊须先释放后台静默捕获，再进入同一会话。
  if (groupTurnHooks !== undefined) {
    bot.use(async (ctx, next) => {
      if (ctx.message.kind === 'group' && ctx.message.groupOpenid) {
        groupTurnHooks.onTurn(ctx.message.groupOpenid);
      } else if (ctx.message.kind === 'c2c' && ctx.message.senderId) {
        await groupTurnHooks.onDirectTurn?.(ctx.message.senderId);
      }
      await next();
    });
  }
  // 9. 并发串行 + 消息合并，按轮中消息设置处理私聊与显式 @bot。
  bot.use(serial.middleware);

  // 10. C2C 输入状态指示
  bot.use(typingIndicator());

  // 11. 附件下载（file 附件下载到本地，供 @提及 / 工具访问）
  bot.use(attachmentProcessor(config, logger));

  // 12. 上下文组装（将 history + quote + sender 组成 envelope）
  bot.use(envelopeFormatter({
    historyLimit: config.historyLimit,
    includeQuote: true,
    includeSender: true,
  }));
  return (peer, scope = 'group') => serial.isBusy(scope, peer);
}
