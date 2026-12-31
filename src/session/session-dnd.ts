/** 跑团切换、战斗子代理交接与收尾。 */
import { randomUUID } from 'node:crypto';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { Adventure } from '../dnd/adventure.ts';
import type { Campaign } from '../dnd/campaign.ts';
import type { DndService } from '../dnd/dnd-service.ts';
import type { DndRuleset } from '../dnd/rules.ts';
import type { ChatScope, ReplyTarget } from '../types.ts';
import { noteSender } from './recent-senders.ts';
import type { SessionManager, SessionRuntime } from './session-manager.ts';
import { timedOut as waitTimedOut } from './session-transitions.ts';
import type { SessionRecord } from './types.ts';

export type EndDndSessionOutcome =
  | { status: 'handed_off' }
  | { status: 'inactive' }
  | { status: 'busy'; message?: string }
  | { status: 'error'; message: string }
  | { status: 'paused_fallback'; message: string };

export type StartDndSessionOutcome =
  | {
      status: 'started';
      campaign: Campaign;
      adventure: Adventure;
      resumed: boolean;
      alreadyActive: boolean;
      carried: string[];
    }
  | { status: 'busy'; message: string }
  | { status: 'error'; message: string };

export type SwitchDndSessionOutcome =
  | {
      status: 'switched';
      switchedTo: Campaign;
      adventure: Adventure | undefined;
      archivedPrevious?: { adventureId: string; adventureName: string; ruleset: DndRuleset; archiveId: string };
    }
  | { status: 'busy'; message: string }
  | { status: 'error'; message: string };

export interface CommitToolDndEndResult {
  stopped: Campaign | undefined;
  wasActive: boolean;
  isChild: boolean;
}

interface DndTransitionOptions {
  scope: ChatScope;
  peerId: string;
  waitMs?: number;
  cancelWaitMs?: number;
}

type DndWaitBlockerReason = 'disposing' | 'persona' | 'transition' | 'end_prep' | 'agent_busy';

export interface DndEndPreparingEntry {
  id: string;
  releaseLock: () => void;
  done: Promise<void>;
  resolveDone: () => void;
  stage: 'preparing' | 'awaiting_handoff';
}

/** `/dnd start|new|switch` 撞上过渡/备团/运行中回合时的默认收敛等待时长 */
const DEFAULT_DND_TRANSITION_WAIT_MS = 8_000;
/** `/dnd end` 或换团中止运行中代理后的默认 idle 收敛等待时长 */
const DEFAULT_DND_CANCEL_WAIT_MS = 3_000;

function formatDndBusyMessage(reason: DndWaitBlockerReason, actionLabel: string): string {
  switch (reason) {
    case 'disposing':
      return `⏳ 系统正在关闭，暂无法执行${actionLabel}。`;
    case 'persona':
      return `⏳ 当前正在切换人设，请稍后再试${actionLabel}。`;
    case 'end_prep':
      return `⏳ 当前正在停团收尾并准备下场备团，请稍后再试${actionLabel}。`;
    case 'agent_busy':
      return `⏳ 当前有回复正在处理中，请稍后再试${actionLabel}。`;
    case 'transition':
    default:
      return `⏳ 当前正在处理跑团状态切换，请稍后再试${actionLabel}。`;
  }
}

type Bot = Pick<SessionManager,
  'combatAgents' | 'sessionKey' | 'dndService' | 'contextLocks' | 'dndButtons'
  | 'waitForPersonaSwitch' | 'dndToolScope'>;
type State = Pick<SessionRuntime,
  'sessions' | 'logger' | 'transitions' | 'findLiveMainAgent' | 'disposing' | 'retireChatRestart'
  | 'openSession'>;

export class SessionDnd {
  private readonly recoveredDndKeys = new Set<string>();

  constructor(private readonly bot: Bot, private readonly state: State) {}

  /** 仅 QQ 入站和跑团按钮走战斗路由，普通 /model 等设置仍作用于主会话。 */
  async routeDndRecord(record: SessionRecord): Promise<SessionRecord> {
    const main = this.state.sessions.get(record.sessionKey) ?? record;
    return this.bot.combatAgents?.select(main) ?? main;
  }

  async sendDndFollowup(record: SessionRecord, message: unknown, isStillValid?: () => boolean): Promise<void> {
    const main = this.state.sessions.get(record.sessionKey);
    if (main !== undefined) main.lastActivity = Date.now();
    let target = await this.routeDndRecord(record);
    // 目标代理正忙时，等当前轮次落账后再校验按钮事件是否仍有效并拼最新团况快照，避免入队瞬间冻结旧快照或唤醒已过期的反应按钮。
    for (let guard = 0; guard < 4 && target.agent.status !== 'idle'; guard++) {
      await target.agent.whenIdle();
      target = await this.routeDndRecord(record);
    }
    if (isStillValid !== undefined && !isStillValid()) {
      this.state.logger.info(`im-qqbot: 跳过已过期的跑团按钮通知 key=${record.sessionKey}`);
      return;
    }
    const decorated = this.bot.combatAgents?.decorateFollowupMessage(target, message) ?? message;
    target.agent.followup(decorated);
    await target.agent.whenIdle();
  }

  async waitForDndTransition(scope: ChatScope, peerId: string): Promise<void> {
    const key = this.bot.sessionKey(scope, peerId);
    while (true) {
      const pending = this.state.transitions.dnd.get(key);
      if (pending === undefined) break;
      await pending.catch(() => undefined);
    }
  }

  ensureDndDiskRecoveredOnce(key: string): void {
    const seen = this.recoveredDndKeys;
    if (seen.has(key)) return;
    seen.add(key);
    this.recoverDndDiskState(key);
  }

  recoverDndDiskState(key: string, options?: { allowDuringTransition?: boolean }): void {
    const service = this.bot.dndService;
    if (service === undefined) return;
    try {
      service.recoverTransactions?.(key);
    } catch (err) {
      this.state.logger.warn(`im-qqbot: 恢复跑团事务日志失败 key=${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const allow = options?.allowDuringTransition === true;
    if (!this.state.transitions.preparing.has(key) && (allow || !this.state.transitions.dnd.has(key))) {
      try {
        const recovered = service.recoverOrphanEndPrep?.(key);
        if (recovered) {
          this.state.logger.warn(`im-qqbot: 检测到重启残留孤儿 endPrep，已自动清理 key=${key}`);
        }
      } catch (err) {
        this.state.logger.warn(`im-qqbot: 清理孤儿 endPrep 失败 key=${key}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private registerDndEndPreparing(
    sessionKey: string,
    id: string,
    releaseLock: () => void,
    stage: 'preparing' | 'awaiting_handoff',
  ): DndEndPreparingEntry {
    this.clearDndEndPreparing(sessionKey);
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const entry: DndEndPreparingEntry = { id, releaseLock, done, resolveDone, stage };
    this.state.transitions.preparing.set(sessionKey, entry);
    return entry;
  }

  private finishDndEndPreparing(sessionKey: string, id?: string): void {
    const cur = this.state.transitions.preparing.get(sessionKey);
    if (cur !== undefined && (id === undefined || cur.id === id)) {
      this.clearDndEndPreparing(sessionKey);
    }
    this.bot.dndService?.completeEndPreparation(sessionKey, id);
  }

  clearDndEndPreparing(sessionKey: string): void {
    const cur = this.state.transitions.preparing.get(sessionKey);
    if (cur === undefined) return;
    this.state.transitions.preparing.delete(sessionKey);
    cur.releaseLock();
    cur.resolveDone();
  }

  handleCombatPausedHandoff(sessionKey: string, main: SessionRecord, handedOff: boolean): void {
    const cur = this.state.transitions.preparing.get(sessionKey);
    if (cur === undefined || cur.stage !== 'awaiting_handoff') return;
    if (!handedOff) {
      this.finishDndEndPreparing(sessionKey, cur.id);
      return;
    }
    cur.stage = 'preparing';
    if (typeof main.agent?.whenIdle === 'function') {
      void main.agent.whenIdle()
        .catch(() => {})
        .finally(() => this.finishDndEndPreparing(sessionKey, cur.id));
    } else {
      this.finishDndEndPreparing(sessionKey, cur.id);
    }
  }

  private currentDndBlocker(
    key: string,
  ): { reason: Exclude<DndWaitBlockerReason, 'disposing'>; pending: Promise<unknown> } | undefined {
    const persona = this.state.transitions.personas.get(key);
    if (persona !== undefined) return { reason: 'persona', pending: persona };
    const transition = this.state.transitions.dnd.get(key);
    if (transition !== undefined) return { reason: 'transition', pending: transition };
    const prep = this.state.transitions.preparing.get(key);
    if (prep !== undefined) return { reason: 'end_prep', pending: prep.done };
    const mainAgent = this.state.findLiveMainAgent(key);
    if (mainAgent !== undefined && mainAgent.status !== 'idle' && typeof mainAgent.whenIdle === 'function') {
      return { reason: 'agent_busy', pending: mainAgent.whenIdle() };
    }
    return undefined;
  }

  /** 开团和切换复用同一套等待顺序。检查空闲后立即登记，再在下一微任务修改团档。 */
  private async runWithDndTransition<T>(
    params: DndTransitionOptions,
    action: string,
    work: (service: DndService, key: string, cancelWaitMs: number) => Promise<T>,
  ): Promise<T | { status: 'busy' | 'error'; message: string }> {
    const service = this.bot.dndService;
    if (!service) return { status: 'error', message: '跑团功能未启用（配置 dnd.enabled）' };
    const key = this.bot.sessionKey(params.scope, params.peerId);
    const deadline = Date.now() + Math.max(0, params.waitMs ?? DEFAULT_DND_TRANSITION_WAIT_MS);
    const cancelWaitMs = Math.max(0, params.cancelWaitMs ?? DEFAULT_DND_CANCEL_WAIT_MS);
    const busy = (reason: DndWaitBlockerReason) => ({ status: 'busy' as const, message: formatDndBusyMessage(reason, action) });
    while (true) {
      if (this.state.disposing) return busy('disposing');
      const blocker = this.currentDndBlocker(key);
      if (blocker === undefined) {
        const releaseLock = this.bot.contextLocks.acquire(key, 'dnd-transition', 60_000);
        const transition = Promise.resolve().then(async () => {
          try {
            if (this.state.disposing) return busy('disposing');
            this.recoverDndDiskState(key, { allowDuringTransition: true });
            return await work(service, key, cancelWaitMs);
          } finally {
            releaseLock();
            if (this.state.transitions.dnd.get(key) === transition) {
              this.state.transitions.dnd.delete(key);
            }
          }
        });
        this.state.transitions.dnd.set(key, transition);
        return transition;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return busy(blocker.reason);
      const before = Date.now();
      const timedOut = await waitTimedOut(blocker.pending, remaining);
      if (timedOut) {
        if (this.state.disposing) return busy('disposing');
        const still = this.currentDndBlocker(key);
        if (still === undefined) continue;
        return busy(still.reason);
      }
      // 同毫秒内 whenIdle 立即 resolve 但 status 尚未翻转时做最小退避，避免忙等又不误判真实快速轮次为 busy
      if (blocker.reason === 'agent_busy' && Date.now() - before === 0) {
        const backoff = Math.min(10, Math.max(0, deadline - Date.now()));
        if (backoff > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, backoff));
        }
      }
    }
  }

  private async cancelMainAgentIfRunning(
    key: string,
    waitMs: number,
    reason: string,
  ): Promise<void> {
    const liveMain = this.state.findLiveMainAgent(key);
    if (liveMain === undefined) return;
    const isIdle = (): boolean => liveMain.status === 'idle';
    if (isIdle()) return;
    try {
      liveMain.cancel({ kind: 'user', reason });
    } catch {
      // best effort
    }
    if (waitMs > 0 && typeof liveMain.whenIdle === 'function' && !isIdle()) {
      const timedOut = await waitTimedOut(liveMain.whenIdle(), waitMs);
      if (timedOut && !isIdle()) {
        this.state.logger.warn(`im-qqbot: 停团等待主 DM 回合收敛超时（${waitMs}ms），继续执行 key=${key}`);
      }
    }
  }

  /** `/dnd start` 与 `/dnd new` 的统一并发编排入口 */
  startDndSession(params: DndTransitionOptions & {
    adventureId?: string;
    fresh: boolean;
    keepParty?: boolean;
    ruleset?: DndRuleset;
  }): Promise<StartDndSessionOutcome> {
    const { scope, peerId, fresh } = params;
    const action = fresh ? '重开新团' : '开团';
    return this.runWithDndTransition<StartDndSessionOutcome>(params, action, async (service, key, cancelWaitMs) => {
      try {
        const existing = service.store.load(key);
        const targetId = params.adventureId ?? existing?.adventureId ?? service.library.list()[0]?.id;
        const targetAdventure = targetId === undefined ? undefined : service.library.get(targetId);
        if (targetAdventure === undefined) {
          const ids = service.library.list().map((a) => a.id).join('、');
          return { status: 'error', message: `没有这个模组: ${targetId ?? '(空)'}。可用：${ids}` };
        }
        const isReplacingCampaign = fresh || (existing !== undefined && existing.adventureId !== targetAdventure.id);
        if (isReplacingCampaign && this.bot.combatAgents !== undefined) {
          await this.bot.combatAgents.clearSessionState(key, {
            reason: fresh ? 'dnd_new' : 'dnd_switch_module',
            childIdleWaitMs: cancelWaitMs,
          });
        }
        const started = service.start(key, targetAdventure.id, fresh, {
          ...(params.keepParty !== undefined ? { keepParty: params.keepParty } : {}),
          ...(params.ruleset !== undefined ? { ruleset: params.ruleset } : {}),
        });
        const alreadyActive = started.alreadyActive === true;
        if (!alreadyActive) {
          this.state.retireChatRestart(scope, peerId);
          this.bot.dndButtons?.resetSession(key);
        }
        return {
          status: 'started',
          campaign: started.campaign,
          adventure: started.adventure,
          resumed: started.resumed,
          alreadyActive,
          carried: started.carried,
        };
      } catch (err) {
        return { status: 'error', message: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  /** 暂停当前团档后才能切换。 */
  switchDndSession(params: DndTransitionOptions & { target: string }): Promise<SwitchDndSessionOutcome> {
    const { scope, peerId, target } = params;
    return this.runWithDndTransition<SwitchDndSessionOutcome>(params, '切换团档', async (service, key, cancelWaitMs) => {
      const current = service.store.load(key);
      if (current?.active === true) {
        return { status: 'error', message: '当前团还在进行中，请先发送 /dnd end 暂停当前团档后再切换。' };
      }
      try {
        const result = service.switchArchive(key, target);
        this.state.retireChatRestart(scope, peerId);
        await this.bot.combatAgents?.clearSessionState(key, {
          reason: 'dnd_switch',
          childIdleWaitMs: cancelWaitMs,
        });
        this.bot.dndButtons?.resetSession(key);
        return {
          status: 'switched',
          switchedTo: result.switchedTo,
          adventure: result.adventure,
          ...(result.archivedPrevious !== undefined ? { archivedPrevious: result.archivedPrevious } : {}),
        };
      } catch (err) {
        return { status: 'error', message: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  /** `dnd_end` 工具的统一收口入口：与 `/dnd end` 共享 endPrep、dndEndPreparing、contextLocks 与按钮清理语义 */
  commitToolDndEnd(
    record: SessionRecord,
    options?: { summary?: string; isChild?: boolean },
  ): CommitToolDndEndResult {
    const service = this.bot.dndService;
    if (service === undefined) throw new Error('跑团功能未启用（配置 dnd.enabled）');
    const key = record.sessionKey;
    const summary = options?.summary;
    const isChild = options?.isChild ?? (this.bot.combatAgents?.isChild(record.agent) === true);
    this.recoverDndDiskState(key);
    const wasActive = service.active(key) !== undefined;
    if (wasActive && this.state.transitions.dnd.has(key)) {
      throw new Error('当前正在处理跑团状态切换，请勿重复停团。');
    }
    if (!wasActive) {
      const stopped = service.stop(key, summary);
      return { stopped, wasActive: false, isChild };
    }
    const endPrepId = randomUUID();
    const stopped = service.stop(key, summary, { endPrepId });
    if (stopped === undefined) {
      return { stopped: undefined, wasActive: false, isChild };
    }
    this.bot.dndButtons?.resetSession(key);
    const releaseLock = this.bot.contextLocks.acquire(key, 'dnd-end-prep', 3 * 60_000);
    const entry = this.registerDndEndPreparing(key, endPrepId, releaseLock, isChild ? 'awaiting_handoff' : 'preparing');
    if (isChild && this.bot.combatAgents !== undefined) {
      if (this.bot.combatAgents.onPausedHandoff === undefined) {
        this.bot.combatAgents.onPausedHandoff = (k, main, handedOff) => this.handleCombatPausedHandoff(k, main, handedOff);
      }
    } else if (typeof record.agent?.whenIdle === 'function') {
      void record.agent.whenIdle()
        .catch(() => {})
        .finally(() => this.finishDndEndPreparing(key, entry.id));
    } else {
      this.finishDndEndPreparing(key, entry.id);
    }
    return { stopped, wasActive: true, isChild };
  }

  async endDndSession(params: {
    scope: ChatScope;
    peerId: string;
    senderId: string;
    target: ReplyTarget;
    summary?: string;
    cancelWaitMs?: number;
  }): Promise<EndDndSessionOutcome> {
    const { scope, peerId } = params;
    const key = this.bot.sessionKey(scope, peerId);
    if (this.state.disposing) return { status: 'busy', message: formatDndBusyMessage('disposing', '停团') };
    if (this.state.transitions.dnd.has(key)) {
      return { status: 'busy', message: formatDndBusyMessage('transition', '停团') };
    }
    if (this.state.transitions.preparing.has(key)) {
      return { status: 'busy', message: '⏳ 当前已在停团备团收尾中，请等待 DM 完成停团确认。' };
    }
    // 严格遵守锁序（先在 dndTransitions 外等待 personaTransitions），彻底消除双向互等死锁
    if (this.state.transitions.personas.has(key)) {
      await this.bot.waitForPersonaSwitch(scope, peerId);
      if (this.state.disposing) return { status: 'busy', message: formatDndBusyMessage('disposing', '停团') };
      if (this.state.transitions.dnd.has(key) || this.state.transitions.personas.has(key)) {
        return { status: 'busy', message: formatDndBusyMessage('transition', '停团') };
      }
      if (this.state.transitions.preparing.has(key)) {
        return { status: 'busy', message: '⏳ 当前已在停团备团收尾中，请等待 DM 完成停团确认。' };
      }
    }
    if (this.bot.dndService === undefined) return { status: 'error', message: '跑团功能未启用（配置 dnd.enabled）' };
    this.recoverDndDiskState(key);
    const precheck = this.bot.dndService.validateStop(key, params.summary);
    if (!precheck.ok) {
      return precheck.reason === 'inactive'
        ? { status: 'inactive' }
        : { status: 'error', message: precheck.message ?? '结团摘要无效' };
    }

    const cancelWaitMs = Math.max(0, params.cancelWaitMs ?? DEFAULT_DND_CANCEL_WAIT_MS);
    const transition = Promise.resolve().then(async (): Promise<EndDndSessionOutcome> => {
      if (this.state.disposing) return { status: 'busy', message: formatDndBusyMessage('disposing', '停团') };
      const releaseLock = this.bot.contextLocks.acquire(key, 'dnd-end-prep', 3 * 60_000);
      let handedOff = false;
      const endPrepId = randomUUID();
      try {
        let stopped = false;
        const stopNow = async (): Promise<void> => {
          await this.cancelMainAgentIfRunning(key, cancelWaitMs, 'dnd_end');
          stopped = this.bot.dndService!.stop(key, params.summary, { endPrepId, skipStateChange: true }) !== undefined;
        };
        const combatPaused = this.bot.combatAgents !== undefined
          ? await this.bot.combatAgents.pauseForSessionEnd(key, stopNow, { childIdleWaitMs: cancelWaitMs })
          : (await stopNow(), undefined);
        if (!stopped) return { status: 'inactive' };
        this.bot.dndButtons?.resetSession(key);
        if (this.bot.dndService!.onStateChange !== undefined) {
          this.bot.dndService!.onStateChange(key);
        } else {
          this.syncDndTools(key);
        }
        try {
          const main = combatPaused?.main ?? this.state.sessions.get(key) ?? await this.state.openSession(scope, peerId, params.senderId, params.target);
          main.replyTarget = params.target;
          main.lastActivity = Date.now();
          if (params.senderId) noteSender(main, params.senderId);
          this.bot.dndToolScope?.sync(main);
          const prompt = this.bot.dndService!.buildEndPreparationPrompt(key, {
            ...(params.summary !== undefined ? { userSummary: params.summary } : {}),
            ...(combatPaused?.handoff !== undefined ? { combatHandoff: combatPaused.handoff } : {}),
          });
          const entry = this.registerDndEndPreparing(key, endPrepId, releaseLock, 'preparing');
          main.agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }));
          handedOff = true;
          void main.agent.whenIdle()
            .catch(() => {})
            .finally(() => this.finishDndEndPreparing(key, entry.id));
          return { status: 'handed_off' };
        } catch (err) {
          const cur = this.state.transitions.preparing.get(key);
          if (cur?.id === endPrepId) {
            this.state.transitions.preparing.delete(key);
            cur.resolveDone();
          }
          this.bot.dndService?.completeEndPreparation(key, endPrepId);
          this.state.logger.warn(`im-qqbot: 停团自动唤醒 DM 备团失败 key=${key}: ${err instanceof Error ? err.message : String(err)}`);
          return { status: 'paused_fallback', message: '⏸ 进度、角色卡与停团交接已保存（自动唤醒 DM 备团失败，可稍后 @ 我备团）。' };
        }
      } finally {
        if (!handedOff) releaseLock();
        if (this.state.transitions.dnd.get(key) === transition) {
          this.state.transitions.dnd.delete(key);
        }
      }
    });
    this.state.transitions.dnd.set(key, transition);
    return await transition;
  }

  /** 团开始或暂停后，让这个会话看得到的跑团工具跟上；会话不在内存里时等它下次创建再定 */
  syncDndTools(sessionKey: string): void {
    if (this.bot.dndService?.active(sessionKey) !== undefined) this.clearDndEndPreparing(sessionKey);
    const record = this.state.sessions.get(sessionKey);
    if (record !== undefined) this.bot.dndToolScope?.sync(record);
    const child = this.bot.combatAgents?.current(sessionKey);
    if (child !== undefined) this.bot.dndToolScope?.sync(child);
  }
}
