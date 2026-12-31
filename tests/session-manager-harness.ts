import { ScheduleCoordinator } from '../src/session/schedule-coordinator.ts';
import type { Logger } from '../src/types.ts';
import { SessionModelSelection } from '../src/session/session-model-selection.ts';
import { ContextLockManager } from '../src/features/compact-policy.ts';
import { RestartQueue } from '../src/features/session-handoff.ts';
import { SessionTransitions } from '../src/session/session-transitions.ts';
import { SessionManager } from '../src/session/session-manager.ts';

/** Node 20 也能运行的会话流程测试信号。 */
export function sessionSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

/** 保留真实原型和每个用例独立的运行状态，跳过注册宿主事件和定时器的构造函数。 */
export function createSessionManagerHarness(fields: Record<string, unknown>): SessionManager {
  const manager = Object.assign(Object.create(SessionManager.prototype), {
    config: { appId: 'test' },
    sessions: new Map(),
    transitions: new SessionTransitions(),
    failureNoticeAt: new Map(),
    agents: { get: () => undefined },
    schedules: new ScheduleCoordinator((fields.logger as Logger | undefined) ?? console),
    retiredSessionIds: new Map(),
    personaRoutes: new Map(),
    modelSelection: new SessionModelSelection(),
    contextLocks: new ContextLockManager(),
    restarts: new RestartQueue(),
    unsent: new Map(),
    skippedCalls: new Map(),
  }, fields);
  manager.services = manager.createServices();
  return manager;
}
