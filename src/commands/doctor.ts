/**
 * 自检命令：/bot-doctor（别名 /doctor，仅 owner/admin）
 *
 *   /bot-doctor                      全局自检报告（含定时任务健康审计摘要）
 *   /bot-doctor fix-schedules [dry]  安全改绑旧人设滞留定时任务，其余异常仅列精确 ID 与修复指引
 */
import type { CommandDeps, CategorizedCommand } from './types.ts';
import { getScopePeer, isPrivilegedSender } from '../shared/index.ts';
import {
  renderBotDoctorReport,
  runBotDoctor,
  runBotDoctorFixSchedules,
} from '../features/bot-doctor.ts';
import { renderFixSchedulesReport } from '../features/schedule-audit.ts';

export function doctorCommand({ manager, config }: CommandDeps): CategorizedCommand {
  return {
    name: ['bot-doctor', 'doctor'],
    category: 'qqbot',
    description: '自检人设、触发门控、模型路由、压缩锁、定时任务与外部服务状态（子命令: fix-schedules [dry]）',
    authorized: (ctx) => isPrivilegedSender(ctx.message.senderId, config)
      || '⚠️ 只有 bot 主人或管理员可以运行自检。',
    handler: async (cmdCtx) => {
      const { scope, peerId } = getScopePeer(cmdCtx);
      const raw = (cmdCtx.command?.raw ?? '').trim().toLowerCase();
      if (raw === '') {
        const report = await runBotDoctor({ manager, config, scope, peerId });
        return renderBotDoctorReport(report);
      }

      const tokens = raw.split(/\s+/);
      if (tokens[0] === 'fix-schedules') {
        const arg = tokens[1];
        if (tokens.length === 1) {
          const result = await runBotDoctorFixSchedules({ manager, scope, peerId, dryRun: false });
          return renderFixSchedulesReport(result);
        }
        if (tokens.length === 2 && (arg === 'dry' || arg === '--dry-run' || arg === 'dry-run')) {
          const result = await runBotDoctorFixSchedules({ manager, scope, peerId, dryRun: true });
          return renderFixSchedulesReport(result);
        }
      }

      return '用法：/bot-doctor [fix-schedules [dry]]';
    },
  };
}
