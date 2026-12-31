/** 人设切换、跨会话交接和 /new。 */
import { randomUUID } from 'node:crypto';
import { SessionId } from '@deepseek-ai/dsh-session';
import {
  activeHandoff,
  collectHandoffInput,
  generatePersonaHandoff,
  handoffSince,
  previousWindow,
} from '../features/persona-handoff.ts';
import type { PersonaSwitchState } from '../features/persona-store.ts';
import type { SwitchPersonaOutcome } from '../features/persona-switch.ts';
import type { JudgeLlm } from '../features/reply-judge.ts';
import {
  advanceRestartCursor,
  collectRestartInput,
  restartTranscript,
  type RestartInput,
} from '../features/session-handoff.ts';
import { getHostService, readSessionEvents } from '../host-adapter/index.ts';
import type { ModelRoute } from '../model/types.ts';
import { createPersonaHandoffMessage, isPersonaHandoffSource } from '../shared/message-source.ts';
import type { ChatScope } from '../types.ts';
import { classifySessionError, isSessionNotFoundError } from './errors.ts';
import { personaSession } from './persona-consult.ts';
import { listScheduleMigrations, scheduleStorageHome } from './schedule-migration.ts';
import type { SessionManager, SessionRuntime } from './session-manager.ts';
import { markLiveSelectionWatermark, sameModelRoute } from './session-model-selection.ts';
import { track } from './session-transitions.ts';
import type { DshAgentHandle, SessionRecord } from './types.ts';

type Bot = Pick<SessionManager,
  'personaStore' | 'sessionKey' | 'contextLocks' | 'dndService' | 'getPersonaSwitchState'
  | 'personaConsult' | 'sessionIdFor' | 'waitForDndTransition' | 'recoverPersonaTransition'
  | 'remove' | 'isSessionArchived'>;
type State = Pick<SessionRuntime,
  'logger' | 'schedules' | 'retiredSessionIds' | 'modelResolver' | 'personaRoutes' | 'routeOf'
  | 'modelSelection' | 'ctx' | 'restarts' | 'sessions' | 'transitions' | 'disposing'
  | 'recoverDndDiskState' | 'currentSessionId' | 'agents' | 'openSession' | 'getScheduleService'
  | 'config' | 'isTransitioning' | 'findLiveMainAgent' | 'sessionPreset'
  | 'resumeWithOwnershipRetry' | 'resolveRoute' | 'unsent' | 'skippedCalls'>;

export class SessionPersonas {
  constructor(private readonly bot: Bot, private readonly state: State) {}

  /** 启动/重连检测到上次人设切换中途崩溃的事务标记时，按阶段清理悬挂或补齐会话指向。 */
  recoverPersonaTransition(scope: ChatScope, peerId: string): void {
    const tr = this.bot.personaStore?.getTransition?.(peerId, scope);
    if (tr === undefined) return;
    const key = this.bot.sessionKey(scope, peerId);
    const releaseLock = this.bot.contextLocks.acquire(key, 'persona-recovery', 60_000);
    try {
      this.state.logger.warn(`persona transition recovery: key=${key} phase=${tr.phase} ${tr.fromPersona}->${tr.toPersona}`);
      if (tr.phase === 'handoff') {
        this.bot.personaStore?.handoffs?.recoverInterrupted?.(key, '人设切换中途中断，保留原人设');
        this.bot.personaStore?.finishTransition?.(peerId, scope);
      } else if (tr.phase === 'committing') {
        if (tr.sourceSessionId !== tr.targetSessionId) {
          this.state.schedules.capture(key, tr.sourceSessionId);
          this.state.retiredSessionIds.set(tr.sourceSessionId, key);
        }
        this.state.modelResolver.setSessionId(key, tr.targetSessionId);
        this.bot.personaStore?.finishTransition?.(peerId, scope);
      }
    } finally {
      releaseLock();
    }
  }

  /** 将 model-prefs 中的新 sessionId 同步写回 persona-state.json 当前人设槽位，消除双文件漂移 */
  syncPersonaSessionBinding(scope: ChatScope, peerId: string, sessionId: string): void {
    const store = this.bot.personaStore;
    if (store === undefined || typeof store.rememberSession !== 'function') return;
    const personaId = store.currentId(peerId, scope);
    if (store.sessionFor?.(peerId, personaId, scope) === sessionId) return;
    try {
      store.rememberSession(peerId, personaId, sessionId, scope);
    } catch (err) {
      this.state.logger.warn(`sync persona session failed: key=${this.bot.sessionKey(scope, peerId)} persona=${personaId} err=${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async applyPersonaHandoff(record: SessionRecord): Promise<void> {
    const route = this.state.personaRoutes.get(record.sessionKey);
    if (route) {
      const current = this.state.routeOf(record);
      if (!sameModelRoute(current, route)) this.state.modelSelection.apply(this.state.ctx, record.agent, route);
      this.state.personaRoutes.delete(record.sessionKey);
    }
    const persona = this.bot.personaStore?.currentId(record.peerId, record.scope) ?? 'default';
    if (this.bot.dndService?.active(record.sessionKey)) {
      this.state.restarts.retire(record.sessionKey, persona, record.sessionId, this.bot.personaStore?.handoffs);
      return;
    }
    await this.receivePersonaHandoff(record, persona);
    if (this.state.sessions.get(record.sessionKey) === record) this.state.restarts.receive(record, persona, this.bot.personaStore?.handoffs);
  }

  async waitForPersonaSwitch(scope: ChatScope, peerId: string): Promise<void> {
    const key = this.bot.sessionKey(scope, peerId);
    await this.state.transitions.personas.get(key);
    this.recoverPersonaTransition(scope, peerId);
  }

  getPersonaSwitchState(scope: ChatScope, peerId: string): PersonaSwitchState {
    const key = this.bot.sessionKey(scope, peerId);
    if (this.state.transitions.personas.has(key)) return 'transitioning';
    if (this.bot.personaStore?.getTransition?.(peerId, scope) !== undefined) return 'recovering';
    return 'idle';
  }

  canStartPersonaConsult(record: SessionRecord): boolean {
    const key = record.sessionKey;
    return !this.state.disposing && this.state.sessions.get(key) === record && record.agent.status === 'running'
      && this.bot.getPersonaSwitchState(record.scope, record.peerId) === 'idle' && !this.state.transitions.dndBusy(key) && !this.bot.dndService?.active(key) && !record.compacting
      && !this.state.transitions.compacting.has(key) && !this.state.restarts.unfinished(key, record.sessionId);
  }

  switchPersona(peerId: string, personaId: string, scope: ChatScope = 'group'): Promise<SwitchPersonaOutcome> {
    const key = this.bot.sessionKey(scope, peerId);
    if (this.state.transitions.personas.has(key) || this.state.transitions.compacting.has(key) || this.bot.personaConsult?.busy(key)) return Promise.resolve('busy');
    if (this.state.restarts.unfinished(key, this.bot.sessionIdFor(scope, peerId))) return Promise.resolve('restart-pending');
    // 下一微任务才开始，确保恢复旧会话之前，入站等待锁已经存在。
    const transition = Promise.resolve().then(() => this.performPersonaSwitch(peerId, personaId, scope));
    return track(this.state.transitions.personas, key, transition);
  }

  private async performPersonaSwitch(peerId: string, personaId: string, scope: ChatScope): Promise<SwitchPersonaOutcome> {
    if (this.state.disposing) return 'busy';
    const key = this.bot.sessionKey(scope, peerId);
    await this.bot.waitForDndTransition(scope, peerId);
    if (this.state.disposing || this.state.transitions.dndBusy(key)) return 'busy';
    this.state.recoverDndDiskState(key);
    this.bot.recoverPersonaTransition(scope, peerId);
    const store = this.bot.personaStore;
    const currentId = store?.currentId(peerId, scope);
    if (store === undefined || currentId === personaId) return 'same';
    // 开团的存档跟着会话走，中途换人设 DM 就换人了
    if (this.bot.dndService?.active(key) !== undefined) return 'dnd';
    let record = this.state.sessions.get(key);
    if (record !== undefined && (record.agent.status !== 'idle' || record.compacting)) return 'busy';

    const releaseLock = this.bot.contextLocks.acquire(key, 'persona-switch', 5 * 60_000);
    let transitionStarted = false;
    const abortTransition = (): void => {
      if (!transitionStarted) return;
      transitionStarted = false;
      try {
        store.finishTransition?.(peerId, scope);
      } catch (err) {
        this.state.logger.warn(`persona transition cleanup failed: key=${key} err=${err instanceof Error ? err.message : String(err)}`);
      }
    };

    try {
      let incomplete = false;
      let sourceRoute: ModelRoute | undefined;
      let sourceSessionId = record?.sessionId ?? this.state.currentSessionId(key);
      const targetSessionId = personaSession(store, key, peerId, personaId, scope) ?? randomUUID();
      const targetBusy = () => this.bot.personaConsult?.ownsChat(scope, peerId)
        && this.state.agents.get(SessionId(targetSessionId))?.status === 'running';
      if (targetBusy()) return 'busy';

      const ensureTransitionBegun = (): boolean => {
        if (transitionStarted) return true;
        try {
          store.beginTransition?.({
            scope,
            peerId,
            fromPersona: currentId!,
            toPersona: personaId,
            sourceSessionId,
            targetSessionId,
          });
          transitionStarted = true;
          return true;
        } catch (err) {
          this.state.logger.warn(`persona transition persistence failed: key=${key} err=${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      };

      if (store.handoffs !== undefined) {
        try {
          // 空闲回收或进程重启后，也要先恢复来源历史；不能把“不在内存”当成没有对话。
          record ??= await this.state.openSession(scope, peerId, peerId, { scope, targetId: peerId });
          if (record.agent.status !== 'idle' || record.compacting) return 'busy';
          sourceSessionId = record.sessionId;
          if (!ensureTransitionBegun()) return 'failed';
          sourceRoute = this.state.routeOf(record);
          const events = [...readSessionEvents(record.agent.session)];
          const previous = store.handoffs.read(key);
          const latest = activeHandoff(previous);
          const prior = previousWindow(previous, record.sessionId);
          const input = collectHandoffInput(record.sessionId, events, record.agent.session.surface?.nodes,
            handoffSince(previous, currentId!, record.sessionId), prior);
          // /new 后首句之前，交接可能只在磁盘，或者只进入了待送收件箱，尚无 user/message。
          const restart = previous.window?.sessionId === record.sessionId ? previous.window : undefined;
          if (restart) input.transcript = restartTranscript(input.transcript, restart);
          else if (previous.pending) input.incomplete = latest?.incomplete;
          input.schedules = await listScheduleMigrations(this.state.getScheduleService(), scheduleStorageHome(), record.sessionId);
          const attempt = input.transcript || previous.pending ? store.handoffs.begin(key, currentId!, input) : undefined;
          let summary: string | undefined;
          let failure: unknown;
          let maintenance: AbortSignal | undefined;
          if (attempt) {
            try {
              summary = await record.agent.runMaintenance((signal) => {
                maintenance = signal;
                const llm = getHostService<JudgeLlm>(this.state.ctx, 'llm');
                if (!llm || !sourceRoute?.provider || !sourceRoute.model) throw new Error('交接模型不可用');
                const background = latest && !restart ? `版本 ${latest.version}；时间 ${latest.at}\n${latest.summary}` : '';
                const { fromPersona, at, cursor } = attempt;
                return generatePersonaHandoff(llm, { provider: sourceRoute.provider, model: sourceRoute.model },
                  background, attempt.transcript, signal, {
                    resume: attempt.progress, source: { fromPersona, at, cursor },
                    save: (chars, draft) => store.handoffs.checkpoint(key, attempt.id, chars, draft),
                  });
              });
            } catch (err) {
              failure = err;
            }
          }
          const after = readSessionEvents(record.agent.session);
          if (maintenance?.aborted || record.agent.status !== 'idle' || this.state.sessions.get(key) !== record
            || after.length !== events.length || after.at(-1)?.seq !== events.at(-1)?.seq || !sameModelRoute(sourceRoute, this.state.routeOf(record))) {
            if (attempt) store.handoffs.fail(key, attempt.id, maintenance?.aborted ? '人设切换已取消' : '生成期间历史发生变化，请重新切换');
            abortTransition();
            return 'busy';
          }
          if (attempt) {
            if (summary !== undefined) {
              store.handoffs.complete(key, attempt.id, summary);
            } else {
              incomplete = true;
              const reason = failure instanceof Error ? failure.message : String(failure);
              store.handoffs.fail(key, attempt.id, reason);
              this.state.logger.warn(`persona handoff incomplete: key=${key} attempt=${attempt.id} err=${reason}`);
            }
          }
        } catch (err) {
          // 落盘失败不能继续切换，否则连“哪些没覆盖”也无法保证。
          abortTransition();
          this.state.logger.warn(`persona handoff persistence failed: key=${key} err=${err instanceof Error ? err.message : String(err)}`);
          return 'failed';
        }
      }
      if (!ensureTransitionBegun()) return 'failed';
      if (this.state.disposing || this.state.transitions.dndBusy(key) || targetBusy()) {
        abortTransition();
        return 'busy';
      }
      try {
        // 人格只改变设定和历史，不应把 Web 实际选用的模型悄悄换回聊天默认。
        if (sourceRoute) this.state.modelResolver.setOverride(key, sourceRoute);
        if (typeof store.commitTransition === 'function') {
          store.commitTransition(peerId, scope);
        } else {
          store.rememberSession(peerId, currentId!, sourceSessionId, scope);
          store.select(peerId, personaId, scope);
        }
      } catch (err) {
        abortTransition();
        this.state.logger.warn(`persona selection persistence failed: key=${key} err=${err instanceof Error ? err.message : String(err)}`);
        return 'failed';
      }
      if (sourceRoute) {
        this.state.personaRoutes.set(key, sourceRoute);
      }
      const targetLive = this.state.agents.get(SessionId(targetSessionId));
      markLiveSelectionWatermark(targetLive);
      this.state.restarts.retire(key, currentId!, sourceSessionId, store.handoffs);
      if (scope === 'group' && store.handoffs) {
        advanceRestartCursor(this.state.config.appId, peerId, sourceSessionId, targetSessionId, false);
      }
      await this.bot.remove(scope, peerId, targetSessionId);
      store.finishTransition?.(peerId, scope);
      return incomplete ? 'handoff-incomplete' : 'ok';
    } finally {
      releaseLock();
    }
  }

  /** 在目标人格自己的历史之后追加，成功写入会话后才记接收版本；下一条新消息在它之后。 */
  private async receivePersonaHandoff(record: SessionRecord, persona: string): Promise<void> {
    const store = this.bot.personaStore;
    if (!store?.handoffs) return;
    const session = record.agent.session;
    const events = readSessionEvents(session);
    const receipt = store.handoffs.read(record.sessionKey).received[persona];
    // 旧版曾在真正持久化前记接收；加载后没有交接事件时要补送，不能只信账本。
    // 收件箱的 inserted 是持久化输入；宿主在消费它时先建立 system head，
    // 不能在空 surface 上直接 append user/message。
    const deliveredMessages = events.flatMap((event, index) => {
      if (event.type !== 'agent/inbox/spliced' && event.type !== 'user/message') return [];
      const data = (event.data ?? event.message ?? event) as { inserted?: unknown[] };
      const messages = event.type === 'agent/inbox/spliced' ? data.inserted ?? [] : [data];
      return messages.flatMap(message => {
        const m = message as { source?: unknown; content?: Array<{ text?: string }> };
        return isPersonaHandoffSource(m?.source) ? [{ content: m.content, index }] : [];
      });
    });
    const hasDurableDelivery = deliveredMessages.some(({ content }) => {
      return content?.some((block) => {
        const text = block.text ?? '';
        return receipt !== undefined && (receipt.version === 0 || text.includes(`版本 ${receipt.version}；`))
          && (receipt.attemptId === undefined || text.includes(receipt.attemptId));
      });
    });
    const delivery = store.handoffs.delivery(record.sessionKey, persona, record.sessionId, !hasDurableDelivery);
    if (!delivery) return;
    if (!record.agent.send) throw new Error('当前宿主不支持交接持久化收件箱');
    // 会话已写入、接收账本尚未写入时崩溃：从正文识别已送达记录，避免再次追加。
    const alreadyWritten = deliveredMessages.find(({ content }) => content?.some(block => block.text === delivery.text));
    // 补记账本时定位到当初的交付时刻，不跳过此后追加的真实消息。
    const priorIndex = (alreadyWritten?.index ?? events.length) - 1;
    const priorSeq = events[priorIndex]?.seq ?? priorIndex;
    if (!alreadyWritten) record.agent.send(createPersonaHandoffMessage(delivery.text), 'next-step', false);
    store.handoffs.acknowledge(record.sessionKey, persona, record.sessionId, delivery.version, delivery.attemptId,
      priorSeq);
  }

  /** 开团成功后立刻撤销聊天补送，即使团内没有普通消息触发 getOrCreate。 */
  retireChatRestart(scope: ChatScope, peerId: string): void {
    const key = this.bot.sessionKey(scope, peerId);
    const persona = this.bot.personaStore?.currentId(peerId, scope) ?? 'default';
    this.state.restarts.retire(key, persona, this.bot.sessionIdFor(scope, peerId), this.bot.personaStore?.handoffs);
  }

  /** 恢复已回收的旧会话只为取材，不新建，不把旧工具或预设挂到新会话。 */
  async startNewSession(scope: ChatScope, peerId: string, options: { handoff: boolean }): Promise<boolean | 'busy' | 'unavailable'> {
    const key = this.bot.sessionKey(scope, peerId);
    // 命令在消息串行队列之外。维护阶段的 agent 对外也是 idle，须单独看压缩占用。
    const busy = () => this.state.disposing || this.state.isTransitioning(key) || this.state.transitions.opening.has(key)
      || this.state.transitions.waking.has(key) || this.state.transitions.compacting.has(key) || this.state.sessions.get(key)?.compacting;
    if (busy()) return 'busy';
    const oldId = this.bot.sessionIdFor(scope, peerId);
    const nextId = randomUUID();
    const store = this.bot.personaStore?.handoffs;
    const persona = this.bot.personaStore?.currentId(peerId, scope) ?? 'default';
    const carry = options.handoff && !this.bot.dndService?.active(key) && !this.bot.isSessionArchived(oldId);
    // 尚未领取的新人格交接比目标人格原来那份历史新。让新会话直接收它，不再搬旧话题。
    const incoming = carry && store?.delivery(key, persona, oldId);
    let input: RestartInput | undefined;
    let route: ModelRoute | undefined;
    let temp: DshAgentHandle | undefined;
    try {
      if (carry && !incoming) {
        let state = store?.read(key);
        const queued = state?.restarts?.[persona];
        if (state && queued?.sessionId === oldId && !queued.supplement) {
          input = { fallback: queued.text, window: previousWindow(state, oldId) ?? { lines: [queued.text] } };
        }
        let agent = this.state.findLiveMainAgent(key);
        if (!agent && !input) {
          await this.state.transitions.waitForRelease(key, this.state.logger);
          const preset = await this.state.sessionPreset(key, oldId);
          if (busy() || this.bot.sessionIdFor(scope, peerId) !== oldId) return 'busy';
          try {
            temp = await this.state.resumeWithOwnershipRetry(oldId, this.state.modelResolver.getResumeRoute(key), preset.setup);
            agent = temp.agent;
          } catch (err) {
            if (classifySessionError(err) === 'session-busy') return 'busy';
            if (!isSessionNotFoundError(err)) {
              this.state.logger.warn('/new 无法恢复来源会话，保留原绑定: key=' + key);
              return 'unavailable';
            }
          }
          state = store?.read(key);
        }
        if (agent) {
          if (agent.status !== 'idle' || busy()) return 'busy';
          const prior = state && previousWindow(state, oldId);
          const unfinished = this.state.restarts.unfinished(key, oldId);
          route = this.state.resolveRoute(key, agent);
          input = collectRestartInput(oldId, readSessionEvents(agent.session), agent.session.surface?.nodes,
            prior, state && handoffSince(state, persona, oldId), unfinished) ?? input;
        }
      }
      if (this.bot.sessionIdFor(scope, peerId) !== oldId || busy()
        || (carry && (this.bot.dndService?.active(key) || this.state.sessions.get(key)?.agent.status === 'running'))) return 'busy';
      // 先落盘保底内容，摘要完成时按目标 ID 更新，首句不等模型。
      this.state.restarts.stage(key, persona, oldId, nextId, store, input, !options.handoff,
        getHostService<JudgeLlm>(this.state.ctx, 'llm'), route, this.state.logger);
      if (!options.handoff) {
        this.state.unsent.delete(key);
        this.state.skippedCalls.delete(key);
      }
      if (scope === 'group' && !this.bot.dndService?.active(key) && (carry || !options.handoff)) {
        advanceRestartCursor(this.state.config.appId, peerId, oldId, nextId, !options.handoff);
      }
      void this.bot.remove(scope, peerId, nextId);
      return Boolean(input || incoming);
    } finally {
      if (temp && this.state.sessions.get(key)?.agent !== temp.agent) await this.state.transitions.release(key, temp);
    }
  }
}
