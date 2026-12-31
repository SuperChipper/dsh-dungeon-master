import type { Context } from '@deepseek-ai/cordis';
import { SessionId } from '@deepseek-ai/dsh-session';
import {
  compactThreshold,
  decideAutoCompact,
  deferCeiling,
  evaluateIdleCompact,
  hasOpenBackgroundJobs,
  lastTurnUsedTools,
} from '../features/compact-policy.ts';
import { getHostService, readSessionEvents, tryReadSessionEvents } from '../host-adapter/index.ts';
import type { ModelRoute } from '../model/types.ts';
import type { ChatScope, Logger } from '../types.ts';
import { classifySessionError } from './errors.ts';
import type { SessionManager, SessionRuntime } from './session-manager.ts';
import type {
  AgentPresetsLike,
  CompactionServiceLike,
  CompactOutcome,
  DshAgent,
  DshAgentHandle,
  SessionRecord,
} from './types.ts';

/** ManualCompactionError 各 code 的友好提示 */
const COMPACTION_ERROR_HINTS: Record<string, string> = {
  busy: '压缩服务忙，请稍后重试',
  cancelled: '压缩已取消',
  changed: '历史在压缩过程中发生变化，请重试',
  commit: '压缩提交失败',
  persistence: '压缩完成但保存失败',
};

function extractCompactionCause(err: unknown): { message: string; isNotSmaller: boolean } {
  const seen = new Set<unknown>();
  const causes: string[] = [];
  let cursor = err instanceof Error
    ? err.cause
    : (err !== null && typeof err === 'object' && 'cause' in err ? (err as { cause?: unknown }).cause : undefined);
  while (cursor !== null && cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor);
    const msg = cursor instanceof Error ? cursor.message : typeof cursor === 'string' ? cursor : String(cursor);
    if (msg) causes.push(msg);
    cursor = cursor instanceof Error
      ? cursor.cause
      : (typeof cursor === 'object' && 'cause' in cursor ? (cursor as { cause?: unknown }).cause : undefined);
  }
  const message = causes[causes.length - 1] ?? '';
  const isNotSmaller = causes.length === 0 || /not smaller|no compactable/i.test(causes.join(' | '));
  return { message, isNotSmaller };
}

function agentService<T>(ctx: Context, agent: DshAgent, name: string): T | undefined {
  try {
    const presets = getHostService<AgentPresetsLike>(ctx, 'agentPresets');
    const service = presets?.serviceFor(agent, name) as T | undefined;
    if (service) return service;
  } catch { /* 预设尚未装载，继续查 agent 和根上下文。 */ }
  return getHostService<T>(agent.ctx, name) ?? getHostService<T>(ctx, name);
}

interface TokenMeterLike {
  measure(session: DshAgent['session']): { nodes: readonly { seq: number; tokens: number }[] };
}

/** 只选前缀；工具配对、摘要、并发校验和写回都由宿主处理。失败不退回全量 compactNow。 */
export async function compactGroupPrefix(
  ctx: Context, agent: DshAgent, threshold: number, signal: AbortSignal,
): Promise<CompactOutcome> {
  const service = agentService<CompactionServiceLike>(ctx, agent, 'compaction');
  const meter = agentService<TokenMeterLike>(ctx, agent, 'tokenMeter');
  if (!service?.compactRegion || !meter) return { ok: false, reason: 'unavailable' };
  const { nodes } = meter.measure(agent.session);
  if (nodes.length < 2) return { ok: false, reason: 'no-range' };
  const events = readSessionEvents(agent.session);
  const first = events[nodes[0]!.seq]?.type === 'system/message' ? 1 : 0;
  // 小阈值部署给旧历史留出压缩空间。按表面顺序回退到用户消息，不能按 seq 排序（摘要会置换旧节点）。
  const retain = Math.min(50_000, Math.ceil(threshold / 2));
  let kept = 0;
  for (let i = nodes.length - 1; i > first; i -= 1) {
    const node = nodes[i]!;
    kept += node.tokens;
    if (kept < retain || events[node.seq]?.type !== 'user/message') continue;
    const result = await service.compactRegion(nodes[first]!.seq, nodes[i - 1]!.seq, agent, signal);
    return { ok: true, shadowed: result.shadowedSeqs.length, tokens: result.shadowedTokenCount };
  }
  return { ok: false, reason: 'no-range' };
}

/** 优先传递宿主 agent 本身，仅对缺少 options 或路由的旧会话补齐压缩所需字段。 */
function compactionTarget(agent: DshAgent, fallback: () => ModelRoute | undefined) {
  const header = agent.session.requestHeader?.()?.config;
  const options = agent.options;
  const hasRoute = (header?.provider && header.model) || (options?.provider && options.model);
  const route = hasRoute ? undefined : fallback();
  if (options && (!route?.provider || !route.model)) return agent;
  return {
    id: agent.id,
    ctx: agent.ctx,
    session: agent.session,
    options: { provider: route?.provider ?? options?.provider, model: route?.model ?? options?.model },
    runMaintenance: agent.runMaintenance.bind(agent),
  };
}

export async function compactAgent(
  ctx: Context, logger: Logger, key: string, agent: DshAgent, fallback: () => ModelRoute | undefined,
): Promise<CompactOutcome> {
  const service = agentService<CompactionServiceLike>(ctx, agent, 'compaction');
  if (!service) return { ok: false, reason: 'unavailable' };
  const target = compactionTarget(agent, fallback);
  try {
    const result = await service.compactNow(target, new AbortController().signal);
    return { ok: true, shadowed: result?.shadowedSeqs.length ?? 0, tokens: result?.shadowedTokenCount ?? 0 };
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    const { message: causeDetail, isNotSmaller } = extractCompactionCause(err);
    if (code === 'summary') {
      if (isNotSmaller) {
        logger.debug(`compact skipped (summary not smaller): key=${key}`);
        return { ok: true, shadowed: 0, tokens: 0 };
      }
      const summaryErr = causeDetail || (err instanceof Error ? err.message : String(err));
      logger.warn(`compact summary failed: key=${key} cause=${summaryErr}`);
      return { ok: false, reason: 'failed', message: `摘要生成失败: ${summaryErr.slice(0, 200)}` };
    }
    // 其他 ManualCompactionError 预期失败，给友好文案（除 cancelled 外记 warn 以便排查）
    if (code !== undefined && Object.hasOwn(COMPACTION_ERROR_HINTS, code)) {
      const logDetail = `compact declined: key=${key} code=${code}${causeDetail ? ` cause=${causeDetail}` : ''}`;
      if (code === 'cancelled') logger.debug(logDetail);
      else logger.warn(logDetail);
      const hint = COMPACTION_ERROR_HINTS[code];
      return {
        ok: false,
        reason: 'failed',
        message: causeDetail ? `${hint}（${causeDetail.slice(0, 160)}）` : hint,
      };
    }
    const message = causeDetail || (err instanceof Error ? err.message : String(err));
    logger.warn(`compact failed: key=${key} err=${message}`);
    return { ok: false, reason: 'failed', message };
  }
}

type Bot = Pick<SessionManager,
  'sessionKey' | 'sessionIdFor' | 'isSessionArchived' | 'combatAgents' | 'contextLocks'
  | 'getPersonaSwitchState' | 'questionChannel' | 'approvalChannel' | 'compact'>;
type State = Pick<SessionRuntime,
  'isTransitioning' | 'transitions' | 'logger' | 'sessions' | 'agents' | 'sessionPreset'
  | 'modelResolver' | 'resumeWithOwnershipRetry' | 'ctx' | 'resolveRoute' | 'config' | 'routeOf'
  | 'contextWindowOf' | 'prepareSessionModel'>;

export class SessionCompaction {
  private readonly contextWindows = new Map<string, number | undefined>();

  constructor(private readonly bot: Bot, private readonly state: State) {}

  /**
   * 原地压缩当前会话历史（保留 sessionId，用摘要替换旧历史）。
   *
   * 会话未驻留内存时尝试仅从磁盘 resume 现有历史并压缩（绝不 create 空会话），压缩完若未被激活则释放句柄。
   * 需通过 agentPresets.serviceFor(agent, 'compaction') / agent.ctx / 根 ctx 解析；未挂载时优雅降级。
   * 这是「压缩上下文」的语义，区别于 remove() 的「换新会话」。
   */
  async compact(scope: ChatScope, peerId: string): Promise<CompactOutcome> {
    const key = this.bot.sessionKey(scope, peerId);
    if (this.state.isTransitioning(key) || this.bot.getPersonaSwitchState(scope, peerId) !== 'idle') {
      return { ok: false, reason: 'busy' };
    }

    const id = this.bot.sessionIdFor(scope, peerId);
    if (!id) return { ok: false, reason: 'no-session' };
    const stale = () => this.state.isTransitioning(key) || this.bot.sessionIdFor(scope, peerId) !== id;
    await this.state.transitions.waitForRelease(key, this.state.logger);
    // 等待期间可能已发生 /new 或人设切换，不能对新会话应用旧的压缩决策。
    if (stale()) return { ok: false, reason: 'busy' };
    if (this.bot.isSessionArchived(id)) return { ok: false, reason: 'archived' };
    const sessionId = SessionId(id);
    const live = this.state.sessions.get(key)?.agent ?? this.state.agents.get(sessionId);
    if (live) return this.compactRecord(key, live);

    const composed = await this.state.sessionPreset(key, sessionId);
    if (stale()) return { ok: false, reason: 'busy' };
    const resumeRoute = this.state.modelResolver.getResumeRoute(key);
    let tempHandle: DshAgentHandle;
    try {
      tempHandle = await this.state.resumeWithOwnershipRetry(sessionId, resumeRoute, composed.setup);
    } catch (err) {
      if (classifySessionError(err) === 'session-busy') {
        return { ok: false, reason: 'in-use' };
      }
      this.state.logger.debug(
        `compact resume skipped: key=${key} sessionId=${sessionId} err=${err instanceof Error ? err.message : String(err)}`,
      );
      return { ok: false, reason: 'no-session' };
    }

    try {
      if (stale()) return { ok: false, reason: 'busy' };
      return await this.compactRecord(key, tempHandle.agent, true);
    } finally {
      if (this.state.sessions.get(key)?.agent !== tempHandle.agent && tempHandle.agent.status === 'idle') {
        await this.state.transitions.release(key, tempHandle);
      }
    }
  }

  /** 仅压缩调用方指定的 agent。 */
  private async compactRecord(key: string, agent: DshAgent, restored = false): Promise<CompactOutcome> {
    if (this.state.transitions.compacting.has(key) || agent.status !== 'idle') return { ok: false, reason: 'busy' };
    this.state.transitions.compacting.add(key);
    try {
      if (this.state.sessions.get(key)?.agent !== agent) this.state.prepareSessionModel(key, agent, restored);
      return await compactAgent(this.state.ctx, this.state.logger, key, agent, () => this.state.resolveRoute(key, agent));
    } finally {
      this.state.transitions.compacting.delete(key);
    }
  }

  private canAutoCompact(record: SessionRecord, turnSignal?: AbortSignal): boolean {
    // 私聊默认只走宿主的保留尾部策略；手动 /compact 和交接不走此入口。
    if (record.scope === 'c2c' && !this.state.config.autoCompactPrivate) return false;
    const key = record.sessionKey;
    return !this.state.isTransitioning(key)
      && this.state.sessions.get(key) === record
      && !this.bot.combatAgents?.current(key)
      && !this.bot.combatAgents?.isCombatAgent(record.agent)
      && (turnSignal ? !turnSignal.aborted && record.agent.status === 'running' : record.agent.status === 'idle');
  }

  /** 群聊仅在 turn-stopping 期间压前缀，私聊仅在显式启用且回合结束后走旧入口。 */
  maybeAutoCompact(record: SessionRecord, turnSignal?: AbortSignal): Promise<void> | void {
    if ((record.scope === 'group') !== (turnSignal !== undefined)) return;
    const base = this.state.config.autoCompactTokens ?? 0;
    if (record.compacting || record.contextTokens === undefined || base <= 0 || record.contextTokens < base) return;
    if (this.canAutoCompact(record, turnSignal)) return this.autoCompact(record, { turnSignal });
  }

  /** 汇总事务租约、切换状态、待答问题/审批及未结算后台任务。 */
  getContextLockStatus(record: SessionRecord, now = Date.now()): { locked: boolean; reasons: string[] } {
    const key = record.sessionKey;
    const reasons = new Set(this.bot.contextLocks.status(key, now).reasons);
    if (this.bot.getPersonaSwitchState(record.scope, record.peerId) !== 'idle') reasons.add('persona-switch');
    if (this.state.transitions.dnd.has(key)) reasons.add('dnd-transition');
    if (this.state.transitions.preparing.has(key)) reasons.add('dnd-end-prep');
    if (this.bot.questionChannel?.hasPending(key)) reasons.add('pending-question');
    if (this.bot.approvalChannel?.hasPending(key)) reasons.add('pending-approval');
    if (hasOpenBackgroundJobs(tryReadSessionEvents(record.agent.session))) reasons.add('background-job');
    return { locked: reasons.size > 0, reasons: [...reasons] };
  }

  /** 每段空闲只尝试一次。事务锁推迟时不消耗这次机会。 */
  checkIdleCompact(now = Date.now()): void {
    const minIdleMs = (this.state.config.idleCompactMinutes ?? 0) * 60_000;
    const minTokens = this.state.config.idleCompactTokens ?? 0;
    if (minIdleMs <= 0 || minTokens <= 0) return;
    for (const record of this.state.sessions.values()) {
      const idleMs = now - record.lastActivity;
      if (idleMs < minIdleMs || record.compacting || record.idleCompactTriedAt === record.lastActivity) continue;
      if (!this.canAutoCompact(record)) continue;
      const lock = this.getContextLockStatus(record, now);
      const route = this.state.routeOf(record);
      const evaluation = evaluateIdleCompact({
        contextTokens: record.contextTokens, minTokens, idleMs, minIdleMs,
        provider: route?.provider, model: route?.model,
        providers: this.state.config.idleCompactProviders ?? '', contextLocked: lock.locked,
      });
      if (!evaluation.eligible) {
        const routeLabel = route ? `${route.provider}/${route.model}` : 'unknown';
        const lockDetail = lock.locked ? ` locks=[${lock.reasons.join(',')}]` : '';
        this.state.logger.debug(
          `im-qqbot: 空闲压缩未触发 key=${record.sessionKey} reason=${evaluation.reason} `
          + `route=${routeLabel} tokens=${record.contextTokens ?? 'unknown'}/${minTokens} `
          + `idle=${Math.round(idleMs / 60_000)}m${lockDetail}`,
        );
        continue;
      }
      record.idleCompactTriedAt = record.lastActivity;
      void this.autoCompact(record, { idleMinutes: Math.round(idleMs / 60_000) });
    }
  }

  private async autoCompact(
    record: SessionRecord, { idleMinutes, turnSignal }: { idleMinutes?: number; turnSignal?: AbortSignal | undefined },
  ): Promise<void> {
    const before = record.contextTokens;
    const label = idleMinutes === undefined ? '自动压缩' : '空闲压缩';
    const key = record.sessionKey;
    record.compacting = true;
    try {
      let detail: string;
      if (idleMinutes === undefined) {
        const contextWindow = await this.state.contextWindowOf(record);
        // 等待期间可能换了会话、进入战斗或已经开始下一轮。
        if (!this.canAutoCompact(record, turnSignal) || before !== record.contextTokens) return;
        const threshold = compactThreshold(record.scope, contextWindow, this.state.config);
        const lock = this.getContextLockStatus(record);
        const decision = decideAutoCompact({
          contextTokens: before, threshold, contextWindow,
          lastTurnUsedTools: lastTurnUsedTools(readSessionEvents(record.agent.session), turnSignal !== undefined),
          deferOnTools: this.state.config.autoCompactDeferOnTools, contextLocked: lock.locked,
        });
        if (decision === 'defer') {
          const reason = lock.locked ? `事务锁持有中（${lock.reasons.join('、')}）` : '本轮调用过工具';
          this.state.logger.info(
            `im-qqbot: 自动压缩推迟 key=${key} 上下文≈${before} tokens ≥ 阈值 ${threshold}，${reason}，等收尾轮或到 ${deferCeiling(threshold, contextWindow)} 再压`,
          );
        }
        if (decision !== 'compact') return;
        detail = `上下文≈${before} tokens（阈值 ${threshold}）`;
      } else {
        detail = `空闲 ${idleMinutes} 分钟，上下文≈${before} tokens`;
      }
      const outcome = turnSignal
        ? await compactGroupPrefix(this.state.ctx, record.agent, this.state.config.autoCompactTokens, turnSignal)
        : await this.bot.compact(record.scope, record.peerId);
      if (outcome.ok) {
        if (record.contextTokens === before) record.contextTokens = undefined;
        this.state.logger.info(
          `im-qqbot: ${label} key=${key} ${detail} → 摘要替换 ${outcome.shadowed ?? 0} 条（约 ${outcome.tokens ?? 0} tokens）`,
        );
      } else {
        this.state.logger.warn(`im-qqbot: ${label}跳过 key=${key} reason=${outcome.reason}${outcome.message ? ` ${outcome.message}` : ''}`);
      }
    } catch (err) {
      this.state.logger.warn(`im-qqbot: ${label}失败 key=${key}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      record.compacting = false;
    }
  }

  /** 按会话实际路由的模型查上下文窗口（按 provider/model 缓存）；查不到返回 undefined，私聊退回固定阈值 */
  async contextWindowOf(record: SessionRecord): Promise<number | undefined> {
    const route = this.state.routeOf(record);
    if (!route?.provider || !route.model) return undefined;
    const key = `${route.provider}/${route.model}`;
    if (this.contextWindows.has(key)) return this.contextWindows.get(key);

    const info = await this.state.modelResolver.resolveModelInfo(route.provider, route.model);
    const window = info?.context?.contextWindow;
    // 查不到也缓存，免得每轮都查；换模型会换 key
    this.contextWindows.set(key, window);
    return window;
  }
}
