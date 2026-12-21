import { chunkMarkdownText, MARKDOWN_BYTE_LIMIT } from './chunker.ts';

/** 每条回复共享重试额度，不对每个子片递归重试。 */
const MAX_REDUCTIONS = 2;

function isLengthRejection(error: unknown): boolean {
  // QQ SDK ApiError 提供原始 bizMessage；旧版/普通 Error 的 message 带 API 路径前缀。
  const message = error && typeof error === 'object' && 'bizMessage' in error && typeof error.bizMessage === 'string'
    ? error.bizMessage
    : error instanceof Error ? error.message : String(error);
  const reason = message.trim().replace(/^API Error(?: \[[^\]]+\])?:\s*/i, '').replace(/^消息发送失败\s*[,，:：]\s*/, '');
  return /^(?:长度超长|(?:消息(?:内容)?|文本|内容|markdown)(?:长度)?(?:超长|过长|超过限制)|(?:message|content|markdown)(?: is)? too long)[。.!！]?$/i.test(reason);
}

/** 只在确认送达后推进原文偏移；明确拒绝时按实际被拒片大小缩小整个剩余后缀。 */
export async function deliverMarkdown(
  text: string,
  limit: number,
  send: (chunk: string) => Promise<unknown>,
): Promise<{ error: unknown; unsent: string } | undefined> {
  let confirmed = 0;
  let byteLimit = MARKDOWN_BYTE_LIMIT;
  for (let reductions = 0; ; reductions++) {
    let attempted = '';
    try {
      for (const chunk of chunkMarkdownText(text.slice(confirmed), limit, byteLimit)) {
        attempted = chunk;
        await send(chunk);
        confirmed += chunk.length;
      }
      return undefined;
    } catch (error) {
      const bytes = Buffer.byteLength(attempted);
      if (reductions >= MAX_REDUCTIONS || bytes <= 4 || !isLengthRejection(error)) {
        return { error, unsent: text.slice(confirmed) };
      }
      byteLimit = Math.max(4, Math.floor(bytes / 2));
    }
  }
}
