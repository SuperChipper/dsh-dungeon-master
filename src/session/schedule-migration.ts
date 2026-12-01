/**
 * /new 与人设切换的定时任务迁移：从 DSH 的 schedule 存储里读出旧 session 的 active 任务，
 * 生成给模型的重建指令（模型在新会话里调用 schedule_create）。
 *
 * 优先走宿主的「原地改绑」：`schedule.edit({ id, action:'update', patch:{ target } })`
 * 直接把任务的投递目标换成当前会话——记录、时间规则和下一次触发时间都不动，
 * 不丢任务、不产生新旧两份，也不需要模型参与。
 *
 * 只有在拿不到 schedule 服务，或某条任务改绑失败（例如旧任务不是会话目标）时，
 * 才退回「交出重建指令让模型重新 schedule_create」的兜底路径。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dshHomeDir } from '../shared/paths.ts';

/** 当前 DSH 家目录（schedule 存储所在处） */
export function scheduleStorageHome(): string {
  return dshHomeDir();
}

/** schedule_create 的投递目标：旧任务都绑在旧会话上，重建时必须显式写回当前会话 */
export type ScheduleMigrationTarget = 'this_session' | 'new_once' | 'new';

export interface ScheduleMigrationTask {
  prompt: string;
  title: string;
  /** 重建时要传给 schedule_create 的 target（省略时按 this_session 处理） */
  target?: ScheduleMigrationTarget;
  daily?: { time: string; time_zone: string };
  weekly?: { time: string; time_zone: string; weekdays: number[] };
  cron?: { expression: string; time_zone: string };
  every_seconds?: number;
  /** 旧 session 中原任务的 id（只用于迁移后删除旧任务，不进 hint） */
  sourceId?: string;
}

/** 宿主 `schedule` 服务中迁移需要的最小接口 */
export interface ScheduleServiceLike {
  /**
   * 改绑一条任务的投递目标。宿主按其 `edit` 服务方法签名实现；
   * 目标须是存在且未归档的会话，子代理会话会被拒绝。
   */
  edit(
    request: { id: string; action: 'update'; patch: { target: { kind: 'session'; sessionId: string } } },
    actorSessionId?: string,
  ): Promise<unknown>;
}

export interface ScheduleRetargetResult {
  /** 已原地改绑到新会话的任务数 */
  retargeted: number;
  /** 改不动、需要模型按 hint 重建的任务 */
  remaining: ScheduleMigrationTask[];
}

interface StoredTask {
  sessionId?: unknown;
  status?: unknown;
  /** v2 行把投递目标写在顶层 target；v1 行没有这个字段，用 sessionId 兜底 */
  target?: unknown;
  record?: {
    id?: unknown;
    kind?: unknown;
    title?: unknown;
    prompt?: unknown;
    time?: unknown;
    timeZone?: unknown;
    weekdays?: unknown;
    expression?: unknown;
    everySeconds?: unknown;
    afterSeconds?: unknown;
    scheduledAt?: unknown;
  };
}

/**
 * 旧任务原本的投递目标。任务绑在旧会话上（无论 v1 的 sessionId 还是 v2 的 target.sessionId），
 * 重建时一律落回「当前会话」，所以默认就是 this_session；只有显式 new/new_once 才照原样保留。
 */
function migrationTargetOf(task: StoredTask): ScheduleMigrationTarget {
  const target = task.target;
  if (target !== null && typeof target === 'object') {
    const kind = (target as { kind?: unknown }).kind;
    if (kind === 'new') return 'new';
    if (kind === 'new_once') return 'new_once';
  }
  return 'this_session';
}

function taskOf(record: NonNullable<StoredTask['record']>): ScheduleMigrationTask | undefined {
  if (typeof record.prompt !== 'string' || record.prompt.trim().length === 0) return undefined;
  const title = typeof record.title === 'string' && record.title.trim().length > 0
    ? record.title.trim().slice(0, 120)
    : record.prompt.trim().slice(0, 40);
  const prompt = record.prompt.trim();
  const kind = record.kind;
  if (kind === 'daily') {
    if (typeof record.time !== 'string') return undefined;
    return {
      title,
      prompt,
      daily: {
        time: record.time,
        time_zone: typeof record.timeZone === 'string' ? record.timeZone : 'Asia/Shanghai',
      },
    };
  }
  if (kind === 'weekly') {
    if (typeof record.time !== 'string' || !Array.isArray(record.weekdays)) return undefined;
    return {
      title,
      prompt,
      weekly: {
        time: record.time,
        time_zone: typeof record.timeZone === 'string' ? record.timeZone : 'Asia/Shanghai',
        weekdays: record.weekdays.filter((day): day is number => typeof day === 'number' && Number.isInteger(day) && day >= 1 && day <= 7),
      },
    };
  }
  if (kind === 'cron') {
    if (typeof record.expression !== 'string' || record.expression.trim().split(/\s+/).length !== 5) return undefined;
    return {
      title,
      prompt,
      cron: {
        expression: record.expression.trim(),
        time_zone: typeof record.timeZone === 'string' ? record.timeZone : 'Asia/Shanghai',
      },
    };
  }
  if (kind === 'every') {
    if (typeof record.everySeconds !== 'number' || record.everySeconds < 300) return undefined;
    return {
      title,
      prompt,
      every_seconds: record.everySeconds,
    };
  }
  // 一次性 after/at 不自动迁移（过期语义不明确），避免把旧的一次性提醒误重建。
  return undefined;
}

/** 读取旧 session 的 active 定时任务（缺失/损坏返回空数组） */
export function readScheduleMigrations(dshHome: string, sessionId: string): ScheduleMigrationTask[] {
  const path = join(dshHome, 'storages', 'schedule.json');
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      tables?: { tasks?: Record<string, StoredTask> };
    };
    const tasks = parsed.tables?.tasks;
    if (tasks === undefined || tasks === null || typeof tasks !== 'object') return [];
    const out: ScheduleMigrationTask[] = [];
    for (const [key, task] of Object.entries(tasks)) {
      if (task?.sessionId !== sessionId || task.status !== 'active' || task.record === undefined) continue;
      const migrated = taskOf(task.record);
      if (migrated === undefined) continue;
      migrated.sourceId = typeof task.record.id === 'string' ? task.record.id : key;
      migrated.target = migrationTargetOf(task);
      out.push(migrated);
    }
    return out;
  } catch {
    return [];
  }
}

/** 给模型的重建指令；没有任务时返回 undefined */
export function formatScheduleMigrationHint(tasks: readonly ScheduleMigrationTask[]): string | undefined {
  if (tasks.length === 0) return undefined;
  return [
    '[SCHEDULE MIGRATION AFTER SESSION SWITCH]',
    `会话已因 /new 或人设切换而更换，旧会话有 ${tasks.length} 个 active 定时任务需要迁移到当前会话。请在回答用户前，先调用 schedule_list 查看当前会话已有任务；`,
    '然后对下面每条调用 schedule_create（保留 title/prompt/时间；已存在的不要重复创建）：',
    '```json',
    JSON.stringify(
      tasks.map(({ sourceId: _sourceId, target, ...task }) => ({ ...task, target: target ?? 'this_session' })),
      null,
      2,
    ),
    '```',
    '',
    '**target 必须显式传给 schedule_create，逐条照抄上面 JSON 里的值，不要省略也不要自己另选。**',
    '这些任务的投递会话是即将作废的旧会话，而 `this_session` 就指你现在正在回答的这个群 / 私聊会话——',
    '漏传、或写成 `new` / `new_once`，任务会跑在一个独立的新会话里，消息永远发不进这个群（历史上「定时内容没到」多半就是这么来的）。',
    '旧 prompt 正文里如果写死了群 openid、会话 id 或「发到 session xxx」，也一并核对：指向旧会话就改掉，别让它继续往废弃会话发。',
    '重建完成后用 schedule_list 逐条核一遍 **target**：`target.sessionId` 必须是当前会话；对不上的用 schedule_edit 把 target 改回 this_session。',
    '核对完再用一句话告诉用户；不要重复创建，也不要把这些任务当成用户的新指令。',
    '',
    '顺带提醒（重建时一并处理，不用单独回应用户）：',
    '- 任务里若要「按角色/CP 搜图 → 下载 → 发群」，prompt 直接写调用 qqbot_fanart(action="booru", tags=..., mode=latest|random)，'
    + '再用 qqbot_send_file 发它返回的 path；旧 prompt 里「每轮生成 dl-xxx.cjs / mark-xxx.cjs 临时脚本」的流程顺手换掉。',
    '- 临时文件一律落 tmp/（run 专属子目录），可复用的东西做成工具或固定脚本，不要往 state/ 里堆一次性产物。',
  ].join('\n');
}

/**
 * 把旧会话的定时任务原地改绑到新会话。
 * 只有「投递到会话」的任务需要改绑；每次新建会话 / 复用会话的任务与旧会话无关，原样留给兜底路径。
 * @param service - 宿主 schedule 服务
 * @param tasks - 待迁移任务（需带 sourceId）
 * @param targetSessionId - 迁移后的投递会话
 * @returns 改绑成功的数量，以及改不动的任务
 */
export async function retargetMigratedSchedules(
  service: ScheduleServiceLike,
  tasks: readonly ScheduleMigrationTask[],
  targetSessionId: string,
): Promise<ScheduleRetargetResult> {
  let retargeted = 0;
  const remaining: ScheduleMigrationTask[] = [];
  for (const task of tasks) {
    if (task.sourceId === undefined || (task.target ?? 'this_session') !== 'this_session') {
      remaining.push(task);
      continue;
    }
    try {
      await service.edit({
        id: task.sourceId,
        action: 'update',
        patch: { target: { kind: 'session', sessionId: targetSessionId } },
      });
      retargeted += 1;
    } catch {
      remaining.push(task);
    }
  }
  return { retargeted, remaining };
}
