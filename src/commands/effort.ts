/**
 * 推理强度命令：/effort（别名 /think /reasoning）— 查看或热切换当前会话的 reasoningEffort
 *
 * 无参数展示交互卡片（主人/管理员带内联按钮，普通用户只读）；带参数或 reset 仅主人/管理员可改。
 */
import type { CommandDeps, CategorizedCommand } from './types.ts';
import type { ReplyTarget } from '../types.ts';
import { getScopePeer, sendMarkdownChunked } from '../shared/index.ts';
import { isPrivilegedSender } from '../shared/permissions.ts';
import { formatEffortCard, formatEffortChangeOutcome } from '../features/effort-switch.ts';

const RESET_TOKENS = new Set(['reset', 'default', 'clear', 'auto', '默认', '重置']);

export function effortCommand({ manager, config }: CommandDeps): CategorizedCommand {
  return {
    name: ['effort', 'think', 'reasoning'],
    category: 'agent',
    description: '查看或切换推理强度（用法: /effort [档位|reset]）',
    authorized: (ctx) => {
      const raw = (ctx.command?.raw ?? '').trim();
      if (raw === '') return true;
      return isPrivilegedSender(ctx.message.senderId, config)
        || '⚠️ 只有 bot 主人或管理员可以修改推理强度。';
    },
    handler: async (cmdCtx) => {
      const { scope, peerId } = getScopePeer(cmdCtx);
      const arg = (cmdCtx.command?.raw ?? '').trim();

      if (arg === '') {
        if (manager.effortSwitch !== undefined) {
          const target: ReplyTarget = {
            scope,
            targetId: peerId,
            msgId: cmdCtx.message.messageId,
            receivedAt: Date.now(),
          };
          await manager.effortSwitch.sendCard(target, cmdCtx.message.senderId);
          return { kind: 'noop' as const };
        }
        const snapshot = await manager.inspectReasoningEffort(scope, peerId);
        const canManage = isPrivilegedSender(cmdCtx.message.senderId, config);
        await sendMarkdownChunked(cmdCtx, formatEffortCard(snapshot, canManage, false), config.textChunkLimit);
        return { kind: 'noop' as const };
      }

      const nextEffort = RESET_TOKENS.has(arg.toLowerCase()) || RESET_TOKENS.has(arg) ? undefined : arg;
      const outcome = await manager.setReasoningEffort(scope, peerId, nextEffort);
      return formatEffortChangeOutcome(outcome);
    },
  };
}
