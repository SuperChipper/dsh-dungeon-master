import { BlockAssembler, createUserMessage, type ContentBlock, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { QQBOT_MESSAGE_SOURCE } from '../shared/message-source.ts';
import type { Logger } from '../types.ts';

/** llm 服务里打分用到的部分 */
export interface JudgeLlm {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{
    context?: { contextWindow?: number };
    inputModalities?: readonly string[];
    reasoning?: { efforts: ReadonlyArray<{ id: string; name: string }>; defaultEffort?: string };
  } | undefined>;
}

export interface JudgeLine {
  /** 发送者昵称；bot 自己说的话为 undefined */
  sender?: string;
  text: string;
  timestamp: number;
}

/** 推理档位按这个顺序找最低档（id 或名字里含这些词） */
const LOW_EFFORT_HINTS = ['none', 'off', 'disable', 'minimal', 'min', 'low', 'fast'];

/** 从模型支持的档位里挑最低的；挑不出来就不传（用 provider 默认） */
export function pickLowestEffort(efforts: ReadonlyArray<{ id: string; name: string }>): string | undefined {
  for (const hint of LOW_EFFORT_HINTS) {
    const hit = efforts.find((e) => e.id.toLowerCase().includes(hint) || e.name.toLowerCase().includes(hint));
    if (hit !== undefined) return hit.id;
  }
  return undefined;
}

export function judgeClock(ts: number): string {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

/** 无工具、单条用户消息。不在这里记录内容，私聊复核也共用这条调用路径。 */
export async function generateJudgeText(llm: JudgeLlm, input: {
  provider: string; model: string; effort?: string; signal: AbortSignal;
  system: string; content: ContentBlock[]; maxTokens: number;
}) {
  const { provider, model, effort, signal, system, content, maxTokens } = input;
  const assembler = new BlockAssembler();
  let finishReason: Extract<StreamChunk, { type: 'finish' }>['reason'] | undefined;
  for await (const chunk of llm.stream({
    provider, model, system, signal, maxTokens,
    ...(effort !== undefined ? { reasoningEffort: effort as GenerateOptions['reasoningEffort'] } : {}),
    messages: [createUserMessage({ content, source: QQBOT_MESSAGE_SOURCE })],
  })) {
    assembler.push(chunk);
    if (chunk.type === 'finish') finishReason = chunk.reason;
  }
  const text = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join(' ');
  return { text, finishReason };
}

/** 只有打分调用可记录解析失败的输出片段。截断时仍尝试解析已生成的完整分数。 */
export function parseJudgment<T>(
  name: 'reply-judge' | 'note-judge', logger: Logger,
  { text, finishReason }: Awaited<ReturnType<typeof generateJudgeText>>,
  parse: (text: string) => T | undefined,
): T | undefined {
  if (finishReason?.kind === 'error') {
    logger.warn(`${name}: 打分失败 (${finishReason.failure.code}): ${finishReason.failure.message}`);
    return undefined;
  }
  if (finishReason?.kind === 'aborted') {
    logger.warn(`${name}: 打分超时或中断: ${finishReason.failure.message}`);
    return undefined;
  }
  const score = parse(text);
  if (score === undefined) {
    const reason = finishReason?.kind === 'max-tokens' ? '思考耗尽 maxTokens，未产出完整打分' : '解析不出打分';
    logger.warn(`${name}: ${reason}: ${text.slice(0, 120)}`);
  }
  return score;
}
