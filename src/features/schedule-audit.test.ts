import { describe, expect, it, vi } from 'vitest';
import {
  auditSchedules,
  collectScheduleAuditWarnings,
  fixSchedules,
  formatScheduleAuditSummaryLine,
  renderFixSchedulesReport,
  type AuditPeerScheduleBinding,
  type AuditScheduleTask,
} from './schedule-audit.ts';

function makeTask(overrides: Partial<AuditScheduleTask> = {}): AuditScheduleTask {
  return {
    id: 'task-1',
    title: '每日早报',
    prompt: '发送每日早报',
    status: 'active',
    targetKind: 'session',
    sessionId: 'sess-active-1',
    timingKind: 'rrule',
    rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=0',
    isLegacyV1: false,
    ...overrides,
  };
}

function makeBinding(overrides: Partial<AuditPeerScheduleBinding> = {}): AuditPeerScheduleBinding {
  return {
    scope: 'group',
    peerId: 'g-1',
    activeSessionId: 'sess-active-1',
    activePersonaId: 'default',
    otherPersonaSessions: [
      { personaId: 'dragon', sessionId: 'sess-old-dragon' },
    ],
    ...overrides,
  };
}

describe('schedule-audit', () => {
  it('准确归类 mounted / stale_persona / orphan_unbound / corrupt_session / duplicate / non_session 六类状态', async () => {
    const bindings: AuditPeerScheduleBinding[] = [
      makeBinding(),
      makeBinding({
        scope: 'c2c',
        peerId: 'u-1',
        activeSessionId: 'sess-c2c-active',
        activePersonaId: 'hakimi',
        otherPersonaSessions: [{ personaId: 'default', sessionId: 'sess-c2c-old' }],
      }),
    ];

    const tasks: AuditScheduleTask[] = [
      // 1. mounted
      makeTask({ id: 't-mounted', title: '早报', sessionId: 'sess-active-1' }),
      // 2. duplicate（同会话、同标题、同规则，紧跟 t-mounted 之后）
      makeTask({ id: 't-dup', title: '早报', sessionId: 'sess-active-1' }),
      // 3. stale_persona
      makeTask({ id: 't-stale', title: '龙妹打卡', sessionId: 'sess-old-dragon' }),
      // 4. orphan_unbound（未匹配任何 peer 绑定，但会话文件健康）
      makeTask({ id: 't-orphan', title: '孤儿任务', sessionId: 'sess-web-only' }),
      // 5. corrupt_session（目标会话损坏或缺失）
      makeTask({ id: 't-corrupt', title: '损坏视频学习', sessionId: 'sess-corrupt-1' }),
      makeTask({ id: 't-missing', title: '缺失会话任务', sessionId: 'sess-missing-1' }),
      // 6. non_session（new / new_once）
      makeTask({ id: 't-new', title: '独立一次性', targetKind: 'new_once', sessionId: undefined }),
      makeTask({ id: 't-new-loop', title: '独立循环', targetKind: 'new', sessionId: undefined }),
      // 非 active 任务应被忽略
      makeTask({ id: 't-paused', title: '已暂停', status: 'paused', sessionId: 'sess-web-only' }),
    ];

    const probe = vi.fn(async (sid: string) => {
      if (sid === 'sess-corrupt-1') return 'corrupt' as const;
      if (sid === 'sess-missing-1') return 'missing' as const;
      return 'ok' as const;
    });

    const report = await auditSchedules({ tasks, bindings, probeSessionHealth: probe });

    expect(report.total).toBe(8);
    expect(report.counts).toEqual({
      mounted: 1,
      stale_persona: 1,
      orphan_unbound: 1,
      corrupt_session: 2,
      duplicate: 1,
      non_session: 2,
    });
    expect(report.byCategory.mounted[0]?.task.id).toBe('t-mounted');
    expect(report.byCategory.stale_persona[0]).toMatchObject({
      task: { id: 't-stale' },
      sourcePersonaId: 'dragon',
      targetSessionId: 'sess-active-1',
    });
    expect(report.byCategory.orphan_unbound[0]?.task.id).toBe('t-orphan');
    expect(report.byCategory.corrupt_session.map((i) => [i.task.id, i.sessionHealth])).toEqual([
      ['t-corrupt', 'corrupt'],
      ['t-missing', 'missing'],
    ]);
    expect(report.byCategory.duplicate[0]).toMatchObject({
      task: { id: 't-dup' },
      duplicateOf: 't-mounted',
    });
    expect(report.byCategory.non_session.map((i) => i.task.id)).toEqual(['t-new', 't-new-loop']);

    const summaryLine = formatScheduleAuditSummaryLine(report);
    expect(summaryLine).toContain('全局活跃=8');
    expect(summaryLine).toContain('正常挂载=1');
    expect(summaryLine).toContain('旧人设待改绑=1');
    expect(summaryLine).toContain('孤儿未绑定=1');
    expect(summaryLine).toContain('损坏/缺失=2');
    expect(summaryLine).toContain('重复=1');
    expect(summaryLine).toContain('独立会话=2');

    const warnings = collectScheduleAuditWarnings(report);
    expect(warnings).toHaveLength(5);
    expect(warnings.join('\n')).toContain('/bot-doctor fix-schedules');
  });

  it('若同一 sessionId 既在 activeSessionId 又在其它绑定出现，优先认定为 mounted 而不是 stale_persona', async () => {
    const bindings: AuditPeerScheduleBinding[] = [
      makeBinding({
        peerId: 'g-1',
        activeSessionId: 'sess-shared',
        otherPersonaSessions: [{ personaId: 'old', sessionId: 'sess-shared' }],
      }),
    ];
    const report = await auditSchedules({
      tasks: [makeTask({ id: 't1', sessionId: 'sess-shared' })],
      bindings,
    });
    expect(report.counts.mounted).toBe(1);
    expect(report.counts.stale_persona).toBe(0);
  });

  it('fixSchedules 支持 dryRun 干跑：只预览拟改绑清单，不调用 retargetTask', async () => {
    const retargetTask = vi.fn(async () => ({ ok: true as const }));
    const result = await fixSchedules({
      tasks: [
        makeTask({ id: 't-stale-1', title: '切人设遗留', sessionId: 'sess-old-dragon' }),
        makeTask({ id: 't-orphan-1', title: '孤儿', sessionId: 'sess-unknown' }),
      ],
      bindings: [makeBinding()],
      probeSessionHealth: async () => 'ok',
      retargetTask,
      dryRun: true,
    });

    expect(retargetTask).not.toHaveBeenCalled();
    expect(result.dryRun).toBe(true);
    expect(result.retargeted).toEqual([]);
    expect(result.wouldRetarget).toHaveLength(1);
    expect(result.wouldRetarget[0]).toMatchObject({
      taskId: 't-stale-1',
      fromSessionId: 'sess-old-dragon',
      toSessionId: 'sess-active-1',
    });

    const text = renderFixSchedulesReport(result);
    expect(text).toContain('试跑');
    expect(text).toContain('t-stale-1');
    expect(text).toContain('t-orphan-1');
    expect(text).toContain('sess-unknown');
  });

  it('fixSchedules 仅改绑明确归属的 stale_persona，绝不删改 orphan_unbound / corrupt_session / duplicate', async () => {
    const retargetCalls: Array<{ taskId: string; targetSessionId: string }> = [];
    const result = await fixSchedules({
      tasks: [
        makeTask({ id: 't-stale-ok', title: '旧人设任务', sessionId: 'sess-old-dragon' }),
        makeTask({ id: 't-orphan', title: '孤儿任务', sessionId: 'sess-orphan' }),
        makeTask({ id: 't-corrupt', title: '损坏任务', sessionId: 'sess-corrupt' }),
        makeTask({ id: 't-mounted', title: '主任务', sessionId: 'sess-active-1' }),
        makeTask({ id: 't-dup', title: '主任务', sessionId: 'sess-active-1' }),
      ],
      bindings: [makeBinding()],
      probeSessionHealth: async (sid) => (sid === 'sess-corrupt' ? 'corrupt' : 'ok'),
      retargetTask: async (taskId, targetSessionId) => {
        retargetCalls.push({ taskId, targetSessionId });
        return { ok: true };
      },
    });

    expect(retargetCalls).toEqual([{ taskId: 't-stale-ok', targetSessionId: 'sess-active-1' }]);
    expect(result.retargeted).toHaveLength(1);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([]);

    const text = renderFixSchedulesReport(result);
    expect(text).toContain('已安全改绑 1 条旧人设任务');
    expect(text).toContain('taskId=t-orphan');
    expect(text).toContain('sessionId=sess-orphan');
    expect(text).toContain('taskId=t-corrupt');
    expect(text).toContain('sessionId=sess-corrupt');
    expect(text).toContain('taskId=t-dup');
    expect(text).toContain('duplicateOf=t-mounted');
    expect(text).toContain('未自动删除');
  });

  it('fixSchedules 在目标活跃会话尚未落盘（missing）时安全跳过并说明原因', async () => {
    const retargetTask = vi.fn(async () => ({ ok: true as const }));
    const result = await fixSchedules({
      tasks: [
        makeTask({ id: 't-stale-skip', title: '待改绑但新会话未落盘', sessionId: 'sess-old-dragon' }),
      ],
      bindings: [makeBinding({ activeSessionId: 'sess-brand-new-unpersisted' })],
      probeSessionHealth: async (sid) => (sid === 'sess-brand-new-unpersisted' ? 'missing' : 'ok'),
      retargetTask,
    });

    expect(retargetTask).not.toHaveBeenCalled();
    expect(result.retargeted).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({
      taskId: 't-stale-skip',
      toSessionId: 'sess-brand-new-unpersisted',
      reason: expect.stringContaining('尚未在宿主落盘'),
    });

    const text = renderFixSchedulesReport(result);
    expect(text).toContain('安全跳过 1 条');
    expect(text).toContain('尚未在宿主落盘');
  });

  it('fixSchedules 在改绑返回 ok:false 时记录 failed 而不抛错', async () => {
    const result = await fixSchedules({
      tasks: [makeTask({ id: 't-stale-fail', title: '改绑失败用例', sessionId: 'sess-old-dragon' })],
      bindings: [makeBinding()],
      probeSessionHealth: async () => 'ok',
      retargetTask: async () => ({ ok: false, reason: 'schedule_not_found' }),
    });

    expect(result.retargeted).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.reason).toBe('schedule_not_found');
    expect(renderFixSchedulesReport(result)).toContain('schedule_not_found');
  });

  it('fixSchedules 在目标会话已存在同规则任务时安全跳过并提示疑似新旧双跑（含跨旧人设同规则去重）', async () => {
    const retargetTask = vi.fn(async () => ({ ok: true as const }));
    const result = await fixSchedules({
      tasks: [
        // 目标活跃会话已有重建版任务
        makeTask({ id: 't-new-rebuilt', title: '每日早报', sessionId: 'sess-active-1' }),
        // 旧人设上还留着原件
        makeTask({ id: 't-old-remnant', title: '每日早报', sessionId: 'sess-old-dragon' }),
        // 另一个同 peer 的两个旧人设都残留了同规则「午间提醒」（目标会话当前尚无此规则）
        makeTask({
          id: 't-old-noon-1',
          title: '午间提醒',
          sessionId: 'sess-old-dragon',
          rrule: 'FREQ=DAILY;BYHOUR=12;BYMINUTE=0',
        }),
        makeTask({
          id: 't-old-noon-2',
          title: '午间提醒',
          sessionId: 'sess-old-hakimi',
          rrule: 'FREQ=DAILY;BYHOUR=12;BYMINUTE=0',
        }),
      ],
      bindings: [
        makeBinding({
          otherPersonaSessions: [
            { personaId: 'dragon', sessionId: 'sess-old-dragon' },
            { personaId: 'hakimi', sessionId: 'sess-old-hakimi' },
          ],
        }),
      ],
      probeSessionHealth: async () => 'ok',
      retargetTask,
    });

    expect(result.audit.byCategory.stale_persona.find((i) => i.task.id === 't-old-remnant')?.conflictingTargetTaskId)
      .toBe('t-new-rebuilt');

    // t-old-noon-1 改绑成功，t-old-remnant 与 t-old-noon-2 均安全跳过防双跑
    expect(retargetTask).toHaveBeenCalledTimes(1);
    expect(retargetTask).toHaveBeenCalledWith('t-old-noon-1', 'sess-active-1');
    expect(result.retargeted.map((r) => r.taskId)).toEqual(['t-old-noon-1']);
    expect(result.skipped).toHaveLength(2);
    expect(result.skipped[0]).toMatchObject({
      taskId: 't-old-remnant',
      reason: expect.stringContaining('目标会话已存在同规则任务，疑似新旧双跑，请手动删除旧任务 taskId=t-old-remnant'),
    });
    expect(result.skipped[1]).toMatchObject({
      taskId: 't-old-noon-2',
      reason: expect.stringContaining('目标会话已存在同规则任务，疑似新旧双跑，请手动删除旧任务 taskId=t-old-noon-2'),
    });

    const text = renderFixSchedulesReport(result);
    expect(text).toContain('安全跳过 2 条');
    expect(text).toContain('疑似新旧双跑，请手动删除旧任务 taskId=t-old-remnant');
  });
});
