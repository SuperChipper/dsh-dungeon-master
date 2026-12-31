/** 会话附件与模型原生输入能力。 */
import type { ContentBlock, ImageBlock } from '@deepseek-ai/dsh-llm';
import { getHostService } from '../host-adapter/index.ts';
import { loadNativeImageBlock, type AttachmentStoreLike } from '../media/native-image.ts';
import {
  canStoreNativeFiles,
  resolveNativeMediaLimits,
  saveLocalFileAttachment,
  saveVoiceAttachment,
  toFileContentBlock,
  type FileAttachmentStoreLike,
  type NativeMediaLimits,
  type NativeMediaLlmLike,
} from '../media/native-media.ts';
import type { StickerMatchResult } from '../media/sticker-store.ts';
import type { SessionManager, SessionRuntime } from './session-manager.ts';

type Bot = Pick<SessionManager,
  'stickerStore'>;
type State = Pick<SessionRuntime,
  'config' | 'ctx' | 'logger' | 'modelResolver'>;

export class SessionMedia {
  constructor(private readonly bot: Bot, private readonly state: State) {}

  /** 入站图片本地表情库精确匹配（失败/未启用时返回 undefined，不阻塞消息） */
  matchSticker(path: string): StickerMatchResult | undefined {
    try {
      return this.bot.stickerStore?.match(path);
    } catch {
      return undefined;
    }
  }

  /** 原生读图：把本地图片提交为 attachment，返回可直接放进 user message 的 ImageBlock */
  async createImageBlock(
    path: string,
    options?: { ignoreNativeFlag?: boolean; maxBytes?: number },
  ): Promise<ImageBlock | undefined> {
    if (!options?.ignoreNativeFlag && !this.state.config.vision.native) return undefined;
    const attachments = this.state.ctx.get('attachments') as AttachmentStoreLike | undefined;
    if (attachments === undefined) {
      if (!options?.ignoreNativeFlag) {
        this.state.logger.warn('im-qqbot: vision.native 已开启，但 attachments 服务不可用，回退到图片路径');
      }
      return undefined;
    }
    const maxBytes = options?.maxBytes ?? this.state.config.vision.maxBytes;
    try {
      return await loadNativeImageBlock(attachments, path, maxBytes);
    } catch (err) {
      this.state.logger.warn(`im-qqbot: 原生图片附件创建失败，回退到图片路径: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** 当前 provider/model 是否声明 image 输入（旧会话切模型前不能硬塞 ImageBlock） */
  async supportsImageInput(provider: string, model: string): Promise<boolean> {
    const info = await this.state.modelResolver.resolveModelInfo(provider, model);
    return info?.inputModalities?.includes('image') ?? false;
  }

  /** 当前 provider/model 是否原生支持 audio/video 输入，并返回路由允许的字节上限 */
  async nativeMediaLimits(
    provider: string,
    model: string,
    kind: 'audio' | 'video',
    signal?: AbortSignal,
  ): Promise<NativeMediaLimits | undefined> {
    if (!canStoreNativeFiles(getHostService<FileAttachmentStoreLike>(this.state.ctx, 'attachments'))) return undefined;
    const llm = getHostService<NativeMediaLlmLike>(this.state.ctx, 'llm');
    return resolveNativeMediaLimits(llm, provider, model, kind, signal, { requireAdapterLimits: kind === 'audio' });
  }

  /** 原生音视频文件或已解码的 QQ 语音。失败或超限时由入站层回退。 */
  async createNativeMediaBlock(
    source: string | { data: Uint8Array; name: string },
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<ContentBlock | undefined> {
    const attachments = getHostService<FileAttachmentStoreLike>(this.state.ctx, 'attachments');
    if (attachments === undefined) return undefined;
    try {
      const ref = typeof source === 'string'
        ? await saveLocalFileAttachment(attachments, source, { maxBytes, verifySignature: true, signal })
        : await saveVoiceAttachment(attachments, source, maxBytes, signal);
      if (signal?.aborted) return undefined;
      return ref === undefined ? undefined : toFileContentBlock(ref);
    } catch (err) {
      if (!signal?.aborted) this.state.logger.warn(`im-qqbot: 原生音视频附件创建失败: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
}
