/**
 * 富媒体下载中间件 — 在中间件链中下载 image/video/file 附件，并按 asr 配置转写语音
 *
 * 结果写入 ctx.state.downloadedFiles / processedAttachments，供 handleInbound 读取。
 * 下载失败不阻断消息（记录告警后放行），确保附件异常不影响正常文本处理。
 */
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { classifyContentType, downloadMediaAttachments } from '../transport/attachment.ts';
import { transcribeVoice } from '../media/asr.ts';
import { downloadForwardImages, extractForwardImages } from '../media/forward-images.ts';
import type { AsrConfig, ImQQBotConfig } from '../config.ts';
import type { Logger, ProcessedAttachment, QuotedAttachment, RawAttachment } from '../types.ts';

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
      config.asr.enabled
        ? transcribeVoices(msg.attachments, config.asr, logger, transcribeVoice, signal)
            .then((processed) => { ctx.state.processedAttachments = processed; })
            .catch((err: unknown) => {
              if (!signal?.aborted) logger.warn(`im-qqbot: voice transcription failed: ${err instanceof Error ? err.message : String(err)}`);
            })
        : Promise.resolve(),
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

/**
 * 转写当前消息的语音附件：preferQQ 时 QQ 自带 asr_refer_text 直接采用，否则调用在线 ASR。
 * 服务连不上且没有 QQ 文本时记 asrOffline，handleInbound 据此让模型直接告知用户；其它失败不入结果，回退为语音链接。
 */
export async function transcribeVoices(
  attachments: RawAttachment[] | undefined,
  asr: AsrConfig,
  logger: Logger,
  transcribe: typeof transcribeVoice = transcribeVoice,
  signal?: AbortSignal,
): Promise<ProcessedAttachment[]> {
  const results: ProcessedAttachment[] = [];
  for (const att of attachments ?? []) {
    if (signal?.aborted) break;
    if (classifyContentType(att.content_type) !== 'voice') continue;
    const qqText = att.asr_refer_text?.trim();
    if (qqText && asr.preferQQ) {
      results.push({ type: 'voice', filename: att.filename, url: att.url, voiceText: qqText, voiceSource: 'asr' });
      continue;
    }
    const transcript = await transcribe(att, asr, logger, signal);
    if (transcript && 'text' in transcript) {
      results.push({
        type: 'voice',
        filename: att.filename,
        url: att.url,
        voiceText: transcript.text,
        voiceSource: 'stt',
        duration: transcript.duration,
      });
    } else if (qqText) {
      results.push({ type: 'voice', filename: att.filename, url: att.url, voiceText: qqText, voiceSource: 'asr' });
    } else if (transcript?.offline) {
      results.push({ type: 'voice', filename: att.filename, url: att.url, voiceSource: 'fallback', asrOffline: true });
    }
  }
  return results;
}
