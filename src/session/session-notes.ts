/** 笔记检索、注入与回合结算。 */
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { renderNoteStats, type NoteStatsView } from '../features/note-stats.ts';
import { DEFAULT_PERSONA_ID, resolvePersonaNames } from '../features/persona-store.ts';
import type { JudgeLine } from '../features/reply-judge.ts';
import { onHostAgentPreStep, onHostToolsPostExecute, readSessionEvents } from '../host-adapter/index.ts';
import { sanitizePseudoToolText } from '../media/pseudo-sticker-call.ts';
import { collectJudgeLines } from '../middleware/reply-decider.ts';
import { deriveProjectsFromCwd } from '../notes/note-metadata.ts';
import { noteMuteStatus } from '../notes/note-metrics.ts';
import { chatKeyOf, planNoteInjection, type NoteHit, type NoteQueryContext } from '../notes/notes-store.ts';
import {
  boundedRecall,
  noteRevisionKey,
  operationQueryTerms,
  RecallTurnState,
  toolOperationEvidence,
} from '../notes/operation-recall.ts';
import { createNotesRecallMessage, QQBOT_MESSAGE_SOURCE, summarizeNotesHint } from '../shared/message-source.ts';
import type { ChatScope } from '../types.ts';
import type { SessionManager, SessionRuntime } from './session-manager.ts';
import type { DshAgent, SessionEventLike, SessionRecord } from './types.ts';

/** 登记了注入却迟迟没等到轮次结束时，多久之后作废 */
const NOTE_INJECTION_TTL_MS = 30 * 60_000;

/** 已经拼进消息、还没等到轮次结束的一次笔记注入 */
interface PendingNoteInjection {
  query: string;
  at: number;
  campaignRunning: boolean;
  hits: NoteHit[];
  /** 每段实际注入的正文（截断后），与 hits 一一对应 */
  snippets: string[];
  /** 入站时采集的最近群聊上下文（不含当前消息） */
  contextLines?: JudgeLine[];
}

/** 轮次结束时由出站路由器传回的本轮实际产出，供笔记相关性打分参考 */
export interface NoteTurnSummary {
  reply?: string;
  toolsUsed?: readonly string[];
}

/** 入站暂存的共享笔记召回参数，由 agent/pre-step 在真正进入模型步骤时独立注入 */
export interface StagedNoteRecall {
  query: string;
  operations: readonly string[];
  scope: ChatScope;
  peerId: string;
  messageId?: string;
  steered: boolean;
}

function cleanUserEventText(raw: string): string {
  const currentIdx = raw.lastIndexOf('[Current message]');
  let afterNotes = currentIdx >= 0 ? raw.slice(currentIdx + '[Current message]'.length) : raw;
  for (const noteTail of ['更多用 qqbot_notes(action="search")。）', '要看更多用 qqbot_notes_search。）']) {
    const at = afterNotes.lastIndexOf(noteTail);
    if (at >= 0) afterNotes = afterNotes.slice(at + noteTail.length);
  }
  return afterNotes
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return t !== ''
        && !t.startsWith('- Image:')
        && !t.startsWith('- Video:')
        && !t.startsWith('- File:')
        && !t.startsWith('- Voice:')
        && !t.startsWith('[图片已原生附上')
        && !t.startsWith('[图片未原生注入')
        && !t.startsWith('[本地表情库]')
        && !t.startsWith('[转发聊天记录里的图片]');
    })
    .join(' ')
    .trim();
}

/** 私聊没有群记忆文件，从会话历史里取本轮之前的最近几句对话作为打分背景 */
function recentSessionLines(agent: DshAgent | undefined, limit: number): JudgeLine[] {
  try {
    const events = readSessionEvents(agent?.session);
    if (events.length === 0 || limit <= 0) return [];
    type Message = { content?: Array<{ type: string; text?: string }>; source?: { kind?: string } };
    const readMsg = (event: SessionEventLike) => {
      const data = (event.data ?? event) as Message & { message?: Message };
      const message = data.message ?? data;
      const source = message.source ?? data.source;
      const text = message.content?.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n').trim() ?? '';
      return { kind: source?.kind, text };
    };
    let cut = events.length;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.type !== 'user/message') continue;
      const { kind } = readMsg(ev);
      if (kind === undefined || kind === 'user') {
        cut = i;
        break;
      }
    }
    const lines: JudgeLine[] = [];
    for (let i = cut - 1; i >= 0 && lines.length < limit; i--) {
      const ev = events[i]!;
      if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue;
      const { kind, text } = readMsg(ev);
      if (!text) continue;
      if (ev.type === 'user/message') {
        if (kind !== undefined && kind !== 'user') continue;
        const cleaned = cleanUserEventText(text);
        if (cleaned) lines.unshift({ sender: '对方', text: cleaned, timestamp: 0 });
      } else {
        const cleaned = sanitizePseudoToolText(text).trim();
        if (cleaned && !cleaned.startsWith('💭')) lines.unshift({ text: cleaned, timestamp: 0 });
      }
    }
    return lines;
  } catch {
    return [];
  }
}

const DND_NOTE_HINT_RE = /dnd|d&d|跑团|trpg|5e|地下城|团规|车卡|法术|模组/i;

/**
 * 跑团活跃期自动召回降噪：只允许显式标注 `scenes: [dnd]` 的笔记，或未标 scene 但文件名/标题/触发词
 * 明显属于跑团领域的历史共享笔记；屏蔽日常闲聊、表情包、观察日记等无关笔记自动打断（手动搜索不受影响）。
 */
export function isDndAutoRecallCandidate(hit: Pick<NoteHit, 'file' | 'heading' | 'meta'>): boolean {
  const scenes = hit.meta?.scope.scenes;
  if (scenes !== undefined && scenes.length > 0) {
    return scenes.includes('dnd');
  }
  const corpus = [hit.file, hit.heading, ...(hit.meta?.triggers ?? [])].join(' ');
  return DND_NOTE_HINT_RE.test(corpus);
}

type Bot = Pick<SessionManager,
  'sessionKey' | 'dndService' | 'personaStore' | 'notesStore' | 'toolAccess' | 'getEffectiveModel'
  | 'findByAgent' | 'mediaReview' | 'notesHint' | 'noteMetrics' | 'noteJudge'>;
type State = Pick<SessionRuntime,
  'sessions' | 'config' | 'logger' | 'ctx'>;

export class SessionNotes {
  private readonly pendingNoteInjections = new Map<string, PendingNoteInjection>();
  private readonly operationRecalls = new Map<string, RecallTurnState>();
  private readonly stagedNoteRecalls = new Map<string, StagedNoteRecall & { stagedAt: number }>();

  constructor(private readonly bot: Bot, private readonly state: State) {}

  dispose(): void {
    this.stagedNoteRecalls.clear();
    this.pendingNoteInjections.clear();
    this.operationRecalls.clear();
  }

  /** 构造当前会话的笔记检索范围上下文 */
  buildNoteQueryContext(
    scope: ChatScope,
    peerId: string,
    options?: { record?: SessionRecord; agent?: DshAgent; sharedOnly?: boolean },
  ): NoteQueryContext {
    const key = this.bot.sessionKey(scope, peerId);
    const record = options?.record ?? this.state.sessions.get(key);
    const campaignRunning = options?.sharedOnly ?? (this.bot.dndService?.active(key) !== undefined);
    const scenes: NoteQueryContext['scenes'] = campaignRunning ? [scope, 'dnd'] : [scope];

    const persona = this.bot.personaStore?.current(peerId, scope) ?? this.bot.personaStore?.defaultPersona?.(scope);

    const sessionCwd = (options?.agent ?? record?.agent)?.session?.header?.cwd;
    const workspaceRoot = this.bot.notesStore?.root ? dirname(this.bot.notesStore.root) : (this.state.config.cwd || process.cwd());
    const projects = deriveProjectsFromCwd(sessionCwd, workspaceRoot);

    const owner = this.state.config.ownerOpenid?.trim() ?? '';
    const isOwnerChat = scope === 'c2c' && owner !== '' && peerId === owner;
    const hasFullAccess = this.bot.toolAccess === undefined || this.bot.toolAccess.isFullAccess({ scope, peerId });
    const allowQueryProjectMatch = isOwnerChat || hasFullAccess;

    const route = this.bot.getEffectiveModel(scope, peerId)
      ?? record?.agent?.session?.requestHeader?.()?.config
      ?? {
        provider: scope === 'group' ? (this.state.config.groupProvider || this.state.config.provider) : this.state.config.provider,
        model: scope === 'group' ? (this.state.config.groupModel || this.state.config.model) : this.state.config.model,
      };
    const models = [
      route.provider,
      route.model,
      route.provider && route.model ? `${route.provider}/${route.model}` : undefined,
    ].filter((v): v is string => typeof v === 'string' && v.trim() !== '');

    return {
      chatKey: chatKeyOf(scope, peerId),
      ...(options?.sharedOnly === undefined ? {} : { sharedOnly: options.sharedOnly }),
      ...(projects.length === 0 ? {} : { projects }),
      allowQueryProjectMatch,
      personas: persona ? resolvePersonaNames(persona) : [DEFAULT_PERSONA_ID],
      scenes,
      ...(models.length === 0 ? {} : { models }),
    };
  }

  /** 暂存一条入站消息的笔记召回参数，等待 agent/pre-step 进入模型步骤时检索并独立注入 */
  stageNoteRecall(messageId: string, spec: StagedNoteRecall): void {
    const now = Date.now();
    const map = this.stagedNoteRecalls;
    for (const [id, entry] of map) {
      if (now - entry.stagedAt > NOTE_INJECTION_TTL_MS) map.delete(id);
    }
    if (!messageId || (spec.query.trim() === '' && spec.operations.length === 0)) return;
    map.set(messageId, { ...spec, stagedAt: now });
  }

  /** 提交前取消或失败时撤销已暂存的笔记召回 */
  unstageNoteRecall(messageId: string): void {
    if (!messageId) return;
    this.stagedNoteRecalls.delete(messageId);
  }

  /** All recall routes share scope checks, revision dedup and a turn-wide rendered-character budget. */
  async notesHint(query: string, scope: ChatScope, peerId: string, messageId?: string, preservePending = false,
    operations: readonly string[] = [], signal?: AbortSignal): Promise<string> {
    const key = this.bot.sessionKey(scope, peerId);
    if (!preservePending || !this.operationRecalls.has(key)) {
      this.operationRecalls.set(key, new RecallTurnState(query, operations));
      this.pendingNoteInjections.delete(key);
    }
    const state = this.operationRecalls.get(key)!;
    const operationQuery = [query, operationQueryTerms(operations)].filter(Boolean).join('\n');
    return this.recallAtOperation(operationQuery, operations, scope, peerId, state, messageId, signal,
      operations.length && state.usedChars === 0 ? 0.6 : 1);
  }

  async recallAtOperation(query: string, operations: readonly string[], scope: ChatScope, peerId: string,
    state: RecallTurnState, messageId?: string, signal?: AbortSignal, budgetFraction = 1): Promise<string> {
    const key = this.bot.sessionKey(scope, peerId);
    const notes = this.state.config.notes;
    if (!this.bot.notesStore || !notes?.autoInject || (!query.trim() && !operations.length)) return '';
    if (this.state.config.dnd?.combatAgent?.enabled && this.bot.dndService?.active(key)?.campaign.initiative) return '';
    return state.serialize(async () => {
      if (signal?.aborted || this.operationRecalls.get(key) !== state || Date.now() - state.createdAt > NOTE_INJECTION_TTL_MS) return '';
      const maxChars = scope === 'group' && (notes.groupInjectMaxChars ?? 0) > 0 ? notes.groupInjectMaxChars! : notes.injectMaxChars;
      const remaining = Math.floor(maxChars * budgetFraction) - state.usedChars;
      if (remaining <= 0) return '';
      const campaignRunning = this.bot.dndService?.active(key) !== undefined;
      const context = this.buildNoteQueryContext(scope, peerId, { sharedOnly: campaignRunning });
      const { chatKey, ...rest } = context;
      let found: NoteHit[] | undefined;
      try {
        found = await boundedRecall(this.bot.notesStore!.searchHybrid(query, notes.injectTopK * 4, chatKey,
          {
            ...rest,
            ...(campaignRunning ? { scenes: ['dnd'] as const } : {}),
            operations: [...operations],
            forInjection: true,
            allowQueryProjectMatch: false,
          }), 1200, signal);
      } catch {
        this.state.logger.debug('im-qqbot: operation recall unavailable; continuing without notes');
        return '';
      }
      if (!found || signal?.aborted || this.operationRecalls.get(key) !== state) return '';
      const hits = found.filter((hit) =>
        !this.noteMuted(hit.file, hit.heading)
        && !state.seen.has(noteRevisionKey(hit))
        && (!campaignRunning || isDndAutoRecallCandidate(hit)),
      );
      const plan = planNoteInjection(hits, { topK: notes.injectTopK, maxChars: remaining,
        perNoteMaxChars: notes.injectPerNoteChars ?? 0, minCoverage: notes.injectMinCoverage, query });
      if (!plan.items.length || !plan.text) return '';
      state.usedChars += plan.text.length;
      for (const item of plan.items) state.seen.add(noteRevisionKey(item.hit));
      const pending = this.pendingNoteInjections.get(key);
      const contextLines = scope === 'group' ? collectJudgeLines(this.state.config, peerId, messageId, { includeCurrent: false }) : undefined;
      this.pendingNoteInjections.set(key, { query: pending?.query ?? query, at: pending?.at ?? Date.now(), campaignRunning,
        hits: [...(pending?.hits ?? []), ...plan.items.map(item => item.hit)],
        snippets: [...(pending?.snippets ?? []), ...plan.items.map(item => item.snippet)],
        ...(pending?.contextLines ? { contextLines: pending.contextLines } : contextLines?.length ? { contextLines } : {}) });
      return plan.text;
    });
  }

  registerOperationRecall(): void {
    interface Exec { name: string; callId?: string; agent?: unknown; signal: AbortSignal; arguments?: { timestamps?: unknown; skip_video?: boolean } }
    interface Result { isError?: boolean; value?: unknown; error?: unknown }
    interface Decision { kind: string; additionalContexts?: unknown[]; [key: string]: unknown }
    const handler = async (exec: Exec, result: Result, next: () => Promise<Decision>): Promise<Decision> => {
      const decision = await next();
      const record = exec.agent ? this.bot.findByAgent(exec.agent as DshAgent) : undefined;
      if (!record || exec.signal.aborted || decision.kind === 'block') return decision;
      const effectiveResult = Object.prototype.hasOwnProperty.call(decision, 'value')
        ? { ...result, value: decision.value }
        : Object.prototype.hasOwnProperty.call(decision, 'content') ? { ...result, value: undefined } : result;
      const auxiliary = Array.isArray(exec.arguments?.timestamps) ? 'frames' : exec.arguments?.skip_video ? 'text' : undefined;
      const evidence = toolOperationEvidence(exec.name, effectiveResult, auxiliary);
      if (!evidence) return decision;
      const progress = this.bot.mediaReview?.observe(record.agent, evidence);
      const state = this.operationRecalls.get(record.sessionKey);
      const eventKey = exec.callId ?? randomUUID();
      if (state?.events.has(eventKey)) return decision;
      let facts = '';
      let hint = '';
      if (state && state.events.size < 16) {
        state.events.add(eventKey);
        hint = await this.recallAtOperation([state.query, evidence.query].filter(Boolean).join('\n'), evidence.operations,
          record.scope, record.peerId, state, undefined, exec.signal);
        if (exec.signal.aborted || this.operationRecalls.get(record.sessionKey) !== state) return decision;
        const factsBudget = Math.max(0, 1200 - state.factChars);
        const report = `[媒体操作结果 · 执行事实]\n${evidence.facts.join('；')}\n`;
        if (report.length <= Math.min(220, factsBudget)) facts = report;
        state.factChars += facts.length;
      }
      // The next window is operational state, not a note. Keep it even when notes are off or exhausted.
      if (progress) facts += '[视频区间] ' + progress + '\n';
      if (!facts && !hint) return decision;
      const contextMessage = hint
        ? createNotesRecallMessage(facts + hint, summarizeNotesHint(hint))
        : createUserMessage({ content: [{ type: 'text', text: facts }], source: QQBOT_MESSAGE_SOURCE });
      return { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), contextMessage] };
    };
    onHostToolsPostExecute(this.state.ctx, handler);
  }

  /**
   * 在 agent/pre-step 进入模型步骤时按入站消息 ID 消费暂存召回，并以独立 `qqbot-notes-recall`
   * 上下文消息插在对应用户消息之前，不再污染 `user/message` 正文。
   */
  registerPreStepNotesRecall(): void {
    interface StepMessage {
      id?: string;
      [key: string]: unknown;
    }
    interface PreStepPayload {
      agent?: unknown;
      signal: AbortSignal;
      messages?: StepMessage[];
    }
    interface PreStepDecision {
      kind: string;
      messages?: StepMessage[];
      [key: string]: unknown;
    }

    const handler = async (payload: PreStepPayload, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> => {
      const decision = await next();
      if (decision.kind === 'reject' || payload.signal.aborted || !Array.isArray(decision.messages) || decision.messages.length === 0) {
        return decision;
      }
      const record = payload.agent ? this.bot.findByAgent(payload.agent as DshAgent) : undefined;
      if (!record) return decision;

      const map = this.stagedNoteRecalls;
      let changed = false;
      const nextMessages: StepMessage[] = [];
      for (const msg of decision.messages) {
        const msgId = typeof msg.id === 'string' ? msg.id : '';
        const spec = msgId ? map.get(msgId) : undefined;
        if (spec !== undefined) {
          map.delete(msgId);
          if (Date.now() - spec.stagedAt <= NOTE_INJECTION_TTL_MS) {
            const hint = await this.bot.notesHint(
              spec.query,
              spec.scope,
              spec.peerId,
              spec.messageId,
              spec.steered,
              spec.operations,
              payload.signal,
            );
            if (payload.signal.aborted) return decision;
            if (hint) {
              nextMessages.push(createNotesRecallMessage(hint, summarizeNotesHint(hint)) as unknown as StepMessage);
              changed = true;
            }
          }
        }
        nextMessages.push(msg);
      }
      return changed ? { ...decision, messages: nextMessages } : decision;
    };

    onHostAgentPreStep(this.state.ctx, handler);
  }

  /** 账本概览保留历史；只让低分清单跟随当前索引和静音策略。 */
  public noteStats(view: NoteStatsView, limit: number): string | undefined {
    if (this.bot.noteMetrics === undefined) return undefined;
    if (view === 'search' || view === 'types') {
      const owner = this.state.config.ownerOpenid?.trim() ?? '';
      const visible = owner
        ? this.bot.notesStore?.visibleHeadings(this.buildNoteQueryContext('c2c', owner)) ?? [] : [];
      return this.bot.noteMetrics.usageReport(owner, view, visible, limit);
    }
    const rows = this.bot.noteMetrics.summary(Number.POSITIVE_INFINITY);
    const notes = this.state.config.notes;
    const canInject = notes?.autoInject === true && notes.injectTopK > 0
      && (notes.injectMaxChars > 0 || (notes.groupInjectMaxChars ?? 0) > 0);
    const lowRows = view === 'low' && canInject
      ? (this.bot.notesStore?.filterAutoInjectableSections(rows) ?? []).filter((row) => !this.noteMuted(row.file, row.heading, false))
      : [];
    return renderNoteStats(rows, view, limit, notes?.judge?.enabled === true, lowRows);
  }

  /** 笔记文件改过后旧自动静音失效；只在真正召回时更新账本，查看榜单不修改历史。 */
  noteMuted(file: string, heading: string, clearExpired = true): boolean {
    const { noteMetrics, notesStore } = this.bot;
    if (!notesStore || !noteMetrics) return false;
    const status = noteMuteStatus(noteMetrics, this.state.config.notes?.judge, notesStore.root, file, heading);
    if (status === 'expired' && clearExpired) noteMetrics.unmute(file, heading);
    return status === 'muted';
  }

  /**
   * 一轮结束时结算这轮注入的笔记：正常结束才记账并排队打分，异常结束的丢掉。
   * 打分异步进行，不等结果。
   */
  settleNoteInjection(record: SessionRecord, ok: boolean, turn?: NoteTurnSummary): void {
    const tracked = this.operationRecalls.delete(record.sessionKey);
    const pending = this.pendingNoteInjections.get(record.sessionKey);
    const owner = this.state.config.ownerOpenid?.trim();
    if (tracked && ok && owner && record.scope === 'c2c' && record.peerId === owner
        && !pending?.campaignRunning && !this.bot.dndService?.active(record.sessionKey)
        && (!pending || Date.now() - pending.at <= NOTE_INJECTION_TTL_MS)) {
      this.bot.noteMetrics?.recordOwnerUsage(owner, { type: 'turn', hits: pending?.hits ?? [] });
    }
    if (pending === undefined) return;
    this.pendingNoteInjections.delete(record.sessionKey);
    // 登记后一直没等到自己那一轮（消息被丢弃、会话创建失败），别让后来不相干的一轮替它结算
    if (!ok || Date.now() - pending.at > NOTE_INJECTION_TTL_MS) return;
    const metrics = this.bot.noteMetrics;
    if (metrics === undefined) return;
    metrics.recordInjection(pending.hits);

    const judge = this.state.config.notes?.judge;
    // 开团时用户消息多是行动宣告，和共享笔记天然对不上，评出来的低分不说明笔记没用
    if (this.bot.noteJudge === undefined || judge?.enabled !== true || pending.campaignRunning) return;
    if (Math.random() >= judge.sampleRate) return;
    const route = this.bot.getEffectiveModel(record.scope, record.peerId);
    // 和接话打分用同一个模型：那边通常已经配了便宜的小模型，没配就退回会话主模型
    const replyJudge = this.state.config.replyDesire?.judge;
    const provider = replyJudge?.provider || route?.provider || this.state.config.provider;
    const model = replyJudge?.model || route?.model || this.state.config.model;
    if (!provider || !model) return;
    const contextLimit = replyJudge?.contextMessages ?? 6;
    const contextLines = pending.contextLines
      ?? (record.scope === 'c2c' ? recentSessionLines(record.agent, contextLimit) : undefined);
    const policy = { minSamples: judge.minSamples, muteBelow: judge.muteBelow };
    void this.bot.noteJudge.enqueue({
      provider,
      model,
      reasoningEffort: replyJudge?.reasoningEffort ?? '',
      query: pending.query,
      ...(contextLines !== undefined && contextLines.length > 0 ? { contextLines } : {}),
      ...(turn?.reply ? { reply: turn.reply } : {}),
      ...(turn?.toolsUsed !== undefined && turn.toolsUsed.length > 0 ? { toolsUsed: turn.toolsUsed } : {}),
      notes: pending.hits.map((hit, i) => ({ file: hit.file, heading: hit.heading, text: pending.snippets[i] ?? '' })),
    }).then((scores) => {
      if (scores === undefined) return;
      const muted = metrics.recordJudgement(pending.hits, scores, policy);
      this.state.logger.debug(`note-judge: ${pending.hits.map((hit, i) => `${hit.file}=${scores[i]}`).join(' ')}`);
      for (const key of muted) this.state.logger.info(`im-qqbot: 笔记相关性长期偏低，已停止自动注入: ${key}`);
    }).catch(() => undefined);
  }
}
