/** 定时唤醒只恢复已有会话，绝不创建或更换绑定。 */
import { readdirSync } from 'node:fs';
import { SessionId } from '@deepseek-ai/dsh-session';
import { DEFAULT_PERSONA_ID } from '../features/persona-store.ts';
import { getHostScheduleService, getHostService } from '../host-adapter/index.ts';
import { ModelResolver } from '../model/model-resolver.ts';
import { readStoredPrefsSnapshot } from '../model/prefs-store.ts';
import { qqbotMemoryDir, sanitizeStorageKey } from '../shared/paths.ts';
import type { ChatScope } from '../types.ts';
import { isSessionNotFoundError } from './errors.ts';
import type { PeerScheduleBinding, ScheduleServiceLike } from './schedule-migration.ts';
import type { SessionManager, SessionRuntime } from './session-manager.ts';
import { track } from './session-transitions.ts';
import type { DshAgent, DshAgentHandle } from './types.ts';

type Bot = Pick<SessionManager,
  'sessionKey' | 'sessionIdFor' | 'personaStore' | 'toolAccess' | 'listPeerScheduleBindings'
  | 'waitForPersonaSwitch' | 'waitForDndTransition'>;
type State = Pick<SessionRuntime,
  'schedules' | 'ctx' | 'agents' | 'config' | 'sessions' | 'prefsPath' | 'modelResolver'
  | 'memoryDir' | 'deriveSessionId' | 'disposing' | 'transitions' | 'logger' | 'sessionPreset'
  | 'resumeWithOwnershipRetry' | 'currentSessionId' | 'attachSession' | 'applyPersonaHandoff'>;

export class SessionSchedules {
  constructor(private readonly bot: Bot, private readonly state: State) {}

  /** 在 getOrCreate 成功后调用，返回未能原地改绑的任务提示。 */
  takeScheduleMigration(scope: ChatScope, peerId: string): Promise<string | undefined> {
    return this.state.schedules.take(this.bot.sessionKey(scope, peerId), () => this.getScheduleService(), () => this.bot.sessionIdFor(scope, peerId));
  }

  getScheduleService(): ScheduleServiceLike | undefined {
    return getHostScheduleService(this.state.ctx);
  }

  /** 供 /bot-doctor 审计与安全修复复用宿主 schedule 服务 */
  public getScheduleServiceForAudit(): ScheduleServiceLike | undefined {
    return this.getScheduleService();
  }

  /** 探测某个 sessionId 在进程内或宿主持久化层中的健康状态（只读，不创建新会话、不抢占写锁） */
  public async probeSessionHealth(sessionId: string): Promise<'ok' | 'missing' | 'corrupt'> {
    if (!sessionId || sessionId.trim() === '') return 'missing';
    if (this.state.agents.get(sessionId) !== undefined) return 'ok';
    interface SessionPersistenceProbeLike {
      stat?(id: string): Promise<unknown>;
      open?(id: string, access: 'read' | 'write'): Promise<{ read?(offset?: number, length?: number): Promise<unknown>; close?(): Promise<void> }>;
      load?(id: string): Promise<unknown>;
    }
    const persistence = getHostService<SessionPersistenceProbeLike>(this.state.ctx, 'sessionPersistence');
    if (typeof persistence?.stat === 'function') {
      try {
        const snap = await persistence.stat(sessionId);
        if (snap === undefined || snap === null) return 'missing';
        if (typeof persistence.open === 'function') {
          const handle = await persistence.open(sessionId, 'read');
          try {
            await handle.read?.(0, 1);
          } finally {
            await handle.close?.().catch(() => {});
          }
        }
        return 'ok';
      } catch (err) {
        return isSessionNotFoundError(err) ? 'missing' : 'corrupt';
      }
    }
    if (typeof persistence?.load === 'function') {
      try {
        await persistence.load(sessionId);
        return 'ok';
      } catch (err) {
        return isSessionNotFoundError(err) ? 'missing' : 'corrupt';
      }
    }
    return 'missing';
  }

  /**
   * 汇总本 bot（当前 appId）全部已知 QQ peer 的活跃与历史人设会话绑定关系。
   * 覆盖内存活跃会话、persona-state.json、model-prefs.json 以及已配置白名单群/私聊派生默认会话。
   */
  public listPeerScheduleBindings(): PeerScheduleBinding[] {
    const appId = this.state.config.appId ?? '';
    const prefix = `qqbot:${appId}:`;
    const peerMap = new Map<string, { scope: ChatScope; peerId: string; personaSessions: Record<string, string> }>();
    const addPeer = (scope: ChatScope, peerId: string): { scope: ChatScope; peerId: string; personaSessions: Record<string, string> } | undefined => {
      const trimmed = peerId.trim();
      if (!trimmed) return undefined;
      const mapKey = `${scope}:${trimmed}`;
      let entry = peerMap.get(mapKey);
      if (entry === undefined) {
        entry = { scope, peerId: trimmed, personaSessions: {} };
        peerMap.set(mapKey, entry);
      }
      return entry;
    };
    const addStoredPeer = (key: string) => {
      for (const scope of ['group', 'c2c'] as const) {
        const start = `${prefix}${scope}:`;
        if (key.startsWith(start)) return addPeer(scope, key.slice(start.length));
      }
    };

    // 1. 内存中活跃会话
    for (const record of this.state.sessions.values()) {
      addPeer(record.scope, record.peerId);
    }

    // 2. persona-state.json 中记录的所有 peer 及历史人设会话
    const personaList = this.bot.personaStore?.listPeerSessions?.() ?? [];
    for (const snap of personaList) {
      const entry = addPeer(snap.scope, snap.peerId);
      if (entry !== undefined) {
        for (const [personaId, sid] of Object.entries(snap.sessions)) {
          if (personaId && sid) entry.personaSessions[personaId] = sid;
        }
      }
    }

    // 3. model-prefs.json 中属于本 bot 的 sessionKey（单一读路径：readStoredPrefsSnapshot）
    if (this.state.prefsPath !== undefined || this.state.modelResolver instanceof ModelResolver) {
      const snapshot = readStoredPrefsSnapshot(this.state.prefsPath);
      for (const key of snapshot.knownKeys) addStoredPeer(key);
    }

    // 4. 群历史记忆目录中已落盘的群（覆盖开放模式下升级前从未写过 prefs/persona-state 的派生默认群会话）
    if (appId !== '') {
      const memDir = this.state.memoryDir ?? qqbotMemoryDir();
      const filePrefix = `${sanitizeStorageKey(appId)}-`;
      try {
        for (const name of readdirSync(memDir)) {
          if (!name.startsWith(filePrefix)) continue;
          const rest = name.slice(filePrefix.length);
          let groupId: string | undefined;
          if (rest.endsWith('.cursor.json')) groupId = rest.slice(0, -'.cursor.json'.length);
          else if (rest.endsWith('.aliases.json')) groupId = rest.slice(0, -'.aliases.json'.length);
          else if (rest.endsWith('.jsonl')) groupId = rest.slice(0, -'.jsonl'.length);
          if (groupId) addPeer('group', groupId);
        }
      } catch {
        // 群记忆目录不存在或不可读时跳过
      }
    }

    // 5. 配置/白名单中已知的群与用户（支持尚未写入 prefs/persona-state 的派生默认会话）
    for (const g of this.state.config.access?.groupAllow ?? []) addPeer('group', g);
    for (const g of this.state.config.toolAccess?.fullAccessGroups ?? []) addPeer('group', g);
    for (const g of this.bot.toolAccess?.store?.groups ?? []) addPeer('group', g);
    if (this.state.config.ownerOpenid) addPeer('c2c', this.state.config.ownerOpenid);
    for (const u of this.state.config.adminOpenids ?? []) addPeer('c2c', u);
    for (const u of this.state.config.access?.c2cAllow ?? []) addPeer('c2c', u);

    const out: PeerScheduleBinding[] = [];
    for (const entry of peerMap.values()) {
      const key = this.bot.sessionKey(entry.scope, entry.peerId);
      const activeSessionId = this.bot.sessionIdFor(entry.scope, entry.peerId);
      const activePersonaId = this.bot.personaStore?.currentId?.(entry.peerId, entry.scope) ?? DEFAULT_PERSONA_ID;
      const seenOtherIds = new Set<string>([activeSessionId]);
      const otherPersonaSessions: Array<{ personaId: string; sessionId: string }> = [];
      for (const [personaId, sid] of Object.entries(entry.personaSessions)) {
        if (!sid || seenOtherIds.has(sid)) continue;
        seenOtherIds.add(sid);
        otherPersonaSessions.push({ personaId, sessionId: sid });
      }
      const derivedId = this.state.deriveSessionId(key);
      if (!seenOtherIds.has(derivedId)) {
        seenOtherIds.add(derivedId);
        otherPersonaSessions.push({ personaId: DEFAULT_PERSONA_ID, sessionId: derivedId });
      }
      out.push({
        scope: entry.scope,
        peerId: entry.peerId,
        activeSessionId,
        activePersonaId,
        otherPersonaSessions,
      });
    }
    return out.sort((a, b) => a.scope.localeCompare(b.scope) || a.peerId.localeCompare(b.peerId));
  }

  /**
   * 响应宿主 `schedule/resolve-agent` 瀑布钩子：
   * 仅接管属于本 bot 某个 QQ peer「当前活跃绑定 sessionId」的会话，将其恢复并注册进 `sessions`
   * （`replyTarget = { scope, targetId: peerId }`），确保定时触发的回复能路由回 QQ；
   * 非本 bot 活跃绑定（如 Web 会话、旧人设会话或未绑定孤儿会话）一律 `return next()` 放行，绝不劫持。
   */
  public async resolveScheduleAgent(
    sessionId: string,
    next: () => Promise<DshAgent>,
  ): Promise<DshAgent> {
    if (this.state.disposing || !sessionId) return next();

    // 1. 已在本 bot 活跃会话表中直接复用（保留已有 replyTarget / msgId）
    for (const record of this.state.sessions.values()) {
      if (record.sessionId === sessionId) {
        record.lastActivity = Date.now();
        return record.agent;
      }
    }

    // 2. 反查本 bot 当前活跃 QQ peer 绑定（仅匹配 activeSessionId，不匹配 retired / 旧人设）
    const binding = this.bot.listPeerScheduleBindings().find((item) => item.activeSessionId === sessionId);
    if (binding === undefined) return next();

    await this.bot.waitForPersonaSwitch(binding.scope, binding.peerId);
    await this.bot.waitForDndTransition(binding.scope, binding.peerId);
    if (this.state.disposing) return next();

    const key = this.bot.sessionKey(binding.scope, binding.peerId);
    // 若入站 getOrCreate 正在打开同一 peer 会话，先等它落地，避免两路同时对同一 sessionId 调 agents.resume
    await this.state.transitions.opening.get(key)?.catch(() => undefined);
    if (this.state.disposing) return next();

    // 等待期间若已发生 /new 或人设切换导致该 sessionId 不再是当前活跃会话，放行而不劫持
    if (this.bot.sessionIdFor(binding.scope, binding.peerId) !== sessionId) return next();

    const existing = this.state.sessions.get(key);
    if (existing !== undefined) {
      if (existing.sessionId === sessionId) {
        existing.lastActivity = Date.now();
        return existing.agent;
      }
      return next();
    }

    const inflight = this.state.transitions.waking;
    const running = inflight.get(key);
    if (running !== undefined) {
      const agent = await running;
      if (agent.session.id === sessionId) return agent;
      return next();
    }

    const work = this.resumePeerForSchedule(binding.scope, binding.peerId, sessionId);
    return track(inflight, key, work);
  }

  /** 为宿主定时唤醒恢复指定活跃 QQ 会话并注册到 `sessions`（不创建新 UUID，不覆盖并发已就绪的 replyTarget 或 /new 切走的会话） */
  private async resumePeerForSchedule(
    scope: ChatScope,
    peerId: string,
    expectedSessionId: string,
  ): Promise<DshAgent> {
    const key = this.bot.sessionKey(scope, peerId);
    await this.state.transitions.waitForRelease(key, this.state.logger);
    const existing = this.state.sessions.get(key);
    if (existing !== undefined && existing.sessionId === expectedSessionId) {
      existing.lastActivity = Date.now();
      return existing.agent;
    }

    const sessionId = SessionId(expectedSessionId);
    let agent: DshAgent;
    let handle: DshAgentHandle | undefined;
    let agentPreset: string | undefined;

    const live = this.state.agents.get(sessionId);
    if (live !== undefined) {
      agent = live;
      agentPreset = live.session?.header?.agentPreset;
      this.state.logger.info(`schedule/resolve-agent reusing live agent: key=${key} sessionId=${expectedSessionId}`);
    } else {
      const composed = await this.state.sessionPreset(key, sessionId);
      agentPreset = composed.agentPreset;
      const resumeRoute = this.state.modelResolver.getResumeRoute(key);
      const resumed = await this.state.resumeWithOwnershipRetry(sessionId, resumeRoute, composed.setup);
      agent = resumed.agent;
      handle = resumed;
      this.state.logger.info(`schedule/resolve-agent resumed QQ session: key=${key} sessionId=${expectedSessionId} preset=${agentPreset ?? 'none'}`);
    }

    // await 期间若已发生 /new / 人设切换（currentSessionId 漂移）、disposing，或已有会话写入 this.sessions：
    // 绝不把过期会话写进 this.sessions，避免悄悄回滚 /new 或覆盖入站记录导致 agent 泄漏。
    const raced = this.state.sessions.get(key);
    if (raced !== undefined) {
      if (raced.sessionId === expectedSessionId) {
        raced.lastActivity = Date.now();
        if (handle !== undefined && handle.agent !== raced.agent) {
          await this.state.transitions.release(key, handle);
        }
        return raced.agent;
      }
      this.state.logger.warn(`schedule/resolve-agent skipped registering stale session (raced with ${raced.sessionId}): key=${key} expected=${expectedSessionId}`);
      return agent;
    }
    if (this.state.disposing || this.state.currentSessionId(key) !== expectedSessionId) {
      this.state.logger.warn(`schedule/resolve-agent skipped registering stale session (active now ${this.state.currentSessionId(key)}): key=${key} expected=${expectedSessionId}`);
      return agent;
    }

    const record = this.state.attachSession({
      sessionKey: key, scope, peerId, senderId: '', replyTarget: { scope, targetId: peerId },
      agent, agentPreset, handle,
    }, 'schedule');
    await this.state.applyPersonaHandoff(record);
    return record.agent;
  }
}
