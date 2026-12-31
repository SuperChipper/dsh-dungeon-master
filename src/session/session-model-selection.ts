import type { Context } from '@deepseek-ai/cordis';
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import {
  installLegacyModelSelection, readAgentModelService, readLegacyWebModelSelection, readSessionEvents,
  type LegacyModelSelectionRef as ModelSelectionRef,
} from '../host-adapter/index.ts';
import { normalizeModelRoute, type ModelRoute } from '../model/types.ts';
import type { DshAgent, DshAgentRegistry } from './types.ts';

export function normalizeOptionalEffort(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function sameModelRoute(left: ModelRoute | undefined, right: ModelRoute | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.provider === right.provider
    && left.model === right.model
    && normalizeOptionalEffort(left.reasoningEffort) === normalizeOptionalEffort(right.reasoningEffort);
}

interface LegacyModelSelectionEntry {
  readonly selection: ModelSelectionRef;
  readonly dispose: () => void;
}

// 同一宿主内热重载后，存活 agent 仍持有旧插件安装的监听和上次同步的事件序号。
function sharedAgentMap<T>(name: string): WeakMap<object, T> {
  const globals = globalThis as Record<symbol, WeakMap<object, T>>;
  return globals[Symbol.for(name)] ??= new WeakMap<object, T>();
}

const legacy = sharedAgentMap<LegacyModelSelectionEntry>('dsh-qqbot.legacy-model-selections');
// 旧实例的水位是数字；切入已驻留人设时附带一次性的首挂标记，热重载仍能辨认。
const watermarks = sharedAgentMap<number | { beforeMount: number }>('dsh-qqbot.live-selection-watermarks');
// 切入或修改偏好时，冷会话还没有可标记的 agent。Web 浏览历史可能先于 QQ 恢复它。
export const coldPersonaSessions = (globalThis as Record<symbol, Set<string>>)[Symbol.for('dsh-qqbot.cold-persona-sessions')] ??= new Set<string>();

export function markPersonaMount(agents: DshAgentRegistry, sessionId: string): void {
  const agent = agents.get(SessionId(sessionId));
  if (agent) markLiveSelectionWatermark(agent, true);
  else coldPersonaSessions.add(sessionId);
}

export function markLiveSelectionWatermark(agent: DshAgent | undefined, beforeMount = false): void {
  if (!agent) return;
  if (!beforeMount) coldPersonaSessions.delete(agent.session.id);
  const events = readSessionEvents(agent.session);
  let seq = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const n = events[i]?.seq;
    if (typeof n === 'number' && Number.isFinite(n)) {
      seq = n;
      break;
    }
  }
  watermarks.set(agent, beforeMount ? { beforeMount: seq } : seq);
}

export function needsPersonaSync(agent: DshAgent): boolean {
  return coldPersonaSessions.has(agent.session.id) || typeof watermarks.get(agent) === 'object';
}

/** 只对账插件离线期间、严格晚于上次 QQ 决策的选择，避免复活历史 /model reset。 */
export function newerHostSelection(agent: DshAgent): ModelRoute | undefined {
  const mark = watermarks.get(agent);
  if (mark === undefined) return;
  const seen = typeof mark === 'number' ? mark : mark.beforeMount;
  const events = readSessionEvents(agent.session);
  for (let i = events.length - 1; i >= 0; i--) {
    const { type, seq, data } = events[i]!;
    if (type !== 'model/selection') continue;
    if (typeof seq !== 'number' || !Number.isFinite(seq) || seq <= seen) return;
    const route = data as ModelRoute | undefined;
    if (route?.provider && route.model) return normalizeModelRoute(route);
  }
}

/** 管理单个插件实例拥有的监听，以及同步的 model/selection 回调重入。 */
export class SessionModelSelection {
  private readonly entries = new Map<DshAgent, LegacyModelSelectionEntry>();
  private readonly depth = new Map<string, number>();

  trackedAgents() {
    return this.entries.keys();
  }

  isApplying(sessionId: string): boolean {
    return this.depth.has(sessionId);
  }

  read(ctx: Context, agent: DshAgent): ModelRoute | undefined {
    const native = readAgentModelService(agent)?.current();
    if (native?.provider && native.model) return normalizeModelRoute(native);
    const selected = readLegacyWebModelSelection(ctx, agent)?.current
      ?? this.entries.get(agent)?.selection.current
      ?? legacy.get(agent)?.selection.current;
    if (selected?.provider && selected.model) return normalizeModelRoute(selected);

    const events = readSessionEvents(agent.session);
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!;
      if (event.type === 'request/header') break;
      if (event.type !== 'model/selection') continue;
      const route = event.data as ModelRoute | undefined;
      if (route?.provider && route.model) return normalizeModelRoute(route);
    }
    const header = agent.session.requestHeader?.()?.config;
    if (header?.provider && header.model) {
      return normalizeModelRoute({ provider: header.provider, model: header.model, reasoningEffort: header.reasoningEffort });
    }
  }

  private install(agent: DshAgent, initial?: ModelSelectionRef): ModelSelectionRef {
    const stale = legacy.get(agent);
    if (stale) {
      legacy.delete(agent);
      try { stale.dispose(); } catch { /* 旧上下文可能已销毁 */ }
    }
    const selection: ModelSelectionRef = { current: initial?.current, assembled: initial?.assembled };
    const unsubscribe = installLegacyModelSelection(agent.ctx, selection);
    const entry = {
      selection,
      dispose() {
        if (legacy.get(agent) === entry) legacy.delete(agent);
        if (typeof unsubscribe === 'function') unsubscribe();
      },
    };
    this.entries.set(agent, entry);
    legacy.set(agent, entry);
    return selection;
  }

  adopt(ctx: Context, agent: DshAgent): void {
    const inherited = legacy.get(agent);
    if (!inherited || this.entries.has(agent)) return;
    if (readAgentModelService(agent) || readLegacyWebModelSelection(ctx, agent)) return;
    this.install(agent, inherited.selection);
  }

  /** 宿主仍持有此 agent 时，让新插件实例接管监听。 */
  release(agent: DshAgent, agents?: DshAgentRegistry): void {
    const entry = this.entries.get(agent);
    if (!entry) return;
    this.entries.delete(agent);
    try {
      if (agents?.get(SessionId(agent.session.id)) === agent) return;
    } catch { /* 宿主已卸载 */ }
    try { entry.dispose(); } catch { /* 监听已注销 */ }
  }

  apply(ctx: Context, agent: DshAgent, route: ModelRoute | undefined): void {
    const normalized = route && normalizeModelRoute(route);
    const payload = normalized?.reasoningEffort
      ? { ...normalized, reasoningEffort: ReasoningEffortId(normalized.reasoningEffort) }
      : normalized && { provider: normalized.provider, model: normalized.model };
    const sid = agent.session.id;
    const depth = this.depth.get(sid) ?? 0;
    this.depth.set(sid, depth + 1);
    try {
      const native = readAgentModelService(agent);
      if (native) {
        if (payload) native.select(payload);
        return;
      }
      // 旧宿主优先复用 Web 共享选择器，缺失时才在 agent 上安装监听。
      const selection = (readLegacyWebModelSelection(ctx, agent) as ModelSelectionRef | undefined)
        ?? this.entries.get(agent)?.selection ?? this.install(agent);
      selection.current = payload;
      if (payload) agent.session.append?.('model/selection', { ...payload });
    } finally {
      markLiveSelectionWatermark(agent);
      if (depth) this.depth.set(sid, depth);
      else this.depth.delete(sid);
    }
  }
}
