import type { SessionEventLike, TokenUsageStats } from './types.ts';

/** 宿主生成的 runtime-context 快照也是 user/message 事件，统计和导出时要和真正的用户消息分开 */
export function isRuntimeContextEvent(event: SessionEventLike): boolean {
  const body = (event.data ?? event.message ?? event) as { source?: { kind?: unknown } };
  return body.source?.kind === 'runtime-context';
}

// 消息数和导出共用可见范围，避免把 DM 快照当作用户消息发到群里。
function messageRole(event: SessionEventLike): string | undefined {
  if (event.type === 'assistant/message') return '助手';
  if (event.type === 'user/message' && !isRuntimeContextEvent(event)) return '用户';
  return undefined;
}

export function countMessages(events: readonly SessionEventLike[]): number {
  let count = 0;
  for (const event of events) {
    if (messageRole(event)) count++;
  }
  return count;
}

export function tokenUsage(events: readonly SessionEventLike[]): TokenUsageStats {
  const stats: TokenUsageStats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  for (const event of events) {
    if (event.type !== 'assistant/message') continue;
    const usage = extractEventUsage(event);
    if (!usage) continue;
    stats.input += usage.input;
    stats.output += usage.output;
    stats.cacheRead += usage.cacheRead;
    stats.cacheWrite += usage.cacheWrite;
  }

  return stats;
}

export function sessionMarkdown(sessionId: string, events: readonly SessionEventLike[]): string {
  if (events.length === 0) return '';
  const lines = ['# QQ 会话导出\n', `> session: ${sessionId}\n`];
  for (const event of events) {
    const role = messageRole(event);
    if (!role) continue;
    const text = extractEventMessageText(event);
    if (text) lines.push(`## ${role}\n\n${text}\n`);
  }
  return lines.join('\n');
}

function extractEventUsage(event: SessionEventLike): TokenUsageStats | undefined {
  const dataUsage = (event.data as { usage?: Record<string, unknown> } | undefined)?.usage;
  const legacyUsage = event.usage as Record<string, unknown> | undefined;
  const raw = dataUsage ?? legacyUsage;
  if (!raw || typeof raw !== 'object') return undefined;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    input: num(raw.inputTokens ?? raw.input),
    output: num(raw.outputTokens ?? raw.output),
    cacheRead: num(raw.cacheReadTokens ?? raw.cacheRead),
    cacheWrite: num(raw.cacheWriteTokens ?? raw.cacheWrite),
  };
}

function extractEventMessageText(event: SessionEventLike): string {
  const data = event.data as {
    message?: SessionEventLike['message'];
    content?: Array<{ type: string; text?: string }>;
  } | undefined;
  const message = data?.message
    ?? (Array.isArray(data?.content) ? { content: data.content } : undefined)
    ?? event.message;
  const blocks = message?.content;
  if (!blocks || !Array.isArray(blocks)) return '';

  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}
