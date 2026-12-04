/**
 * 纯规则定时任务健康审计与安全改绑（供 /bot-doctor 与 /bot-doctor fix-schedules 共用）。
 *
 * 不直接解析 storages/schedule.json 或耦合宿主服务，所有输入均通过纯数据与回调传入：
 * - 分类：mounted / stale_persona / orphan_unbound / corrupt_session / duplicate / non_session
 * - 安全修复：仅自动改绑明确归属的 stale_persona 任务，绝不盲目删除孤儿、损坏或重复任务
 */
import type { ChatScope } from '../types.ts';
import type {
  NormalizedScheduleTask,
  PeerScheduleBinding,
} from '../session/schedule-migration.ts';

/** 与 src/session/schedule-migration.ts 的 NormalizedScheduleTask 对齐 */
export type AuditScheduleTask = NormalizedScheduleTask;

/** 与 SessionManager.listPeerScheduleBindings() 返回项对齐 */
export type AuditPeerScheduleBinding = PeerScheduleBinding;

export type ScheduleSessionHealth = 'ok' | 'missing' | 'corrupt';

export type ScheduleSessionHealthProbe = (sessionId: string) => Promise<ScheduleSessionHealth>;

export type ScheduleAuditCategory =
  | 'mounted'
  | 'stale_persona'
  | 'orphan_unbound'
  | 'corrupt_session'
  | 'duplicate'
  | 'non_session';

export interface AuditedScheduleItem {
  task: AuditScheduleTask;
  category: ScheduleAuditCategory;
  binding?: AuditPeerScheduleBinding;
  /** 仅 stale_persona：任务当前滞留的旧人设 ID */
  sourcePersonaId?: string;
  /** 仅 stale_persona：可安全改绑的目标活跃 sessionId */
  targetSessionId?: string;
  /** 仅 corrupt_session：目标会话健康探测结果 */
  sessionHealth?: Exclude<ScheduleSessionHealth, 'ok'>;
  /** 仅 duplicate：与之重复的在先任务 ID */
  duplicateOf?: string;
  /** 仅 stale_persona：目标活跃会话已存在同规则（title/timingKind/rule）任务 ID，疑似新旧双跑 */
  conflictingTargetTaskId?: string;
}

export interface ScheduleAuditCounts {
  mounted: number;
  stale_persona: number;
  orphan_unbound: number;
  corrupt_session: number;
  duplicate: number;
  non_session: number;
}

export interface ScheduleAuditReport {
  total: number;
  counts: ScheduleAuditCounts;
  items: AuditedScheduleItem[];
  byCategory: {
    mounted: AuditedScheduleItem[];
    stale_persona: AuditedScheduleItem[];
    orphan_unbound: AuditedScheduleItem[];
    corrupt_session: AuditedScheduleItem[];
    duplicate: AuditedScheduleItem[];
    non_session: AuditedScheduleItem[];
  };
}

export interface RetargetOutcome {
  taskId: string;
  title: string;
  scope: ChatScope;
  peerId: string;
  fromSessionId: string;
  toSessionId: string;
  sourcePersonaId?: string;
  targetPersonaId: string;
}

export interface RetargetSkipOrFail extends RetargetOutcome {
  reason: string;
}

export interface FixSchedulesReport {
  dryRun: boolean;
  audit: ScheduleAuditReport;
  retargeted: RetargetOutcome[];
  wouldRetarget: RetargetOutcome[];
  skipped: RetargetSkipOrFail[];
  failed: RetargetSkipOrFail[];
}

export type ScheduleRetargetExecutor = (
  taskId: string,
  targetSessionId: string,
) => Promise<{ ok: true } | { ok: false; reason: string }>;

function ruleSignatureOf(task: AuditScheduleTask): string {
  const rule = (task.rrule ?? task.legacyRule ?? '').trim();
  return `${task.title.trim()}\0${task.timingKind}\0${rule}`;
}

function duplicateKeyOf(task: AuditScheduleTask): string {
  return `${task.sessionId ?? ''}\0${ruleSignatureOf(task)}`;
}

function createMemoizedHealthProbe(
  probeSessionHealth?: ScheduleSessionHealthProbe,
): (sessionId: string) => Promise<ScheduleSessionHealth> {
  const cache = new Map<string, Promise<ScheduleSessionHealth>>();
  return (sessionId: string): Promise<ScheduleSessionHealth> => {
    if (probeSessionHealth === undefined) return Promise.resolve('ok');
    const cached = cache.get(sessionId);
    if (cached !== undefined) return cached;
    const pending = probeSessionHealth(sessionId).catch(() => 'corrupt' as const);
    cache.set(sessionId, pending);
    return pending;
  };
}

function buildBindingIndex(bindings: readonly AuditPeerScheduleBinding[]): {
  activeBySessionId: Map<string, AuditPeerScheduleBinding>;
  staleBySessionId: Map<string, { binding: AuditPeerScheduleBinding; personaId: string }>;
} {
  const activeBySessionId = new Map<string, AuditPeerScheduleBinding>();
  const staleBySessionId = new Map<string, { binding: AuditPeerScheduleBinding; personaId: string }>();

  for (const binding of bindings) {
    const activeId = binding.activeSessionId.trim();
    if (activeId !== '') {
      activeBySessionId.set(activeId, binding);
    }
  }

  for (const binding of bindings) {
    for (const other of binding.otherPersonaSessions) {
      const oldId = other.sessionId.trim();
      if (oldId === '' || activeBySessionId.has(oldId) || staleBySessionId.has(oldId)) continue;
      staleBySessionId.set(oldId, { binding, personaId: other.personaId });
    }
  }

  return { activeBySessionId, staleBySessionId };
}

/**
 * 审计全量活跃定时任务，归类为六类状态。
 */
export async function auditSchedules(params: {
  tasks: readonly AuditScheduleTask[];
  bindings: readonly AuditPeerScheduleBinding[];
  probeSessionHealth?: ScheduleSessionHealthProbe;
}): Promise<ScheduleAuditReport> {
  const { tasks, bindings, probeSessionHealth } = params;
  const { activeBySessionId, staleBySessionId } = buildBindingIndex(bindings);
  const getHealth = createMemoizedHealthProbe(probeSessionHealth);

  const byCategory: ScheduleAuditReport['byCategory'] = {
    mounted: [],
    stale_persona: [],
    orphan_unbound: [],
    corrupt_session: [],
    duplicate: [],
    non_session: [],
  };
  const items: AuditedScheduleItem[] = [];
  const seenDuplicates = new Map<string, string>();
  const existingRuleBySession = new Map<string, string>();

  for (const task of tasks) {
    if (task.status !== 'active' || task.targetKind !== 'session') continue;
    const sessionId = (task.sessionId ?? '').trim();
    if (sessionId === '') continue;
    const sigKey = `${sessionId}\0${ruleSignatureOf(task)}`;
    if (!existingRuleBySession.has(sigKey)) {
      existingRuleBySession.set(sigKey, task.id);
    }
  }

  const pushItem = (item: AuditedScheduleItem): void => {
    items.push(item);
    byCategory[item.category].push(item);
  };

  for (const task of tasks) {
    if (task.status !== 'active') continue;

    if (task.targetKind !== 'session') {
      pushItem({ task, category: 'non_session' });
      continue;
    }

    const sessionId = (task.sessionId ?? '').trim();
    if (sessionId === '') {
      pushItem({ task, category: 'orphan_unbound' });
      continue;
    }

    const activeMatch = activeBySessionId.get(sessionId);
    const staleMatch = staleBySessionId.get(sessionId);
    const matchedBinding = activeMatch ?? staleMatch?.binding;

    const health = await getHealth(sessionId);
    if (health === 'missing' || health === 'corrupt') {
      pushItem({
        task,
        category: 'corrupt_session',
        ...(matchedBinding !== undefined ? { binding: matchedBinding } : {}),
        sessionHealth: health,
      });
      continue;
    }

    const dupKey = duplicateKeyOf(task);
    const firstId = seenDuplicates.get(dupKey);
    if (firstId !== undefined) {
      pushItem({
        task,
        category: 'duplicate',
        ...(matchedBinding !== undefined ? { binding: matchedBinding } : {}),
        duplicateOf: firstId,
      });
      continue;
    }
    seenDuplicates.set(dupKey, task.id);

    if (activeMatch !== undefined) {
      pushItem({
        task,
        category: 'mounted',
        binding: activeMatch,
      });
      continue;
    }

    if (staleMatch !== undefined) {
      const targetSessionId = staleMatch.binding.activeSessionId;
      const conflictingTargetTaskId = targetSessionId.trim() !== ''
        ? existingRuleBySession.get(`${targetSessionId.trim()}\0${ruleSignatureOf(task)}`)
        : undefined;
      pushItem({
        task,
        category: 'stale_persona',
        binding: staleMatch.binding,
        sourcePersonaId: staleMatch.personaId,
        targetSessionId,
        ...(conflictingTargetTaskId !== undefined ? { conflictingTargetTaskId } : {}),
      });
      continue;
    }

    pushItem({ task, category: 'orphan_unbound' });
  }

  return {
    total: items.length,
    counts: {
      mounted: byCategory.mounted.length,
      stale_persona: byCategory.stale_persona.length,
      orphan_unbound: byCategory.orphan_unbound.length,
      corrupt_session: byCategory.corrupt_session.length,
      duplicate: byCategory.duplicate.length,
      non_session: byCategory.non_session.length,
    },
    items,
    byCategory,
  };
}

/**
 * 安全修复可明确归属的 stale_persona 定时任务：
 * - 若目标活跃会话尚未在宿主落盘（missing）或损坏（corrupt），安全跳过并说明原因
 * - dryRun=true 时只演练计划，不调用改绑回调
 * - 对 orphan_unbound / corrupt_session / duplicate / non_session 绝不自动删除
 */
export async function fixSchedules(params: {
  tasks: readonly AuditScheduleTask[];
  bindings: readonly AuditPeerScheduleBinding[];
  probeSessionHealth?: ScheduleSessionHealthProbe;
  retargetTask?: ScheduleRetargetExecutor;
  dryRun?: boolean;
}): Promise<FixSchedulesReport> {
  const dryRun = params.dryRun === true;
  const getHealth = createMemoizedHealthProbe(params.probeSessionHealth);
  const audit = await auditSchedules({
    tasks: params.tasks,
    bindings: params.bindings,
    probeSessionHealth: params.probeSessionHealth !== undefined ? getHealth : undefined,
  });

  const retargeted: RetargetOutcome[] = [];
  const wouldRetarget: RetargetOutcome[] = [];
  const skipped: RetargetSkipOrFail[] = [];
  const failed: RetargetSkipOrFail[] = [];
  const targetSessionRules = new Map<string, string>();

  for (const task of params.tasks) {
    if (task.status !== 'active' || task.targetKind !== 'session') continue;
    const sid = (task.sessionId ?? '').trim();
    if (sid === '') continue;
    const key = `${sid}\0${ruleSignatureOf(task)}`;
    if (!targetSessionRules.has(key)) {
      targetSessionRules.set(key, task.id);
    }
  }

  for (const item of audit.byCategory.stale_persona) {
    const binding = item.binding;
    const fromSessionId = (item.task.sessionId ?? '').trim();
    const toSessionId = (item.targetSessionId ?? '').trim();
    if (binding === undefined || toSessionId === '') {
      failed.push({
        taskId: item.task.id,
        title: item.task.title,
        scope: binding?.scope ?? 'group',
        peerId: binding?.peerId ?? '',
        fromSessionId,
        toSessionId,
        ...(item.sourcePersonaId !== undefined ? { sourcePersonaId: item.sourcePersonaId } : {}),
        targetPersonaId: binding?.activePersonaId ?? '',
        reason: '缺少明确的目标活跃会话',
      });
      continue;
    }

    const baseOutcome: RetargetOutcome = {
      taskId: item.task.id,
      title: item.task.title,
      scope: binding.scope,
      peerId: binding.peerId,
      fromSessionId,
      toSessionId,
      ...(item.sourcePersonaId !== undefined ? { sourcePersonaId: item.sourcePersonaId } : {}),
      targetPersonaId: binding.activePersonaId,
    };

    const targetHealth = await getHealth(toSessionId);
    if (targetHealth === 'missing') {
      skipped.push({
        ...baseOutcome,
        reason: '目标活跃会话尚未在宿主落盘，请先在该会话发送一条消息后再重试',
      });
      continue;
    }
    if (targetHealth === 'corrupt') {
      skipped.push({
        ...baseOutcome,
        reason: '目标活跃会话文件损坏，已安全跳过改绑',
      });
      continue;
    }

    const targetRuleKey = `${toSessionId}\0${ruleSignatureOf(item.task)}`;
    const existingTargetTaskId = item.conflictingTargetTaskId ?? targetSessionRules.get(targetRuleKey);
    if (existingTargetTaskId !== undefined) {
      skipped.push({
        ...baseOutcome,
        reason: `目标会话已存在同规则任务，疑似新旧双跑，请手动删除旧任务 taskId=${item.task.id}（目标任务=${existingTargetTaskId}）`,
      });
      continue;
    }

    if (dryRun) {
      targetSessionRules.set(targetRuleKey, item.task.id);
      wouldRetarget.push(baseOutcome);
      continue;
    }

    if (params.retargetTask === undefined) {
      failed.push({
        ...baseOutcome,
        reason: '宿主 schedule 服务不可用',
      });
      continue;
    }

    try {
      const result = await params.retargetTask(item.task.id, toSessionId);
      if (result.ok) {
        targetSessionRules.set(targetRuleKey, item.task.id);
        retargeted.push(baseOutcome);
      } else {
        failed.push({
          ...baseOutcome,
          reason: result.reason,
        });
      }
    } catch (err) {
      failed.push({
        ...baseOutcome,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    dryRun,
    audit,
    retargeted,
    wouldRetarget,
    skipped,
    failed,
  };
}

/** 生成 /bot-doctor 全局定时任务自检摘要与告警文本 */
export function collectScheduleAuditWarnings(audit: ScheduleAuditReport): string[] {
  const warnings: string[] = [];
  const { counts, byCategory } = audit;

  if (counts.stale_persona > 0) {
    const sample = byCategory.stale_persona.slice(0, 3).map((i) => i.task.id).join(', ');
    warnings.push(
      `发现 ${counts.stale_persona} 条滞留旧人设的定时任务（${sample}），可运行 /bot-doctor fix-schedules 安全改绑`,
    );
  }
  if (counts.orphan_unbound > 0) {
    const sample = byCategory.orphan_unbound.slice(0, 3).map((i) => i.task.id).join(', ');
    warnings.push(
      `发现 ${counts.orphan_unbound} 条未绑定 QQ 会话的孤儿定时任务（${sample}），运行 /bot-doctor fix-schedules 可查看精确 ID 与手动处理指引`,
    );
  }
  if (counts.corrupt_session > 0) {
    const sample = byCategory.corrupt_session.slice(0, 3).map((i) => i.task.id).join(', ');
    warnings.push(
      `发现 ${counts.corrupt_session} 条目标会话缺失或损坏的定时任务（${sample}），运行 /bot-doctor fix-schedules 可查看精确 ID 与清理指引`,
    );
  }
  if (counts.duplicate > 0) {
    const sample = byCategory.duplicate.slice(0, 3).map((i) => i.task.id).join(', ');
    warnings.push(
      `发现 ${counts.duplicate} 条重复定时任务（${sample}），请核对并手动删除多余项`,
    );
  }
  if (counts.non_session > 0) {
    warnings.push(
      `存在 ${counts.non_session} 条独立会话定时任务（new / new_once），在 QQ 中不会自动回发当前群/私聊`,
    );
  }

  return warnings;
}

/** 渲染 /bot-doctor 中的单行定时任务全局摘要 */
export function formatScheduleAuditSummaryLine(audit: ScheduleAuditReport): string {
  const { counts } = audit;
  const parts = [
    `全局活跃=${audit.total}`,
    `正常挂载=${counts.mounted}`,
  ];
  if (counts.stale_persona > 0) parts.push(`旧人设待改绑=${counts.stale_persona}`);
  if (counts.orphan_unbound > 0) parts.push(`孤儿未绑定=${counts.orphan_unbound}`);
  if (counts.corrupt_session > 0) parts.push(`损坏/缺失=${counts.corrupt_session}`);
  if (counts.duplicate > 0) parts.push(`重复=${counts.duplicate}`);
  if (counts.non_session > 0) parts.push(`独立会话=${counts.non_session}`);
  return `定时自检: ${parts.join(' · ')}`;
}

/** 渲染 /bot-doctor fix-schedules 完整输出文本 */
export function renderFixSchedulesReport(report: FixSchedulesReport): string {
  const lines: string[] = [
    report.dryRun
      ? '🔧 定时任务修复试跑 (/bot-doctor fix-schedules dry)'
      : '🔧 定时任务安全修复 (/bot-doctor fix-schedules)',
    formatScheduleAuditSummaryLine(report.audit),
  ];

  if (report.retargeted.length > 0) {
    lines.push(`✅ 已安全改绑 ${report.retargeted.length} 条旧人设任务：`);
    for (const r of report.retargeted) {
      lines.push(`- taskId=${r.taskId} | title=${r.title} | ${r.scope}:${r.peerId} (${r.fromSessionId} → ${r.toSessionId})`);
    }
  }

  if (report.dryRun && report.wouldRetarget.length > 0) {
    lines.push(`📝 试跑预计改绑 ${report.wouldRetarget.length} 条旧人设任务（未实际修改）：`);
    for (const r of report.wouldRetarget) {
      lines.push(`- taskId=${r.taskId} | title=${r.title} | ${r.scope}:${r.peerId} (${r.fromSessionId} → ${r.toSessionId})`);
    }
  }

  if (report.skipped.length > 0) {
    lines.push(`⏭️ 安全跳过 ${report.skipped.length} 条待改绑任务：`);
    for (const s of report.skipped) {
      lines.push(`- taskId=${s.taskId} | title=${s.title} | targetSessionId=${s.toSessionId} | 原因=${s.reason}`);
    }
  }

  if (report.failed.length > 0) {
    lines.push(`❌ 改绑失败 ${report.failed.length} 条：`);
    for (const f of report.failed) {
      lines.push(`- taskId=${f.taskId} | title=${f.title} | 原因=${f.reason}`);
    }
  }

  const { byCategory } = report.audit;

  if (byCategory.orphan_unbound.length > 0) {
    lines.push(`⚠️ 未绑定孤儿任务 ${byCategory.orphan_unbound.length} 条（未自动删除；若确认为废弃任务请手动删除）：`);
    for (const item of byCategory.orphan_unbound) {
      lines.push(`- taskId=${item.task.id} | title=${item.task.title} | sessionId=${item.task.sessionId ?? '(空)'}`);
    }
    lines.push('  指引：可在 DSH 面板或对应会话用 schedule_edit(action="delete") 按 taskId 手动清理，或用 schedule_edit 改绑到目标会话。');
  }

  if (byCategory.corrupt_session.length > 0) {
    lines.push(`⚠️ 目标会话缺失/损坏任务 ${byCategory.corrupt_session.length} 条（未自动删除；请先核对后手动处理）：`);
    for (const item of byCategory.corrupt_session) {
      lines.push(
        `- taskId=${item.task.id} | title=${item.task.title} | sessionId=${item.task.sessionId ?? '(空)'} | 状态=${item.sessionHealth ?? 'corrupt'}`,
      );
    }
    lines.push('  指引：建议先备份 ~/.dsh/storages/schedule.json，再按 taskId 手动删除或改绑到有效会话。');
  }

  if (byCategory.duplicate.length > 0) {
    lines.push(`⚠️ 重复任务 ${byCategory.duplicate.length} 条（未自动删除；请核对后保留一条并手动清理多余项）：`);
    for (const item of byCategory.duplicate) {
      lines.push(
        `- taskId=${item.task.id} | title=${item.task.title} | sessionId=${item.task.sessionId ?? '(空)'} | duplicateOf=${item.duplicateOf ?? '未知'}`,
      );
    }
  }

  if (byCategory.non_session.length > 0) {
    lines.push(`ℹ️ 独立会话任务 ${byCategory.non_session.length} 条（new / new_once 不会自动回发当前 QQ 群/私聊）：`);
    for (const item of byCategory.non_session) {
      lines.push(`- taskId=${item.task.id} | title=${item.task.title} | target=${item.task.targetKind}`);
    }
  }

  const hasAnyIssue =
    report.audit.counts.stale_persona > 0
    || report.audit.counts.orphan_unbound > 0
    || report.audit.counts.corrupt_session > 0
    || report.audit.counts.duplicate > 0
    || report.audit.counts.non_session > 0;

  if (!hasAnyIssue) {
    lines.push('✅ 所有活跃定时任务均已正常挂载，无需修复。');
  }

  return lines.join('\n');
}
