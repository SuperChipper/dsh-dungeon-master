import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { formatMessageTime, senderTag } from '../features/message-format.ts';
import { getSenderAliases } from '../features/sender-alias.ts';
import { getScopePeer } from '../shared/index.ts';
import { buildUserMessage } from '../transport/inbound.ts';
import type { CategorizedCommand, CommandDeps } from './types.ts';

export function steerCommand({ manager, config }: CommandDeps): CategorizedCommand {
  return {
    name: 'steer',
    category: 'agent',
    description: '给当前对话轮次补充或改口（/steer 补充内容）',
    handler: async (cmdCtx) => {
      const text = cmdCtx.command.raw.trim();
      if (!text) return '用法：/steer <补充内容>';

      const { scope, peerId } = getScopePeer(cmdCtx);
      const agent = manager.getRunningAgent(scope, peerId);
      if (agent === undefined) return '当前没有进行中的对话轮次';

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
      const message = createUserMessage({
        content: [{ type: 'text', text: `[补充消息] ${body}` }],
        source: { kind: 'user' },
      });
      const submitted = await manager.turnSteer.steerRunningTurn(
        agent, message, cmdCtx.signal,
        () => manager.getRunningAgent(scope, peerId) === agent,
      );
      if (cmdCtx.signal.aborted) return { kind: 'noop' };
      if (!submitted) return '原轮次已结束，请直接发送补充内容。';

      const record = manager.findByAgent(agent);
      if (record !== undefined) {
        manager.noteSender(record, senderId);
        record.replyTarget = { scope, targetId: peerId, msgId: messageId, receivedAt: cmdCtx.receivedAt };
        record.lastActivity = Date.now();
      }
      return '已提交补充内容';
    },
  };
}
