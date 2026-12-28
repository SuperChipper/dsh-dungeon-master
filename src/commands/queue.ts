import { runMiddlewareChain, type Middleware, type MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { parseHostSlashInput } from '../features/host-commands.ts';

/** SDK 的 slashCommand 匹配后一定截断下游，/queue 是需继续走附件、合并和入站处理的消息前缀。 */
export const QUEUE_PREFIX = {
  name: 'queue',
  description: '本轮结束后再处理，空闲时直接发送（/queue 内容）',
};

export function withQueuePrefix(...immediate: Middleware[]): Middleware {
  return async (ctx, next) => {
    const msg = ctx.message;
    const parsed = parseHostSlashInput(msg.content ?? '');
    if (parsed?.token !== QUEUE_PREFIX.name) {
      await runMiddlewareChain([...immediate, next], ctx);
      return;
    }

    // 与 SDK slashCommand 一致，群聊的命令须有明确点名事件或结构化的 @ 标记。
    if (msg.kind === 'group' && msg.rawEventType !== 'GROUP_AT_MESSAGE_CREATE' && !msg.mentions?.some(m => m?.is_you)) {
      ctx.stop('command:unmentioned');
      return;
    }
    const text = parsed.rawInput.trim();
    if (!text && !msg.attachments?.length) {
      await ctx.bot.sendText(ctx.replyTarget, '用法：/queue <消息内容>');
      ctx.stop('command:queue-usage');
      return;
    }
    // 只去掉一次前缀。正文即使以 /stop 等开头也按普通消息处理，不执行第二条命令。
    msg.content = text;
    ctx.state.explicitQueue = true;
    await next();
  };
}

/** 只回执用户显式要求的排队，避免普通连发时刷屏。 */
export async function notifyExplicitQueue(ctx: MiddlewareContext, status: 'queued' | 'full'): Promise<void> {
  if (ctx.state.explicitQueue !== true) return;
  try {
    await ctx.bot.sendText(ctx.replyTarget, status === 'queued' ? '已排队，本轮结束后处理。' : '队列已满，这条消息未加入。请稍后重发。');
  } catch {
    ctx.log.warn?.('im-qqbot: /queue 回执发送失败');
  }
}
