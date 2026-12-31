import { vi, type Mock } from 'vitest';
import type { InlineKeyboard, InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import type { ChatScope, Logger, ReplyTarget } from '../src/types.ts';
import type { QuestionChannelManagerLike, QuestionChannelSenderLike } from '../src/features/question-channel.ts';

export interface SentMessage {
  text: string;
  opts?: { keyboard?: InlineKeyboard };
}

export const sessionKey = (scope: ChatScope, peerId: string) => `qqbot:app:${scope}:${peerId}`;

export function makeRecord(key: string, scope: ChatScope = 'c2c', targetId = 'x') {
  return { sessionKey: key, scope, replyTarget: { scope, targetId, msgId: 'm' } };
}

/** 各用例独立收件箱。默认按 scope + peerId 反查，用例可另设跨端会话映射。 */
export function channelFixture(
  overrides: Partial<QuestionChannelManagerLike> = {},
  sendMarkdown?: QuestionChannelSenderLike['sendMarkdown'],
): {
  manager: QuestionChannelManagerLike;
  sender: { sendMarkdown: Mock<QuestionChannelSenderLike['sendMarkdown']> };
  sent: SentMessage[];
  logger: Logger;
} {
  const sent: SentMessage[] = [];
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const manager: QuestionChannelManagerLike = {
    findBySessionId: () => undefined,
    getSessionRecord: (scope, peerId) => makeRecord(sessionKey(scope, peerId), scope),
    ...overrides,
  };
  const capture = async (_target: ReplyTarget, text: string, opts?: SentMessage['opts']) => {
    sent.push({ text, opts });
  };
  return { logger, manager, sent, sender: { sendMarkdown: vi.fn(sendMarkdown ?? capture) } };
}

export function makeEvent(data: string | undefined, peer: { user?: string; group?: string; member?: string }): InteractionEvent {
  return {
    id: 'i1',
    type: 1,
    version: 1,
    ...(peer.group ? { group_openid: peer.group } : {}),
    ...(peer.user ? { user_openid: peer.user } : {}),
    ...(peer.member ? { group_member_openid: peer.member } : {}),
    data: { type: 1, resolved: { ...(data !== undefined ? { button_data: data } : {}) } },
  } as InteractionEvent;
}
