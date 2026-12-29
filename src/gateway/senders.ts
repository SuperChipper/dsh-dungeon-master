/**
 * 网关出站发送适配：被动回复限额管控、per-peer 队列节拍、群内 @ 还原、
 * 媒体引用索引登记与机器人群发言归档。
 */
import type { QQBot } from '@tencent-connect/qqbot-nodejs';
import type { ImQQBotConfig } from '../config.ts';
import type { ReplyTarget } from '../types.ts';
import type { QQBotSender } from '../transport/outbound-buffer.ts';
import { PeerSendQueue } from '../transport/peer-send-queue.ts';
import { ReplyLimiter } from '../transport/reply-limiter.ts';
import { resolveReplyTarget, sendResolvedMarkdown } from '../transport/reply-target.ts';
import { mediaQuoteText, mediaRefIdx, type SelfSentIndex } from '../transport/self-sent.ts';
import { appendBotMessage, resolveBotSenderName, type BotPersonaNameSource } from '../features/group-memory.ts';
import { renderOutboundMentions } from '../features/member-mention.ts';
import { getSenderAliases } from '../features/sender-alias.ts';
import type { MediaSenderLike } from '../media/send-file-tool.ts';

export type GatewayBotSendLike = Pick<
  QQBot,
  'sendMarkdown' | 'send' | 'openStream' | 'sendImage' | 'sendVideo' | 'sendVoice' | 'sendFile'
>;

export interface GatewaySendersDeps {
  bot: GatewayBotSendLike;
  config: Pick<ImQQBotConfig, 'appId'>;
  manager: { personaStore?: BotPersonaNameSource };
  selfSent: Pick<SelfSentIndex, 'record'>;
}

export interface GatewaySenders {
  sender: QQBotSender;
  mediaSender: MediaSenderLike;
  rawSendVoice: (target: ReplyTarget, source: { localPath?: string }) => Promise<Awaited<ReturnType<QQBot['sendVoice']>>>;
  rememberMedia: <T>(
    target: ReplyTarget,
    kind: Parameters<typeof mediaQuoteText>[0],
    caption: string | undefined,
  ) => (result: T) => T;
  archiveBotMessage: (target: ReplyTarget, content: string, result: unknown) => void;
  sendQueue: PeerSendQueue;
  dispose: () => void;
}

/** 构造文本/流式/媒体发送适配器和群聊自动归档勾子 */
export function createGatewaySenders(deps: GatewaySendersDeps): GatewaySenders {
  const { bot, config, manager, selfSent } = deps;
  const replyLimiter = new ReplyLimiter({ limit: 4 });
  const sendQueue = new PeerSendQueue();

  // 群里模型写的 @#U3 在这里换成真正的 @（编号 → openid 用同一张别名表）
  const withMentions = (target: { scope: string; targetId: string }, content: string): string =>
    target.scope === 'group'
      ? renderOutboundMentions(content, (alias) => getSenderAliases().resolve(config.appId, target.targetId, alias))
      : content;

  const archiveBotMessage = (target: ReplyTarget, content: string, result: unknown): void => {
    if (!target.targetId) return;
    appendBotMessage(config.appId, target.scope, target.targetId, {
      content,
      senderName: resolveBotSenderName(target.targetId, manager.personaStore, target.scope),
      result,
    });
  };

  const sender: QQBotSender = {
    sendMarkdown: (target, content, opts) => sendQueue.run(target,
      () => sendResolvedMarkdown(bot as QQBot, resolveReplyTarget(target, replyLimiter, true), withMentions(target, content), opts))
      .then((result) => {
        archiveBotMessage(target, content, result);
        return result;
      }),
    openStream: (target) => {
      const stream = sendQueue.stream(target, () => bot.openStream({
        target: { scope: target.scope, targetId: target.targetId, msgId: target.msgId as string },
      }));
      if (target.scope !== 'c2c') return stream;
      // update 传的是累计全文。只有成功关闭才记最后一次已送达的内容。
      let delivered = '';
      let completion: Promise<unknown> | undefined;
      return {
        async update(text) {
          const result = await stream.update(text);
          delivered = text;
          return result;
        },
        complete: () => completion ??= stream.complete().then(result => {
          if (delivered) archiveBotMessage(target, delivered, result);
          return result;
        }),
      };
    },
  };

  // 媒体发送不走 onMessageSent，结果里的 ref_idx 自己记，群友引用表情/配图时才认得出是 bot 发的；群聊同时写入归档
  const rememberMedia = <T,>(
    target: ReplyTarget,
    kind: Parameters<typeof mediaQuoteText>[0],
    caption: string | undefined,
  ) => (result: T): T => {
    const text = mediaQuoteText(kind, caption);
    selfSent.record(mediaRefIdx(result), text);
    archiveBotMessage(target, text, result);
    return result;
  };

  const rawSendVoice = (target: ReplyTarget, source: { localPath?: string }, signal?: AbortSignal) =>
    sendQueue.run(target, () => bot.sendVoice(resolveReplyTarget(target, replyLimiter, false), source), true, signal);

  const mediaSender: MediaSenderLike = {
    sendImage: (target, source, opts, signal) => sendQueue.run(target, () => bot.sendImage(resolveReplyTarget(target, replyLimiter, false), source, opts), false, signal)
      .then(rememberMedia(target, '图片', opts?.content)),
    sendVideo: (target, source, opts, signal) => sendQueue.run(target, () => bot.sendVideo(resolveReplyTarget(target, replyLimiter, false), source, opts), false, signal)
      .then(rememberMedia(target, '视频', opts?.content)),
    sendVoice: (target, source, signal) => rawSendVoice(target, source, signal)
      .then(rememberMedia(target, '语音', undefined)),
    sendFile: (target, source, opts, signal) => sendQueue.run(target, () => bot.sendFile(resolveReplyTarget(target, replyLimiter, false), source, opts), false, signal)
      .then(rememberMedia(target, '文件', opts?.content?.trim() ? opts.content : opts?.fileName)),
  };

  return {
    sender,
    mediaSender,
    rawSendVoice,
    rememberMedia,
    archiveBotMessage,
    sendQueue,
    dispose: () => sendQueue.dispose(),
  };
}
