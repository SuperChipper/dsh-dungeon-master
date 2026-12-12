import type { SessionRecord } from './types.ts';

const RECENT_SENDERS_MAX = 12;

export function noteSender(record: SessionRecord, senderId: string): void {
  const list = record.recentSenders ?? [];
  list.push({ id: senderId, at: Date.now() });
  if (list.length > RECENT_SENDERS_MAX) list.splice(0, list.length - RECENT_SENDERS_MAX);
  record.recentSenders = list;
}

/** windowMs 内给这个会话发过消息的人 */
export function recentSenderIds(record: SessionRecord, windowMs: number, now = Date.now()): string[] {
  return [...new Set((record.recentSenders ?? []).filter((s) => now - s.at <= windowMs).map((s) => s.id))];
}
