/**
 * 出站事件解析 — 将 dsh session/event 归一化为强类型
 *
 * 原始事件（ctx.on('session/event') 回调参数）是弱类型：
 *   { type: string, data: Record<string, unknown> }
 * 这里把可识别的事件解析为 discriminated union，未知类型或字段缺失返回 undefined。
 */

import { readContextUsage, type ContextUsage } from '../features/compact-policy.ts';

/** 原始 dsh 事件（弱类型，来自 ctx.on('session/event')） */
export interface RawSessionEvent {
  type: string;
  data: Record<string, unknown>;
}

/** turn/end 事件的 reason 结构（兼容 error/failure/顶层 message 及 aborted hook 结构） */
export interface TurnEndReason {
  kind?: string;
  reason?: { kind?: string; reason?: string };
  error?: { message?: string; code?: string };
  failure?: { message?: string; code?: string };
  message?: string;
  code?: string;
}

/** assistant/chunk 事件（仅保留 text-delta） */
export interface ChunkEvent {
  type: 'assistant/chunk';
  text: string;
}

/** 一次结算的累计用量，inputTokens 不含缓存读取与缓存写入部分。 */
export interface MessageUsage {
  contextUsage?: ContextUsage;
  inputTokens: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

/** assistant/message 事件 */
export interface MessageEvent {
  type: 'assistant/message';
  content: Array<{ type: string; text?: string; name?: string }>;
  interrupted?: boolean;
  usage?: MessageUsage;
}

/** 本次请求之后的会话上下文大小：请求输入（含缓存命中与缓存写入）+ 本次输出 */
export function contextTokensOf(usage: MessageUsage): number {
  if (usage.contextUsage) return usage.contextUsage.promptTokens + usage.contextUsage.outputTokens;
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + (usage.outputTokens ?? 0);
}

/**
 * 一次模型请求的用量日志：每次工具往返都会重发整段上下文，要按请求看缓存命中率和这次调了什么工具，
 * 才分得清 token 是花在缓存失效、往返次数还是输出上。
 */
export function usageLogLine(sessionKey: string, usage: MessageUsage, content: MessageEvent['content']): string {
  const cache = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const total = usage.inputTokens + cache + cacheWrite;
  const hit = total === 0 ? 0 : Math.round((cache / total) * 100);
  const tools = content.filter((b) => b.type === 'tool-call' && b.name).map((b) => b.name);
  const cacheWritePart = cacheWrite > 0 ? ` cacheWrite=${cacheWrite}` : '';
  const context = usage.contextUsage ? ` context=${contextTokensOf(usage)}` : '';
  return `im-qqbot: usage key=${sessionKey} input=${usage.inputTokens} cache=${cache}${cacheWritePart} hit=${hit}% `
    + `output=${usage.outputTokens ?? 0} reasoning=${usage.reasoningTokens ?? 0} tools=${tools.join(',') || '-'}${context}`;
}

/** tool/call 事件 */
export interface ToolCallEvent {
  type: 'tool/call';
  callId: string;
  name: string;
  arguments: string;
}

/** tool/result 事件 */
export interface ToolResultEvent {
  type: 'tool/result';
  callId: string;
  /** 结果消息自带的失败标记（error 之外的另一条错误路径） */
  isError: boolean;
  error?: { name: string; code: string };
  /** 原始 data 透传给 presenter 做结构化展示 */
  raw: Record<string, unknown>;
}

/** turn/end 事件 */
export interface TurnEndEvent {
  type: 'turn/end';
  reason: TurnEndReason;
}

/** 出站事件联合类型 */
export type OutboundEvent =
  | ChunkEvent
  | MessageEvent
  | ToolCallEvent
  | ToolResultEvent
  | TurnEndEvent;

/**
 * 解析原始事件为强类型
 *
 * 未知类型或缺失关键字段时返回 undefined，由调用方直接跳过。
 */
export function parseEvent(raw: RawSessionEvent): OutboundEvent | undefined {
  switch (raw.type) {
    case 'assistant/chunk': {
      const chunk = (raw.data as { chunk?: { type?: string; text?: string } }).chunk;
      if (chunk === undefined || chunk.type !== 'text-delta' || !chunk.text) return undefined;
      return { type: 'assistant/chunk', text: chunk.text };
    }

    case 'assistant/message': {
      const data = raw.data as {
        interrupted?: boolean;
        message?: { content?: MessageEvent['content'] };
        usage?: Partial<MessageUsage>;
      };
      const message = data.message;
      if (message === undefined || !Array.isArray(message.content)) return undefined;
      const usage = data.usage;
      const contextUsage = readContextUsage(usage?.contextUsage);
      return {
        type: 'assistant/message',
        content: message.content,
        ...(data.interrupted === true ? { interrupted: true } : {}),
        ...(typeof usage?.inputTokens === 'number'
          ? {
            usage: {
              inputTokens: usage.inputTokens,
              ...(contextUsage ? { contextUsage } : {}),
              ...(typeof usage.outputTokens === 'number' ? { outputTokens: usage.outputTokens } : {}),
              ...(typeof usage.cacheReadTokens === 'number' ? { cacheReadTokens: usage.cacheReadTokens } : {}),
              ...(typeof usage.cacheWriteTokens === 'number' ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
              ...(typeof usage.reasoningTokens === 'number' ? { reasoningTokens: usage.reasoningTokens } : {}),
            },
          }
          : {}),
      };
    }

    case 'tool/call': {
      const data = raw.data as { callId?: string; name?: string; arguments?: string };
      if (!data.callId || !data.name) return undefined;
      return { type: 'tool/call', callId: data.callId, name: data.name, arguments: data.arguments ?? '' };
    }

    case 'tool/result': {
      const data = raw.data as {
        message?: { source?: { callId?: string }; isError?: boolean };
        error?: { name: string; code: string };
      };
      const callId = data.message?.source?.callId;
      if (!callId) return undefined;
      return {
        type: 'tool/result',
        callId,
        isError: data.message?.isError === true,
        error: data.error,
        raw: raw.data,
      };
    }

    case 'turn/end': {
      const reason = (raw.data as { reason?: TurnEndReason }).reason ?? {};
      return { type: 'turn/end', reason };
    }

    default:
      return undefined;
  }
}

/**
 * 从 turn/end reason 提取错误信息
 *
 * 兼容三种形态：error（新格式）、failure（旧格式）、顶层 message/code（最旧格式）。
 *
 * `blocked` 也要提取：宿主的 archived-session-gate 在 `agent/pre-step` 拒绝时
 * 以 `blocked` 收尾（典型是会话已归档），这一轮既没有 `user/message` 也没有
 * `error`，不在这里认领就完全不会出声。
 */
export function extractTurnError(reason: TurnEndReason): { code: string; message: string } | undefined {
  if (reason.kind === 'blocked') {
    return { code: 'TURN_BLOCKED', message: '本轮处理被阻止，未完成。' };
  }
  if (reason.kind !== 'error') return undefined;

  const detail = reason.error ?? reason.failure;
  return {
    code: detail?.code ?? reason.code ?? 'UNKNOWN',
    message: detail?.message ?? reason.message ?? 'unknown error',
  };
}

// ── agent/assistant-stream 实时流式帧（宿主 v2+） ──

/**
 * 归一化后的流式增量（`agent/assistant-stream` 瞬态帧，chunk 不进 session log）。
 */
export type StreamDelta =
  | { kind: 'attempt-start'; attemptId: string }
  | { kind: 'text-delta'; attemptId: string; text: string };

/**
 * 解析 `agent/assistant-stream` 的 payload（对齐 @deepseek-ai/dsh-agent 的
 * AssistantStreamFrame 最小契约，避免硬依赖）。
 *
 * 只归一化两类帧：start（新 attempt）与 chunk 的 text-delta（文本增量）。
 * reasoning-delta / tool-call-delta 不进用户消息；end 帧不处理——收尾由 durable
 * `assistant/message` / `turn/end` 事件负责。未知形态返回 undefined。
 */
export function parseStreamFrame(raw: unknown): { agentId: string; delta: StreamDelta } | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const agentId = (raw as { agent?: { id?: unknown } }).agent?.id;
  if (typeof agentId !== 'string' || !agentId) return undefined;

  const frame = (raw as { frame?: unknown }).frame;
  if (frame === null || typeof frame !== 'object') return undefined;
  const { type, attemptId } = frame as { type?: unknown; attemptId?: unknown };
  if (typeof attemptId !== 'string' || !attemptId) return undefined;

  if (type === 'start') {
    return { agentId, delta: { kind: 'attempt-start', attemptId } };
  }
  if (type === 'chunk') {
    const chunk = (frame as { chunk?: { type?: unknown; text?: unknown } | null }).chunk;
    if (chunk?.type !== 'text-delta' || typeof chunk.text !== 'string' || !chunk.text) return undefined;
    return { agentId, delta: { kind: 'text-delta', attemptId, text: chunk.text } };
  }
  return undefined;
}
