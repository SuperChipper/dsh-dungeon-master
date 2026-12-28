/**
 * 原生音视频输入辅助：对接支持 audio/video 模态的宿主路由（如 Google Gemini）。
 *
 * - 通过 `llm.resolveModelInfo` + 可选 `llm.nativeMediaLimits` 探测当前会话路由能力与字节上限；
 * - 支持对本机音频/视频做扩展名与容器魔数校验，避免把坏文件或伪装扩展名塞给适配器；
 * - >15 MiB 文件优先走 `attachments.saveFileStream` 流式落盘，避免整文件读入内存；
 * - 生成与 DSH `FileBlock` 兼容的 `ContentBlock`（字节存 content-addressed store，session log 只存引用）。
 */
import { createReadStream } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { ToolExecContextLike } from './vision-tool.ts';

/** 代理网关与 inlineData 默认字节上限（15 MiB，与 dsh-llm-pi-ai 补丁对齐） */
export const DEFAULT_NATIVE_MEDIA_INLINE_MAX_BYTES = 15 * 1024 * 1024;

export interface NativeMediaLimits {
  readonly inlineMaxBytes: number;
  readonly maxBytes: number;
  readonly supportsFilesApi: boolean;
  /** 适配器按模型选定的时间段读取本地附件，不内联整片。 */
  readonly videoRead?: 'client';
}

export interface NativeMediaRoute {
  readonly provider: string;
  readonly model: string;
  readonly limits: NativeMediaLimits;
}

export interface NativeFileAttachmentRef {
  readonly attachmentId: string;
  readonly name: string;
  readonly bytes: number;
}

export interface FileAttachmentStoreLike {
  saveFile?(input: { data: Uint8Array; name?: string }): Promise<NativeFileAttachmentRef>;
  saveFileStream?(input: {
    data: AsyncIterable<Uint8Array>;
    name?: string;
    signal?: AbortSignal;
  }): Promise<NativeFileAttachmentRef>;
}

export interface NativeMediaLlmLike {
  resolveModelInfo?(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ inputModalities?: readonly string[] } | undefined>;
  nativeMediaLimits?(provider: string, model: string): NativeMediaLimits | undefined;
}

interface MediaExtensionSpec {
  readonly kind: 'audio' | 'video';
  readonly mimeType: string;
}

const NATIVE_MEDIA_EXTENSIONS: Record<string, MediaExtensionSpec> = {
  '.wav': { kind: 'audio', mimeType: 'audio/wav' },
  '.mp3': { kind: 'audio', mimeType: 'audio/mp3' },
  '.aac': { kind: 'audio', mimeType: 'audio/aac' },
  '.ogg': { kind: 'audio', mimeType: 'audio/ogg' },
  '.opus': { kind: 'audio', mimeType: 'audio/ogg' },
  '.flac': { kind: 'audio', mimeType: 'audio/flac' },
  '.aiff': { kind: 'audio', mimeType: 'audio/aiff' },
  '.aif': { kind: 'audio', mimeType: 'audio/aiff' },
  '.m4a': { kind: 'audio', mimeType: 'audio/mp4' },
  '.weba': { kind: 'audio', mimeType: 'audio/webm' },
  '.mp4': { kind: 'video', mimeType: 'video/mp4' },
  '.m4v': { kind: 'video', mimeType: 'video/mp4' },
  '.webm': { kind: 'video', mimeType: 'video/webm' },
  '.mov': { kind: 'video', mimeType: 'video/quicktime' },
  '.mpeg': { kind: 'video', mimeType: 'video/mpeg' },
  '.mpg': { kind: 'video', mimeType: 'video/mpeg' },
  '.avi': { kind: 'video', mimeType: 'video/avi' },
  '.flv': { kind: 'video', mimeType: 'video/x-flv' },
  '.wmv': { kind: 'video', mimeType: 'video/wmv' },
  '.3gp': { kind: 'video', mimeType: 'video/3gpp' },
};

/** 按扩展名返回 Google 原生音视频规格，非支持扩展名返回 undefined */
export function nativeMediaSpecForPath(filePath: string): MediaExtensionSpec | undefined {
  return NATIVE_MEDIA_EXTENSIONS[extname(filePath).toLowerCase()];
}

export function nativeMediaKindForPath(filePath: string): 'audio' | 'video' | undefined {
  return nativeMediaSpecForPath(filePath)?.kind;
}

function hasAsciiAt(buf: Uint8Array, offset: number, text: string): boolean {
  if (buf.byteLength < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (buf[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function hasBytesAt(buf: Uint8Array, offset: number, bytes: readonly number[]): boolean {
  if (buf.byteLength < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buf[offset + i] !== bytes[i]) return false;
  }
  return true;
}

/** 轻量校验前 512 字节容器魔数，与 dsh-llm-pi-ai 校验口径保持一致 */
export function matchesNativeMediaSignature(head: Uint8Array, mimeType: string): boolean {
  if (head.byteLength < 4) return false;
  switch (mimeType) {
    case 'audio/wav':
      return hasAsciiAt(head, 0, 'RIFF') && hasAsciiAt(head, 8, 'WAVE');
    case 'audio/mp3': {
      if (hasAsciiAt(head, 0, 'ID3')) return true;
      const limit = Math.min(head.byteLength - 1, 512);
      for (let i = 0; i < limit; i += 1) {
        if (head[i] === 0xff && (head[i + 1]! & 0xe0) === 0xe0 && (head[i + 1]! & 0x18) !== 0x08 && (head[i + 1]! & 0x06) !== 0) {
          return true;
        }
      }
      return false;
    }
    case 'audio/ogg':
      return hasAsciiAt(head, 0, 'OggS');
    case 'audio/flac':
      return hasAsciiAt(head, 0, 'fLaC');
    case 'audio/aac':
      return hasAsciiAt(head, 0, 'ADIF') || (head[0] === 0xff && (head[1]! & 0xf6) === 0xf0);
    case 'audio/aiff':
      return hasAsciiAt(head, 0, 'FORM') && (hasAsciiAt(head, 8, 'AIFF') || hasAsciiAt(head, 8, 'AIFC'));
    case 'audio/mp4':
    case 'video/mp4':
    case 'video/3gpp':
      return hasAsciiAt(head, 4, 'ftyp');
    case 'video/quicktime':
      return hasAsciiAt(head, 4, 'ftyp') || hasAsciiAt(head, 4, 'moov') || hasAsciiAt(head, 4, 'mdat')
        || hasAsciiAt(head, 4, 'wide') || hasAsciiAt(head, 4, 'free') || hasAsciiAt(head, 4, 'skip')
        || hasAsciiAt(head, 4, 'pnot');
    case 'audio/webm':
    case 'video/webm':
      return hasBytesAt(head, 0, [0x1a, 0x45, 0xdf, 0xa3]);
    case 'video/avi':
      return hasAsciiAt(head, 0, 'RIFF') && hasAsciiAt(head, 8, 'AVI ');
    case 'video/x-flv':
      return hasAsciiAt(head, 0, 'FLV');
    case 'video/wmv':
      return hasBytesAt(head, 0, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11]);
    case 'video/mpeg':
      if (hasBytesAt(head, 0, [0x00, 0x00, 0x01, 0xba]) || hasBytesAt(head, 0, [0x00, 0x00, 0x01, 0xb3]) || hasBytesAt(head, 0, [0x00, 0x00, 0x01, 0xe0])) {
        return true;
      }
      return head[0] === 0x47 && (head.byteLength < 189 || head[188] === 0x47);
    default:
      return false;
  }
}

export function canStoreNativeFiles(attachments: FileAttachmentStoreLike | undefined): boolean {
  return typeof attachments?.saveFile === 'function' || typeof attachments?.saveFileStream === 'function';
}

function normalizeLimits(raw: NativeMediaLimits | undefined): NativeMediaLimits {
  if (raw !== undefined && Number.isFinite(raw.maxBytes) && raw.maxBytes > 0) {
    if (raw.videoRead === 'client') {
      return { videoRead: 'client', inlineMaxBytes: 0, maxBytes: raw.maxBytes, supportsFilesApi: false };
    }
    const inlineMaxBytes = Number.isFinite(raw.inlineMaxBytes) && raw.inlineMaxBytes > 0
      ? raw.inlineMaxBytes
      : DEFAULT_NATIVE_MEDIA_INLINE_MAX_BYTES;
    return {
      inlineMaxBytes: Math.min(inlineMaxBytes, raw.maxBytes),
      maxBytes: raw.maxBytes,
      supportsFilesApi: raw.supportsFilesApi === true,
    };
  }
  return {
    inlineMaxBytes: DEFAULT_NATIVE_MEDIA_INLINE_MAX_BYTES,
    maxBytes: DEFAULT_NATIVE_MEDIA_INLINE_MAX_BYTES,
    supportsFilesApi: false,
  };
}

/** 探测指定 provider/model 是否原生声明 audio/video 输入，并返回其路由字节上限 */
export async function resolveNativeMediaLimits(
  llm: NativeMediaLlmLike | undefined,
  provider: string,
  model: string,
  kind: 'audio' | 'video',
  signal?: AbortSignal,
  options?: { requireAdapterLimits?: boolean },
): Promise<NativeMediaLimits | undefined> {
  if (!provider || !model || typeof llm?.resolveModelInfo !== 'function') return undefined;
  try {
    const info = await llm.resolveModelInfo(provider, model, signal);
    if (info?.inputModalities?.includes(kind) !== true) return undefined;
    const limits = llm.nativeMediaLimits?.(provider, model);
    // 未打补丁的宿主会把 FileBlock 投影成路径文本，即使模型本身声明了 audio。
    if (options?.requireAdapterLimits && (!limits || !Number.isFinite(limits.maxBytes) || limits.maxBytes <= 0)) return undefined;
    return normalizeLimits(limits);
  } catch {
    return undefined;
  }
}

/** 探测当前工具执行会话路由是否支持原生 audio/video 输入 */
export async function resolveNativeMediaRoute(
  llm: NativeMediaLlmLike | undefined,
  kind: 'audio' | 'video',
  agent: ToolExecContextLike['agent'],
  signal?: AbortSignal,
): Promise<NativeMediaRoute | undefined> {
  const routed = agent?.session?.requestHeader?.()?.config;
  const provider = routed?.provider || agent?.options?.provider;
  const model = routed?.model || agent?.options?.model;
  if (!provider || !model) return undefined;
  const limits = await resolveNativeMediaLimits(llm, provider, model, kind, signal);
  if (limits === undefined) return undefined;
  return { provider, model, limits };
}

async function readFileHead512(filePath: string): Promise<Uint8Array> {
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(512);
    const { bytesRead } = await fh.read(buf, 0, 512, 0);
    return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
  } finally {
    await fh.close();
  }
}

async function* streamFileChunks(filePath: string, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const stream = createReadStream(filePath, {
    highWaterMark: 1024 * 1024,
    ...(signal !== undefined ? { signal } : {}),
  });
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      yield chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as Buffer);
    }
  } finally {
    stream.destroy();
  }
}

export interface SaveLocalFileOptions {
  readonly maxBytes: number;
  readonly displayName?: string;
  readonly verifySignature?: boolean;
  readonly signal?: AbortSignal;
}

/** QQ 语音解码后已经在内存里。只向宿主写一次，附件名不带 QQ 文件名、签名参数或本机路径。 */
export async function saveVoiceAttachment(
  attachments: FileAttachmentStoreLike | undefined,
  audio: { data: Uint8Array; name: string },
  maxBytes: number,
  signal?: AbortSignal,
): Promise<NativeFileAttachmentRef | undefined> {
  signal?.throwIfAborted();
  if (!attachments || !audio.data.byteLength || audio.data.byteLength > maxBytes) return undefined;
  const spec = nativeMediaSpecForPath(audio.name);
  if (spec?.kind !== 'audio' || !matchesNativeMediaSignature(audio.data.subarray(0, 512), spec.mimeType)) return undefined;
  const name = 'voice' + extname(audio.name).toLowerCase();
  if (attachments.saveFile) return attachments.saveFile({ data: audio.data, name });
  if (!attachments.saveFileStream) return undefined;
  async function* chunks() {
    signal?.throwIfAborted();
    yield audio.data;
  }
  return attachments.saveFileStream({ data: chunks(), name, signal });
}

/**
 * 将本地音视频文件提交为持久化文件附件；>15 MiB 优先流式落盘。
 * 文件缺失、空文件、超限、魔数不匹配或附件服务缺失时返回 undefined。
 */
export async function saveLocalFileAttachment(
  attachments: FileAttachmentStoreLike | undefined,
  filePath: string,
  options: SaveLocalFileOptions,
): Promise<NativeFileAttachmentRef | undefined> {
  if (!canStoreNativeFiles(attachments)) return undefined;
  options.signal?.throwIfAborted();
  const info = await stat(filePath).catch(() => undefined);
  if (info === undefined || !info.isFile()) return undefined;
  if (info.size <= 0 || info.size > options.maxBytes) return undefined;

  const displayName = options.displayName ?? basename(filePath);
  if (options.verifySignature === true) {
    const spec = nativeMediaSpecForPath(displayName) ?? nativeMediaSpecForPath(filePath);
    if (spec === undefined) return undefined;
    const head = await readFileHead512(filePath);
    if (!matchesNativeMediaSignature(head, spec.mimeType)) return undefined;
  }

  let ref: NativeFileAttachmentRef;
  if (
    typeof attachments!.saveFileStream === 'function'
    && (info.size > DEFAULT_NATIVE_MEDIA_INLINE_MAX_BYTES || typeof attachments!.saveFile !== 'function')
  ) {
    ref = await attachments!.saveFileStream({
      data: streamFileChunks(filePath, options.signal),
      name: displayName,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  } else {
    const data = new Uint8Array(await readFile(filePath, options.signal ? { signal: options.signal } : undefined));
    ref = await attachments!.saveFile!({ data, name: displayName });
  }
  return {
    attachmentId: String(ref.attachmentId),
    name: ref.name,
    bytes: ref.bytes,
  };
}

/** 构造与 DSH 0.2.2+ `FileBlock` 协议一致的 ContentBlock */
export function toFileContentBlock(ref: NativeFileAttachmentRef): ContentBlock {
  return {
    type: 'file',
    attachment: {
      attachmentId: ref.attachmentId,
      name: ref.name,
      bytes: ref.bytes,
    },
  } as unknown as ContentBlock;
}
