/**
 * OutboundBuffer — 出站文本缓冲
 *
 * 收集流式 chunk，流式优先投递（StreamingWriter），降级为静态发送。
 * 独立文件便于单测。
 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { SessionRecord } from '../session/index.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import { deliverMarkdown } from './markdown-delivery.ts';
import { StreamingWriter } from './streaming-writer.ts';
import { isBlankReply } from './text-guard.ts';

/** 流式输出节流间隔(ms)：连续 chunk 累积后停顿该间隔才推送 */
const STREAM_THROTTLE_MS = 200;

/** QQ 流式会话（openStream 返回） */
export interface StreamSessionLike {
  update(content: string): Promise<unknown>;
  complete(): Promise<unknown>;
}

/** QQ Bot 发送接口 */
export interface QQBotSender {
  sendMarkdown(target: ReplyTarget, content: string, opts?: { keyboard?: InlineKeyboard }): Promise<unknown>;
  openStream(target: ReplyTarget): StreamSessionLike;
}

export class OutboundBuffer {
  private buffer = '';
  private flushing = false;
  private readonly writer: StreamingWriter | null;
  private readonly record: SessionRecord;
  private readonly bot: QQBotSender;
  private readonly limit: number;
  private readonly logger: Logger;
  /** 最终文本的兜底处理：剔除伪工具调用并补执行（只在 flush 调用一次） */
  private readonly salvage: (text: string) => string;
  /** 静态发送失败时只交出已清洗、未确认的后缀 */
  private readonly onUndelivered: ((text: string) => void) | undefined;

  public constructor(
    record: SessionRecord,
    bot: QQBotSender,
    limit: number,
    logger: Logger,
    streamingEnabled: boolean,
    salvage: (text: string) => string = (text) => text,
    sanitize: (text: string) => string = (text) => text,
    onUndelivered?: (text: string) => void,
  ) {
    this.record = record;
    this.bot = bot;
    this.limit = limit;
    this.logger = logger;
    this.salvage = salvage;
    this.onUndelivered = onUndelivered;
    this.writer = streamingEnabled
      ? new StreamingWriter({ bot, target: record.replyTarget, logger, throttleMs: STREAM_THROTTLE_MS, sanitize })
      : null;
  }

  /** 追加文本增量 */
  public append(text: string): void {
    this.buffer += text;
    this.writer?.append(text);
  }

  /** 获取当前累积文本 */
  public get text(): string {
    return this.buffer;
  }

  /** 重置累积文本（LLM 重试的新 attempt），流式会话保留由全量 update 重写 */
  public reset(): void {
    this.buffer = '';
    this.writer?.reset();
  }

  /** 发送所有累积文本：流式优先，降级静态 */
  public async flush(): Promise<void> {
    if (this.flushing || !this.buffer.trim()) return;
    this.flushing = true;

    try {
      if (this.writer) {
        await this.writer.finish();
        // 流式成功（未降级）→ 补执行伪调用后直接返回
        if (!this.writer.shouldFallback) {
          this.salvage(this.writer.text);
          return;
        }
      }

      // 降级：静态发送（writer 不存在 or 流式失败）
      const visible = this.salvage(this.buffer);
      if (!visible.trim() || isBlankReply(visible)) return;
      const target = this.record.replyTarget;
      const failure = await deliverMarkdown(visible, this.limit, (chunk) => this.bot.sendMarkdown(target, chunk));
      if (failure) {
        this.onUndelivered?.(failure.unsent);
        throw failure.error;
      }
    } catch (err) {
      this.logger.error(`im-qqbot: flush failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.buffer = '';
      this.flushing = false;
    }
  }

  /** 取消（异常/丢弃），中止流式并清空缓冲 */
  public cancel(): void {
    this.writer?.abort();
    this.buffer = '';
  }

  /**
   * 自动 steer 打断当前思考时清理缓冲：
   * - 若尚未向 QQ 发出任何流式分片（群聊或私聊首帧前），直接取消丢弃，后续走新消息的 replyTarget；
   * - 若私聊已发出流式分片，保留已打开的流式会话并清空文本，下一轮新 attempt 原地重写同一气泡。
   */
  public abortOrResetForSteer(): boolean {
    if (this.writer && !this.writer.shouldFallback) {
      this.reset();
      return true;
    }
    this.cancel();
    return false;
  }
}
