/**
 * 分块发送 markdown 工具
 *
 * 长内容自动按 QQ 消息限制切分后逐条发送。
 */
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { chunkMarkdownText } from '../transport/chunker.ts';

/** 内容已由 QQ 分块发出，返回 noop 让命令中间件不再补发。 */
export async function sendMarkdownChunked(
  { bot, replyTarget }: MiddlewareContext, content: string, chunkLimit: number,
): Promise<{ kind: 'noop' }> {
  for (const chunk of chunkMarkdownText(content, chunkLimit)) {
    await bot.sendMarkdown(replyTarget, chunk);
  }
  return { kind: 'noop' };
}
