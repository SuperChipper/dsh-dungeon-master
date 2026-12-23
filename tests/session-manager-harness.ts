import { ScheduleCoordinator } from '../src/session/schedule-coordinator.ts';
import type { Logger } from '../src/types.ts';
import { SessionModelSelection } from '../src/session/session-model-selection.ts';
import { ContextLockManager } from '../src/features/compact-policy.ts';
import { RestartQueue } from '../src/features/session-handoff.ts';
import { SessionManager } from '../src/session/session-manager.ts';

/** 保留真实原型和每个用例独立的运行状态，跳过注册宿主事件和定时器的构造函数。 */
export function createSessionManagerHarness(fields: Record<string, unknown>): SessionManager {
  return Object.assign(Object.create(SessionManager.prototype), {
    config: { appId: 'test' },
    sessions: new Map(),
    openingSessions: new Map(),
    releasingHandles: new Map(),
    failureNoticeAt: new Map(),
    agents: { get: () => undefined },
    scheduleResolving: new Map(),
    schedules: new ScheduleCoordinator((fields.logger as Logger | undefined) ?? console),
    retiredSessionIds: new Map(),
    personaTransitions: new Map(),
    personaRoutes: new Map(),
    dndTransitions: new Map(),
    dndEndPreparing: new Map(),
    recoveredDndKeys: new Set(),
    modelSelection: new SessionModelSelection(),
    contextLocks: new ContextLockManager(),
    activeCompactions: new Set(),
    restarts: new RestartQueue(),
    unsent: new Map(),
    skippedCalls: new Map(),
  }, fields);
}
