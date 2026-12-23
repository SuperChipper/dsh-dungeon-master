import type { HandoffAttempt } from './persona-handoff.ts';

/** 单次工具输出保留开头的请求信息和结尾的结果、报错。任务 ID 从截断前的原文另取。 */
export const TOOL_RESULT_CHARS = 5_000;
const OLD_PENDING_CHARS = 48_000;

export function clipEvidence(text: string, limit: number, label: string): string {
  if (text.length <= limit) return text;
  const marker = `\n[${label}过长，原长 ${text.length} 字符，省略中段]\n`;
  const half = Math.floor((limit - marker.length) / 2);
  const head = /[\uD800-\uDBFF]/.test(text[half - 1]!) ? half - 1 : half;
  const tail = /[\uDC00-\uDFFF]/.test(text[text.length - half]!) ? half - 1 : half;
  return text.slice(0, head) + marker + text.slice(-tail);
}

/** 进度只适用于完全相同的字符前缀，不能把改写过的记录按原字符位置跳过。 */
export function extendsTranscript(current: string, prefix: string): boolean {
  return current === prefix || current.startsWith(prefix + '\n\n');
}

/** 同会话重试只追加增量，跨会话合并时按时间顺序保留一份有界的失败记录。 */
export function prepareAttempt(attempt: HandoffAttempt, pending: HandoffAttempt): void {
  const current = attempt.transcript;
  const same = pending.cursor.sessionId === attempt.cursor.sessionId && pending.fromPersona === attempt.fromPersona;
  const offset = pending.currentOffset ?? 0;
  if (same && extendsTranscript(current, pending.transcript.slice(offset))) {
    attempt.transcript = pending.transcript.slice(0, offset) + current;
    attempt.currentOffset = offset;
    attempt.progress = pending.progress;
    attempt.incomplete ||= pending.incomplete;
    return;
  }
  const done = pending.progress;
  const draft = done
    ? `[已读 ${done.chars} 字符的分段草稿，未发布]\n${done.summary}` : '';
  const remainder = pending.transcript.slice(done?.chars ?? 0);
  const evidence = clipEvidence(remainder, OLD_PENDING_CHARS, '旧失败记录');
  if (pending.incomplete || evidence !== remainder) attempt.incomplete = true;
  const prefix = [
    `[较早的未完成交接 · ${pending.at} · ${pending.fromPersona} · ${JSON.stringify(pending.cursor)}]`,
    draft, evidence,
    `[本次记录 · ${attempt.at} · ${attempt.fromPersona} · 以下为较新记录]`,
  ].filter(Boolean).join('\n\n');
  attempt.transcript = prefix + '\n' + current;
  attempt.currentOffset = prefix.length + 1;
}
