/**
 * 富媒体下载中间件 — 在中间件链中下载 image/video/file 附件。
 * QQ 语音留给 handleInbound 在选定实际会话后决定是否需要转写。
 *
 * 结果写入 ctx.state.downloadedFiles / downloadedQuoteFiles，供 handleInbound 读取。
 * 下载失败不阻断消息（记录告警后放行），确保附件异常不影响正常文本处理。
 */
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { downloadMediaAttachments } from '../transport/attachment.ts';
import { downloadForwardImages, extractForwardImages } from '../media/forward-images.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { Logger, QuotedAttachment, RawAttachment } from '../types.ts';

export function attachmentProcessor(config: ImQQBotConfig, logger: Logger) {
  return async (ctx: MiddlewareContext, next: () => Promise<void>): Promise<void> => {
    const signal = (ctx as { signal?: AbortSignal }).signal;
    if (signal?.aborted) {
      await next();
      return;
    }
    const msg = ctx.message as { content?: string; attachments?: RawAttachment[] };
    const state = ctx.state as {
      quote?: { text?: string; entry?: { content?: string }; attachments?: QuotedAttachment[] };
      mergedQuotes?: Array<{ quote?: { text?: string; entry?: { content?: string }; attachments?: QuotedAttachment[] } }>;
    };
    const quotes = state.mergedQuotes && state.mergedQuotes.length > 0
      ? state.mergedQuotes
        .map((item) => item.quote)
        .filter((q): q is NonNullable<typeof q> => q !== undefined)
      : (state.quote !== undefined ? [state.quote] : []);
    const seenQuoteUrl = new Set<string>();
    const quoteAttachments: QuotedAttachment[] = [];
    for (const q of quotes) {
      for (const att of q.attachments ?? []) {
        const key = att.url || att.filename || '';
        if (key && seenQuoteUrl.has(key)) continue;
        if (key) seenQuoteUrl.add(key);
        quoteAttachments.push(att);
      }
    }
    const forwardImages = extractForwardImages(msg.content, ...quotes.map((q) => q.text || q.entry?.content));

    await Promise.all([
      downloadMediaAttachments(msg.attachments, config.media, logger, signal)
        .then((downloaded) => { ctx.state.downloadedFiles = downloaded; })
        .catch((err: unknown) => {
          if (!signal?.aborted) logger.warn(`im-qqbot: attachment download failed: ${err instanceof Error ? err.message : String(err)}`);
        }),
      quoteAttachments && quoteAttachments.length > 0
        ? (() => {
            const rawQuote = quoteAttachments
              .filter(a => a.url)
              .map((a): RawAttachment => ({
                content_type: a.contentType ?? '',
                filename: a.filename ?? '',
                size: 0,
                url: a.url as string,
              }));
            return downloadMediaAttachments(rawQuote, config.media, logger, signal)
              .then((downloadedQuote) => { ctx.state.downloadedQuoteFiles = downloadedQuote; })
              .catch((err: unknown) => {
                if (!signal?.aborted) logger.warn(`im-qqbot: quote attachment download failed: ${err instanceof Error ? err.message : String(err)}`);
              });
          })()
        : Promise.resolve(),
      forwardImages.length > 0
        ? downloadForwardImages(forwardImages, config.media, logger, undefined, undefined, signal)
            .then(() => { ctx.state.forwardImages = forwardImages; })
            .catch((err: unknown) => {
              if (!signal?.aborted) logger.warn(`im-qqbot: forward image download failed: ${err instanceof Error ? err.message : String(err)}`);
            })
        : Promise.resolve(),
    ]);

    await next();
  };
}
