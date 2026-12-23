/**
 * 会话相关命令
 *
 * - /new（别名 /reset /clear）：开始新会话（换新 sessionId），旧会话的要点自动交接；/new blank 不带
 * - /compact：原地压缩会话历史（保留 sessionId，摘要替换旧历史）
 * - /unarchive（别名 /restore）：取消当前会话的归档
 *
 * 三者都对应底层 dsh agent 能力，分类为 agent（通用能力）。
 */
import type { CommandDeps, CategorizedCommand } from './types.ts';
import { getScopePeer } from '../shared/index.ts';

/** /new（别名 /reset /clear）— 开始新会话 */
export function newCommand({ manager }: CommandDeps): CategorizedCommand {
  return {
    name: ['new', 'reset', 'clear'],
    category: 'agent',
    description: '换新会话加载工具和预设，带上要点和近期原话；/new blank 不带交接',
    handler: async (cmdCtx) => {
      const { scope, peerId } = getScopePeer(cmdCtx);
      await manager.waitForPersonaSwitch?.(scope, peerId);
      const blank = /^(blank|clean|空白)$/i.test((cmdCtx.command?.raw ?? '').trim());
      const handoff = await manager.startNewSession(scope, peerId, { handoff: !blank });
      if (handoff === 'busy') return '当前会话正在处理消息或切换中，尚未重开，请稍后重试。';
      if (handoff === 'unavailable') return '旧会话读取失败，尚未重开。请重试；确认不需要交接时可用 /new blank。';
      if (blank) return '已开启空白会话 ✓（不带交接）';
      return handoff ? '已开启新会话 ✓（近期原话先带过来，较早的要点按需补充；/new blank 不带交接）' : '已开启新会话 ✓';
    },
  };
}

/**
 * /unarchive（别名 /restore）— 取消当前会话的归档
 *
 * 归档会话的消息会被宿主门禁丢弃（不进会话、模型不跑），在 QQ 里除了开新会话
 * 没有别的出路；这条命令把「去 DSH 手动取消归档」这一步搬到聊天里。
 */
export function unarchiveCommand({ manager }: CommandDeps): CategorizedCommand {
  return {
    name: ['unarchive', 'restore'],
    category: 'agent',
    description: '取消归档当前会话（归档后消息不会被处理）',
    handler: async (cmdCtx) => {
      const { scope, peerId } = getScopePeer(cmdCtx);
      const outcome = await manager.unarchive(scope, peerId);

      switch (outcome) {
        case 'ok':
          return '✅ 已恢复这条对话，接着说就行。刚才没处理的那条消息需要重发一次。';
        case 'not-archived':
          return '这条对话没有被归档，直接发消息就能继续。';
        case 'no-session':
          return '还没有开始过对话，直接发消息就能聊。';
        default:
          return '⚠️ 没能恢复这条对话。请在 DSH 的「已归档」里恢复它，然后再试。';
      }
    },
  };
}

/** /compact（别名 /压缩）— 原地压缩会话历史 */
export function compactCommand({ manager }: CommandDeps): CategorizedCommand {
  return {
    name: ['compact', '压缩'],
    category: 'agent',
    description: '压缩会话历史（摘要替换旧记录，保留上下文）',
    handler: async (cmdCtx) => {
      const { scope, peerId } = getScopePeer(cmdCtx);
      const outcome = await manager.compact(scope, peerId);

      if (outcome.ok) {
        if (!outcome.shadowed) return '没有可压缩的历史';
        return `✅ 已压缩 ${outcome.shadowed} 条历史记录（约 ${outcome.tokens ?? 0} tokens）`;
      }

      switch (outcome.reason) {
        case 'no-session':
          return '当前无活跃会话';
        case 'busy':
          return '正在生成或压缩中，无法重复压缩';
        case 'archived':
          return '这条对话已归档，暂时不能压缩。先恢复它（/unarchive），或直接开一段新对话（/new）。';
        case 'in-use':
          return '这条对话正被另一个窗口使用，暂时不能压缩。等那边关掉后再试。';
        case 'unavailable':
          return '压缩能力不可用（当前会话的 agent preset 未加载 compaction 服务）';
        default:
          return `压缩失败: ${outcome.message ?? '未知错误'}`;
      }
    },
  };
}
