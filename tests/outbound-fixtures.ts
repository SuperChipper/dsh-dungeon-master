import { vi } from 'vitest';
import type { QQBotSender, StreamSessionLike } from '../src/transport/outbound-buffer.ts';
import type { Logger, ReplyTarget } from '../src/types.ts';

export const c2cTarget: ReplyTarget = { scope: 'c2c', targetId: 'user1', msgId: 'msg1' };
export const groupTarget: ReplyTarget = { scope: 'group', targetId: 'group1', msgId: 'msg1' };

export function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

export function createSession(): StreamSessionLike {
  return { update: vi.fn().mockResolvedValue(undefined), complete: vi.fn().mockResolvedValue(undefined) };
}

export function createBot(openStream = createSession): QQBotSender {
  return { sendMarkdown: vi.fn().mockResolvedValue(undefined), openStream: vi.fn(openStream) };
}
