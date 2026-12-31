import type { SwitchPersonaOutcome } from '../features/persona-switch.ts';
import type { Logger } from '../types.ts';
import type { DndEndPreparingEntry } from './session-dnd.ts';
import type { DshAgent, DshAgentHandle, SessionRecord } from './types.ts';

/** 等待结束（含失败）返回 false，只有超时返回 true。 */
export async function timedOut(work: Promise<unknown>, ms: number, unref = false): Promise<boolean> {
  if (ms <= 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<true>(resolve => {
    timer = setTimeout(() => resolve(true), ms);
    if (unref) timer.unref?.();
  });
  try {
    return await Promise.race([work.then(() => false, () => false), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** 调用方先判断是否允许开始。只清理这一代的登记，不能误删同一 key 的后续任务。 */
export function track<T>(pending: Map<string, Promise<T>>, key: string, work: Promise<T>): Promise<T> {
  pending.set(key, work);
  const done = () => { if (pending.get(key) === work) pending.delete(key); };
  void work.then(done, done);
  return work;
}

/** 每个网关一份。群与私聊用完整的 sessionKey 隔离，互斥只覆盖相关操作。 */
export class SessionTransitions {
  readonly opening = new Map<string, Promise<SessionRecord>>();
  readonly waking = new Map<string, Promise<DshAgent>>();
  readonly personas = new Map<string, Promise<SwitchPersonaOutcome>>();
  readonly dnd = new Map<string, Promise<unknown>>();
  readonly preparing = new Map<string, DndEndPreparingEntry>();
  readonly compacting = new Set<string>();
  private readonly releasing = new Map<string, Promise<void>>();

  dndBusy(key: string): boolean {
    return this.dnd.has(key) || this.preparing.has(key);
  }

  changing(key: string): boolean {
    return this.personas.has(key) || this.dndBusy(key);
  }

  /** 只跟踪下次仍会恢复同一 ID 的释放。换新 ID 后不必等旧写句柄。 */
  release(key: string, handle: DshAgentHandle, onFinally?: () => void): Promise<void> {
    return track(this.releasing, key, handle.dispose().catch(() => {}).finally(onFinally));
  }

  async waitForRelease(key: string, logger: Logger): Promise<void> {
    const work = this.releasing.get(key);
    if (work && await timedOut(work, 5_000, true)) {
      logger.warn(`session release (key=${key}) still running after 5000ms, proceeding`);
    }
  }

  dispose(): void {
    for (const entry of this.preparing.values()) entry.resolveDone();
    this.preparing.clear();
    this.releasing.clear();
  }
}
