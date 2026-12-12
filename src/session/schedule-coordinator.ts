import type { Logger } from '../types.ts';
import {
  formatScheduleMigrationHint, listScheduleMigrations, loadPendingScheduleMigrations,
  readScheduleMigrations, retargetMigratedSchedules, savePendingScheduleMigrations, scheduleStorageHome,
  type PendingScheduleMigrationBatch, type ScheduleMigrationTask, type ScheduleServiceLike,
} from './schedule-migration.ts';

/** /new 和人设切换共用队列。已落盘的目标立即改绑，其余在首次入站时消费。 */
export class ScheduleCoordinator {
  private readonly pending: Map<string, PendingScheduleMigrationBatch[]>;
  private readonly locks = new Map<string, Promise<void>>();

  constructor(private readonly logger: Logger, private readonly file?: string) {
    this.pending = file ? loadPendingScheduleMigrations(file) : new Map();
  }

  private save(key: string, batches: PendingScheduleMigrationBatch[]): void {
    if (batches.length) this.pending.set(key, batches);
    else this.pending.delete(key);
    if (!this.file) return;
    try {
      savePendingScheduleMigrations(this.file, this.pending);
    } catch (err) {
      this.logger.warn(`persist pending schedule migrations failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 调用方收到原始异常，后续同 key 的迁移仍可执行。
  private serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const result = (this.locks.get(key) ?? Promise.resolve()).then(work);
    const unlock = () => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    };
    const tail = result.then(unlock, unlock);
    this.locks.set(key, tail);
    return result;
  }

  capture(key: string, oldSessionId: string, preloaded?: ScheduleMigrationTask[]): void {
    try {
      const tasks = preloaded ?? readScheduleMigrations(scheduleStorageHome(), oldSessionId);
      // 连续切换保留其他来源，同一来源覆盖旧快照，避免复活已删除任务。
      const batches = this.excluding(key, oldSessionId);
      if (tasks.length) batches.push({ oldSessionId, tasks });
      this.save(key, batches);
    } catch {
      // 磁盘调度记录不可读时仍允许切换会话。
    }
  }

  private excluding(key: string, sessionId: string): PendingScheduleMigrationBatch[] {
    return (this.pending.get(key) ?? []).filter(batch => batch.oldSessionId !== sessionId);
  }

  excludeTarget(key: string, sessionId: string): void {
    if (this.pending.has(key)) this.save(key, this.excluding(key, sessionId));
  }

  private async retarget(key: string, schedule: ScheduleServiceLike, tasks: ScheduleMigrationTask[], target: string) {
    const { retargeted, remaining, failures } = await retargetMigratedSchedules(schedule, tasks, target);
    if (retargeted) this.logger.info(`retargeted ${retargeted} schedule task(s) to ${target}: key=${key}`);
    if (failures.length) {
      const detail = failures.map(f => `${f.taskId ?? '(no-id)'}[${f.title}]: ${f.reason}`).join('; ');
      this.logger.warn(`schedule retarget failures: key=${key} target=${target} detail=${detail}`);
    }
    return remaining;
  }

  immediate(key: string, source: string, target: string, deps: {
    service(): ScheduleServiceLike | undefined;
    currentId(): string;
    healthy(): Promise<boolean>;
  }): Promise<void> {
    return this.serialize(key, async () => {
      if (deps.currentId() !== target) return;
      const schedule = deps.service();
      if (!schedule) return;
      if (typeof schedule.catalog === 'function') {
        const tasks = await listScheduleMigrations(schedule, scheduleStorageHome(), source);
        if (deps.currentId() !== target) return;
        this.capture(key, source, tasks);
      }
      if (!this.pending.has(key) || !await deps.healthy() || deps.currentId() !== target) return;
      const batches = this.pending.get(key);
      if (!batches) return;
      const tasks = batches.flatMap(batch => batch.tasks);
      const remaining = await this.retarget(key, schedule, tasks, target);
      // capture 可能已替换同一来源的快照。只按原会话和任务 ID 清理，保留同名任务及后续 /new 的批次。
      const retry = new Set(remaining.map(task => task.sourceId));
      const done = new Map(batches.map(batch => [
        batch.oldSessionId, new Set(batch.tasks.map(task => task.sourceId).filter(id => id && !retry.has(id))),
      ]));
      const kept = (this.pending.get(key) ?? [])
        .map(batch => ({ ...batch, tasks: batch.tasks.filter(task => !done.get(batch.oldSessionId)?.has(task.sourceId)) }))
        .filter(batch => batch.tasks.length);
      this.save(key, kept);
    });
  }

  /** 新会话首条消息只消费一次，改绑失败的任务才交给模型重建。 */
  take(key: string, service: () => ScheduleServiceLike | undefined, currentId: () => string): Promise<string | undefined> {
    return this.serialize(key, async () => {
      const batches = this.pending.get(key);
      if (!batches) return;
      this.save(key, []);
      const tasks = batches.flatMap(batch => batch.tasks);
      const schedule = service();
      const target = currentId();
      const remaining = schedule && target ? await this.retarget(key, schedule, tasks, target) : tasks;
      if (!remaining.length) return;
      this.logger.warn(`${remaining.length} schedule task(s) need rebuild: key=${key} target=${target}`);
      return formatScheduleMigrationHint(remaining);
    });
  }
}
