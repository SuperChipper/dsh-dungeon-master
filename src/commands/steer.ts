import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { ReplyTarget } from '../types.ts';
import { formatMessageTime, senderTag } from '../features/message-format.ts';
import { getSenderAliases } from '../features/sender-alias.ts';
import { getScopePeer } from '../shared/index.ts';
import { buildUserMessage } from '../transport/inbound.ts';
import type { CategorizedCommand, CommandDeps } from './types.ts';

export function steerCommand({ manager, config }: CommandDeps): CategorizedCommand {
  return {
    name: 'steer',
    category: 'agent',
    description: '给当前对话轮次补充或改口；空闲时直接开启新轮次（/steer 补充内容）',
    handler: async (cmdCtx) => {
      const text = cmdCtx.command.raw.trim();
      if (!text) return '用法：/steer <补充内容>';

      const { scope, peerId } = getScopePeer(cmdCtx);
      const { senderId, senderName, timestamp, messageId } = cmdCtx.message;
      const isGroup = scope === 'group';
      const tag = isGroup ? senderTag(getSenderAliases().aliasFor(config.appId, peerId, senderId), senderName) : '';
      const body = buildUserMessage(text, '', {
        tag,
        isGroup,
        wasMentioned: isGroup,
        senderTagged: false,
        time: formatMessageTime(timestamp),
      });
      const replyTarget: ReplyTarget = {
        scope,
        targetId: peerId,
        msgId: messageId,
        receivedAt: cmdCtx.receivedAt ?? Date.now(),
      };

      const agent = manager.getRunningAgent(scope, peerId);
      if (agent !== undefined) {
        const steerMessage = createUserMessage({
          content: [{ type: 'text', text: `[补充消息] ${body}` }],
          source: { kind: 'user' },
        });
        const submitted = await manager.turnSteer.steerRunningTurn(
          agent, steerMessage, cmdCtx.signal,
          () => manager.getRunningAgent(scope, peerId) === agent,
        );
        if (cmdCtx.signal.aborted) return { kind: 'noop' };
        if (submitted) {
          const record = manager.findByAgent(agent);
          if (record !== undefined) {
            manager.noteSender(record, senderId);
            record.replyTarget = replyTarget;
            record.lastActivity = Date.now();
          }
          return '已提交补充内容';
        }
        // 原轮次已进入收尾或刚结束：等待其彻底空闲后再开启新轮次，避免覆盖收尾轮次的 replyTarget
        await agent.whenIdle().catch(() => {});
        if (cmdCtx.signal.aborted) return { kind: 'noop' };
      }

      await manager.waitForPersonaSwitch?.(scope, peerId);
      await manager.waitForDndTransition?.(scope, peerId);
      if (cmdCtx.signal.aborted) return { kind: 'noop' };

      const baseRecord = await manager.getOrCreate(scope, peerId, senderId, replyTarget);
      const record = await manager.routeDndRecord(baseRecord);
      if (cmdCtx.signal.aborted) return { kind: 'noop' };

      manager.noteSender(record, senderId);
      record.replyTarget = replyTarget;
      record.lastActivity = Date.now();

      const freshMessage = createUserMessage({
        content: [{ type: 'text', text: body }],
        source: { kind: 'user' },
      });
      manager.turnSteer.markSubmitting(record.agent.session.id);
      record.agent.followup(freshMessage);
      return { kind: 'noop' };
    },
  };
}
