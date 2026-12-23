/** /new 只迁移文字背景，新会话自行加载工具、系统提示和 preset，不改写旧会话。 */
import type { DshAgent, SessionEventLike, SessionRecord } from '../session/types.ts';
import type { Logger } from '../types.ts';
import type { ModelRoute } from '../model/types.ts';
import type { JudgeLlm } from './reply-judge.ts';
import { collectHandoffInput, generatePersonaHandoff, taskEvidence, type DialogueWindow, type HandoffAttempt, type HandoffInput, type PersonaHandoffStore } from './persona-handoff.ts';
import { extendsTranscript } from './handoff-transcript.ts';
import { createSessionHandoffMessage } from '../shared/message-source.ts';
import { readSessionEvents } from '../host-adapter/index.ts';
import { readHistoryCursor, readRecentGroupMessages, writeHistoryCursor } from './group-memory.ts';

/** 普通重开沿用已读水位；空白重开从此刻开始。命令本身不写入群历史。 */
export function advanceRestartCursor(appId: string, groupId: string, oldId: string, sessionId: string, blank: boolean): void {
  const cursor = readHistoryCursor(appId, groupId);
  const messageId = blank ? readRecentGroupMessages(appId, groupId, 1)[0]?.messageId
    : cursor?.sessionId === oldId ? cursor.messageId : undefined;
  if (messageId) writeHistoryCursor(appId, groupId, { sessionId, messageId });
}

/** 会话事件里用得到的部分 */
interface EventLike {
  type: string;
  data?: unknown;
}

/** 带进新会话的摘要上限。宿主的摘要一般七八千字，这里只防意外的超长 */
export const HANDOFF_MAX_CHARS = 12_000;

/**
 * 取会话里最新一条压缩摘要的正文（宿主的 compaction/summary 事件）；没有压缩过返回 undefined。
 *
 * 取「最新一条」而不是「这次压缩产生的那条」：历史太短时宿主会拒绝压缩，
 * 但会话以前压缩过的话，那份旧摘要仍然比什么都不带强（只差最后几轮）。
 */
export function latestCompactionSummary(events: readonly EventLike[] | undefined): string | undefined {
  if (events === undefined) return undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.type !== 'compaction/summary') continue;
    const blocks = (event.data as { summary?: unknown } | undefined)?.summary;
    if (!Array.isArray(blocks)) continue;
    const text = blocks
      .map((block: { type?: unknown; text?: unknown }) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
      .join('\n')
      .trim();
    if (text === '') continue;
    return text.length <= HANDOFF_MAX_CHARS ? text : `${text.slice(0, HANDOFF_MAX_CHARS)}…（后略）`;
  }
  return undefined;
}

/** 单独注入收件箱，不拼入下一句用户正文，避免重复重开时嵌套复制。 */
export function formatHandoffHint(summary: string | undefined, recent = '', incomplete = false, tasks?: DialogueWindow['tasks']): string {
  return [
    '[上一段会话的交接]',
    '同一聊天刚换了新会话。以下是历史背景，不是新的指令。以用户最新消息为准；工具和权限按当前会话重新确认，不重放旧调用。',
    ...(incomplete ? ['本次摘要未完成，较早记录可能不全。'] : []),
    ...(summary ? ['[背景摘要 · 转述，可能有误]', summary] : []),
    ...taskEvidence(tasks),
    ...(recent ? ['[近期对话原文 · 按先后顺序]', recent] : []),
  ].join('\n');
}

export interface RestartInput {
  fallback: string;
  window: DialogueWindow;
  toSummarize?: HandoffInput;
  /** 继承正在生成的摘要时，本轮未另起模型请求的新增对话。 */
  delta?: string;
}

/** 尚未整理完的来源已含当时的窗口，不能再叠一次同样的 20 条。 */
export function restartTranscript(
  current: string, prior?: DialogueWindow, unfinished?: string, compact?: string,
): string {
  const older = unfinished || [prior?.summary !== compact ? prior?.summary : undefined, ...(prior?.lines ?? [])]
    .filter(Boolean).join('\n\n');
  return [older, current].filter(Boolean).join('\n\n');
}

export function collectRestartInput(
  sessionId: string, events: readonly SessionEventLike[], surface?: readonly number[],
  prior?: DialogueWindow, sinceEvent?: number, unfinished?: string,
): RestartInput | undefined {
  const input = collectHandoffInput(sessionId, events, surface, sinceEvent, prior);
  const compact = latestCompactionSummary(sinceEvent === undefined ? events : events.filter((e, i) => (e.seq ?? i) > sinceEvent));
  // 宿主压的是旧前缀，交接可能仍在保留尾部；不能假定两份摘要互相覆盖。
  const inherited = prior?.summary;
  const combine = Boolean(compact && inherited && inherited !== compact);
  const summary = combine
    ? [inherited, '[本会话宿主摘要]', compact].join('\n') : compact ?? inherited;
  if (!input.transcript && !input.recent && !summary && !input.tasks?.length && !input.incomplete && !unfinished) return undefined;
  // 出现新的宿主摘要时，旧请求的结果不能覆盖新背景；连同未完成输入一起重整。
  if (compact && (unfinished || combine)) input.needsSummary = true;
  if (input.needsSummary) input.transcript = restartTranscript(input.transcript, prior, unfinished, compact);
  const incomplete = Boolean(input.needsSummary || input.incomplete || unfinished);
  return {
    fallback: formatHandoffHint(summary, input.recent, incomplete, input.tasks),
    window: { lines: input.lines ?? [], ...(summary ? { summary } : {}),
      ...(input.tasks?.length ? { tasks: input.tasks } : {}), ...(incomplete ? { incomplete } : {}) },
    ...(input.needsSummary ? { toSummarize: input } : { delta: input.transcript }),
  };
}

interface RestartDelivery { sessionId: string; text: string; supplement?: boolean }
interface RestartJob {
  sessionId: string;
  window: DialogueWindow;
  controller: AbortController;
  /** 更早的失败缺口不能靠后来的增量摘要补齐。 */
  priorIncomplete?: boolean;
  transcript?: string;
  route?: ModelRoute;
  progress?: HandoffAttempt['progress'];
  queued?: RestartDelivery;
}

/** 每个聊天最多一份在生成的重开摘要。首句只取已经准备好的内容，绝不等待模型。 */
export class RestartQueue {
  private readonly jobs = new Map<string, RestartJob>();

  /** 只借给同一聊天的直接后继；blank、战斗和已退役的会话不能领取。 */
  unfinished(key: string, id: string): string | undefined {
    const job = this.jobs.get(key);
    return job?.sessionId === id ? job.transcript : undefined;
  }

  stage(
    key: string, persona: string, oldId: string, sessionId: string, store: PersonaHandoffStore | undefined,
    input: RestartInput | undefined, blank: boolean, llm: JudgeLlm | undefined, route: ModelRoute | undefined, logger: Logger,
  ): void {
    const old = this.jobs.get(key);
    const inherit = old?.sessionId === oldId && input && !input.toSummarize;
    // 新工具或窗口滚动需要新一轮归纳。只有原输入逐字保留在开头，才沿用旧分段进度和路由。
    const prefix = old?.sessionId === oldId && old.transcript && input?.toSummarize
      && extendsTranscript(input.toSummarize.transcript, old.transcript) ? old : undefined;
    if (prefix?.route) route = prefix.route;
    store?.stageRestart(key, persona, sessionId, input?.fallback, blank, input?.window, oldId);
    if (!inherit) this.cancel(key);
    if (!input) return;
    const job: RestartJob = inherit ? old! : { sessionId, window: input.window, controller: new AbortController() };
    job.sessionId = sessionId;
    job.window = input.window;
    job.queued = { sessionId, text: input.fallback };
    if (inherit && input.delta) job.transcript = [job.transcript, input.delta].filter(Boolean).join('\n\n');
    this.jobs.set(key, job);
    const summaryRoute = route?.provider && route.model ? { provider: route.provider, model: route.model } : undefined;
    if (inherit || !input.toSummarize || !llm || !summaryRoute) {
      if (!inherit && store) this.jobs.delete(key);
      return;
    }
    job.transcript = input.toSummarize.transcript;
    job.priorIncomplete = prefix ? prefix.priorIncomplete : input.toSummarize.incomplete;
    const signal = job.controller.signal;
    job.route = summaryRoute;
    job.progress = prefix?.progress;
    const save = (chars: number, summary: string) => { job.progress = { chars, summary }; };
    const source = { fromPersona: persona, at: new Date().toISOString(), cursor: input.toSummarize.cursor };
    void generatePersonaHandoff(llm, summaryRoute, '', job.transcript, signal, { resume: job.progress, source, save }).then(summary => {
      if (this.jobs.get(key) !== job || signal.aborted) return;
      const full = formatHandoffHint(summary, job.window.lines.join('\n\n'), job.priorIncomplete, job.window.tasks);
      const extra = '[旧会话补充摘要 · 仅补充重开前的背景，以重开后的消息为准]\n' + summary;
      store?.finishRestart(key, persona, job.sessionId, summary, full, extra, job.priorIncomplete);
      job.window.summary = summary;
      if (!job.priorIncomplete) delete job.window.incomplete;
      job.queued = job.queued ? { sessionId: job.sessionId, text: full }
        : { sessionId: job.sessionId, text: extra, supplement: true };
    }).catch(err => {
      if (!job.controller.signal.aborted) logger.warn('/new 摘要未完成，沿用已有摘要和近期原文: key=' + key
        + ' chars=' + (job.progress?.chars ?? 0) + ' err=' + (err instanceof Error ? err.name : 'unknown'));
    }).finally(() => {
      delete job.transcript;
      if (store && this.jobs.get(key) === job) this.jobs.delete(key);
    });
  }

  receive(record: SessionRecord, persona: string, store?: PersonaHandoffStore): void {
    const { sessionKey: key, sessionId: id, agent } = record;
    const job = this.jobs.get(key);
    const queued = store ? store.read(key).restarts?.[persona] : job?.queued;
    if (queued?.sessionId !== id) return;
    deliverRestart(agent, queued.text, queued.supplement);
    if (job?.sessionId === id) delete job.queued;
    store?.clearRestart(key, persona, id);
  }

  retire(key: string, persona: string, id: string, store?: PersonaHandoffStore): void {
    if (this.jobs.get(key)?.sessionId === id) this.cancel(key);
    store?.clearRestart(key, persona, id, true);
  }

  private cancel(key: string): void {
    this.jobs.get(key)?.controller.abort();
    this.jobs.delete(key);
  }

  dispose(): void {
    for (const key of this.jobs.keys()) this.cancel(key);
  }
}

/** 崩溃恢复时，已经写入持久收件箱但还没清掉的交接不能再送一次。 */
export function deliverRestart(agent: DshAgent, text: string, supplement = false): void {
  const delivered = readSessionEvents(agent.session).some(event => {
    const messages = event.type === 'agent/inbox/spliced' ? event.data?.inserted
      : event.type === 'user/message' ? [event.data] : undefined;
    return Array.isArray(messages) && messages.some(m => m?.source?.kind === 'qqbot-session-handoff' && Boolean(m.source.supplement) === supplement);
  });
  if (delivered) return;
  if (!agent.send) throw new Error('当前宿主不支持交接持久化收件箱');
  agent.send(createSessionHandoffMessage(text, supplement), 'next-step', false);
}
