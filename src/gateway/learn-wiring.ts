import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { join } from 'node:path';
import type { ImQQBotConfig } from '../config.ts';
import type { ModelRoute } from '../model/types.ts';
import { isLearnRequest, isOwnerUserSource, LearnInbox, preferenceExcerpt, qqLearnText } from '../features/learn-inbox.ts';
import { categories, normalized, startDailyReview, type Suggestion } from '../features/learn-daily.ts';
import { SummaryError } from '../features/learn-summary.ts';
import { onHostAgentLifecycle, onHostSessionEvent, onHostToolsResult, registerHostEffect, tryReadSessionEvents } from '../host-adapter/index.ts';
import { chatKeyOf } from '../notes/notes-store.ts';
import type { DshAgent, SessionManager } from '../session/index.ts';
import type { Logger } from '../types.ts';
import type { SessionLike } from '../transport/outbound.ts';
import type { RawSessionEvent } from '../transport/events.ts';

const TOOL = 'qqbot_learn_inbox';

interface UserInput {
  id?: string;
  source?: { kind?: string; name?: string; rpcId?: string; principal?: { kind?: string } };
  content?: Array<{ type: string; text?: string }>;
}
interface ReviewEvent { type: string; data?: UserInput }

/** Read the current human gesture from the host log, including on a hot reload. */
function hostRequestedReview(events: readonly ReviewEvent[], ownerChat: boolean): boolean {
  let invoked = false;
  let requested: boolean | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === 'turn/end') return false;
    if (event.type === 'turn/start') return requested === true;
    if (event.type !== 'user/message' || requested !== undefined) continue;
    const source = event.data?.source;
    if (source?.kind === 'skill-invocation' && source.name === 'learn') invoked = true;
    if (source?.kind !== 'user') continue;
    if (!isOwnerUserSource(source)) return false;
    // Only Web/Desktop prompts have a host-stamped rpcId. A QQ skill invocation alone
    // is not proof of a gesture: the host scans the entire text, including quotes.
    if (typeof source.rpcId === 'string' && source.rpcId.length) {
      requested = event.data?.content?.some(block => block.type === 'text' && typeof block.text === 'string'
        && (isLearnRequest(block.text) || (invoked && /^请(?:用|使用|运行|执行|调用|启动)\s*\/learn(?=\s|$)/u.test(block.text.trim())))) === true;
    } else {
      const direct = ownerChat && event.data ? qqLearnText(event.data) : undefined;
      requested = direct !== undefined && isLearnRequest(direct);
    }
  }
  return false;
}

/** Inherit only when the entire model selection is empty. Do not switch providers on failure. */
function summaryRoute(selection: ModelRoute | undefined, inherit: () => ModelRoute | undefined): ModelRoute | undefined {
  const chosen = selection?.provider?.trim() || selection?.model?.trim() ? selection : inherit();
  const provider = chosen?.provider?.trim(), model = chosen?.model?.trim();
  if (!provider || !model) return;
  return { provider, model, reasoningEffort: selection?.reasoningEffort?.trim() || chosen?.reasoningEffort };
}

export function wireLearnInbox(ctx: Context, manager: SessionManager, config: ImQQBotConfig,
  profileDir: string, logger: Logger): void {
  if (!config.ownerOpenid?.trim()) return;
  const tools = ctx.get('tools') as { register(definition: unknown, options?: {
    when(context: { agent?: DshAgent }): boolean;
  }): unknown } | undefined;
  if (!tools?.register) return;
  const optedIn = () => config.notes?.dailySummary === true && config.notes.enabled === true
    && (config.notes.judge?.enabled === true || !!config.notes.dailySummaryModel?.model?.trim());
  const dailyRoute = () => summaryRoute(config.notes?.dailySummaryModel, () => config.replyDesire?.judge);
  const enabled = () => optedIn() && !!manager.noteJudge && !!dailyRoute();
  const inbox = new LearnInbox(join(profileDir, 'qqbot-learn-inbox'), config.appId,
    () => config.ownerOpenid, () => logger.warn('im-qqbot: 无法保存经验草稿，正式笔记未改动'), enabled);
  manager.learnInbox = inbox;
  registerHostEffect(ctx, () => startDailyReview(signal => {
    const owner = config.ownerOpenid?.trim();
    if (!owner) return;
    const key = chatKeyOf('c2c', owner);
    const covered = (seed: Suggestion) => {
      const text = normalized(seed.summary);
      const matches = manager.notesStore?.search(seed.summary, 8, key, { scenes: ['c2c'], ...(seed.project && { projects: [seed.project] }) }) ?? [];
      return matches.some(hit => hit.meta?.inject !== 'search-only' && hit.meta?.status !== 'superseded'
        && normalized(hit.section?.recall ?? hit.text).includes(text));
    };
    inbox.collectDaily(covered);
    if (!optedIn()) return inbox.summarize();
    const active = () => !signal.aborted && optedIn() && config.ownerOpenid?.trim() === owner;
    return inbox.summarize({
      covered, active,
      generate: async (weekly, system, prompt) => {
        if (!active() || !manager.noteJudge) throw new SummaryError('missing-route');
        const route = weekly
          ? summaryRoute(config.notes.weeklyReviewModel, () => manager.getEffectiveModel('c2c', owner))
          : dailyRoute();
        if (!route) throw new SummaryError('missing-route');
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(Math.max(60_000, config.notes.judge.timeoutMs))]);
        const { text, finishReason } = await manager.noteJudge.generate(route, system, prompt, timeout);
        timeout.throwIfAborted();
        if (finishReason?.kind === 'error') throw new SummaryError('model-request');
        if (finishReason?.kind !== 'stop') throw new SummaryError('incomplete');
        return text;
      },
    });
  }, () => logger.warn('im-qqbot: 日终候选整理失败，保留已完成的批次，稍后重试')), 'im-qqbot.learn-daily');
  const recordFor = (agent: DshAgent) => manager.findByAgent(agent) ?? manager.findBySessionId(agent.session.id);

  onHostSessionEvent<SessionLike, RawSessionEvent>(ctx, (session, event) => {
    const chat = manager.findBySessionId(session.header.id);
    if (chat?.sessionId === session.header.id) inbox.observe(chat, event);
  });
  onHostToolsResult<{ agent?: DshAgent; name: string; callId: string; arguments: unknown }, { isError: boolean; value?: unknown }>(
    ctx, (exec, result) => {
      if (exec.agent === undefined) return;
      const chat = manager.findByAgent(exec.agent);
      if (chat !== undefined) inbox.observeTool(chat, exec, result);
    },
  );
  onHostAgentLifecycle<DshAgent>(ctx, 'agent/disposed', ({ agent }) => {
    if (agent?.session?.id) inbox.forget(agent.session.id);
  });

  tools.register({
    name: TOOL,
    description: 'List private drafts only during an explicit owner /learn (default). In a regular owner QQ DM turn, suggest only stages one anonymized lesson for nightly review; it cannot read drafts. Never auto-approve or write formal notes.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'suggest'] },
        limit: { type: 'integer', minimum: 1, maximum: 12 },
        offset: { type: 'integer', minimum: 0, description: 'List: use nextOffset to review older drafts during this /learn.' },
        category: { type: 'string', enum: [...categories] },
        project: { type: 'string', maxLength: 48, description: '可选：归纳范围，填写项目短名。' },
        topic: { type: 'string', maxLength: 68, description: '与 project 同传：同一问题复用同一脱敏标题，日终按问题汇总不同回合。' },
        summary: { type: 'string', minLength: 8, maxLength: 180, description: '适用条件和下次具体做法，禁止私聊原话' },
        basis: { type: 'string', minLength: 4, maxLength: 120, description: '怎么纠正或验证的，不含原话、身份、路径和密钥' },
        target: { type: 'string', minLength: 2, maxLength: 60, description: '建议修订的位置及范围，不填本机路径' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: unknown, value: unknown): ContentBlock[] => {
        if ((value as { staged?: boolean })?.staged) return [{ type: 'text', text: '候选已暂存，正常结束后参加日终筛选；未写入正式笔记。' }];
        const { drafts = [], total, nextOffset, status } = (value ?? {}) as {
          drafts?: unknown[]; total?: number; nextOffset?: number; status?: string;
        };
        const prefix = status ? status + '。' : '';
        if (drafts.length === 0) {
          return [{ type: 'text', text: prefix + (total ? '没有更多草稿。' : '暂无待审草稿。日终候选每天北京时间 23:50 整理，没有新经验时跳过。') }];
        }
        const more = nextOffset === undefined ? '' : '，继续查看请传 offset=' + nextOffset;
        return [{
          type: 'text',
          text: prefix + `待审草稿：本页 ${drafts.length} 条，共 ${total ?? drafts.length} 条${more}。occurrences 是同题回合数，related 是对照依据，重复不代表验证。周审只提供建议，涉及 Skill 或规则要核原文。先查同范围笔记与项目已有错题本（如 .agents/wiki/PITFALLS.md），日记方法经批准后用 index 和 when，原始记录仍仅检索。\n${JSON.stringify(drafts, null, 2)}`,
        }];
      },
    },
    async execute(args: { action?: 'list' | 'suggest'; limit?: number; offset?: number } & Partial<Suggestion>, exec: { agent?: DshAgent }) {
      const agent = exec.agent;
      if (!agent?.session?.id) throw new Error('请在主人会话显式发起 /learn。');
      const chat = recordFor(agent);
      if (chat && chat.sessionId !== agent.session.id) throw new Error('请在当前主人会话发起 /learn。');
      if (args?.action === 'suggest') {
        if (!chat || !inbox.allows(chat)) throw new Error('候选只接受当前主人私聊。');
        inbox.suggest(chat, args);
        return { staged: true };
      }
      const events = tryReadSessionEvents<ReviewEvent>(agent.session);
      const { drafts, total, nextOffset, status } = inbox.page(chat, args?.limit,
        events && hostRequestedReview(events, !!chat && inbox.allows(chat)), args?.offset);
      // Existing log content, read only for a specifically identified preference from this active session.
      const pending = new Set(drafts.flatMap(d => d.kind === 'preference' && d.evidence.sessionId === agent.session.id
        ? [d.evidence.agentMessageId] : []));
      const source = new Map<string, string>();
      if (pending.size && events) for (const event of events) {
        const data = event.data;
        if (event.type !== 'user/message' || data?.source?.kind !== 'user' || !data.id || !pending.has(data.id)) continue;
        const text = qqLearnText(data);
        const excerpt = text === undefined ? undefined : preferenceExcerpt(text);
        if (excerpt) source.set(data.id, excerpt);
      }
      return { ...(status ? { status } : {}), ...(total ? { total } : {}), ...(nextOffset !== undefined ? { nextOffset } : {}),
        drafts: drafts.map(d => ({ ...d, ...(d.kind === 'preference' && d.evidence.agentMessageId && source.has(d.evidence.agentMessageId)
        ? { sourceExcerpt: source.get(d.evidence.agentMessageId) } : {}) })) };
    },
  }, { when: ({ agent }) => {
    if (!agent?.session?.id) return false;
    const chat = recordFor(agent);
    return chat === undefined || inbox.allows(chat);
  } });
}
