import { createHash } from 'node:crypto';
import { firstGap, videoWindow, wantsFullVideo, wantsVideoExcerpt, type VideoCoverage } from '../features/video-coverage.ts';

export interface OperationEvidence {
  operations: string[];
  query: string;
  media: boolean;
  incomplete: boolean;
  facts: string[];
  video?: VideoCoverage;
  videoFailed?: boolean;
}
const TOOL_OPERATIONS: Record<string, string> = {
  qqbot_describe_video: 'media.video.inspect',
  read_media: 'media.video.inspect',
  qqbot_transcribe: 'media.audio.transcribe', qqbot_describe_image: 'media.image.inspect',
  qqbot_reverse_image: 'media.image.origin',
};
export function operationQueryTerms(operations: readonly string[]): string {
  const terms: Record<string, string> = {
    'media.video.inspect': '视频理解 视频解析', 'media.video.fetch': '视频下载',
    'media.audio.transcribe': '音频转写 语音识别', 'media.image.inspect': '图片识别',
    'media.image.origin': '角色辨认 图片出处 梗', 'media.video.frames': '视频画面 字幕',
    'credentials.resolve.missing': '凭证解析 密钥引用',
  };
  return [...new Set(operations.flatMap(op => terms[op] ? [terms[op]!] : []))].join(' ');
}

export function inboundOperations(text: string, mediaTypes: readonly string[]): string[] {
  const operations = new Set<string>();
  const video = mediaTypes.some(t => t === 'video' || t.startsWith('video/')) || /b23\.tv\/|bilibili\.com\/video\/|BV[\w]{10}/i.test(text);
  const full = wantsFullVideo(text, video);
  if (video || full) operations.add('media.video.inspect');
  if (full) operations.add('media.video.full');
  else if (video && wantsVideoExcerpt(text)) operations.add('media.video.excerpt');
  if (mediaTypes.includes('voice') || /转写|听写|音频转文字/.test(text)) operations.add('media.audio.transcribe');
  if (mediaTypes.includes('image')) operations.add('media.image.inspect');
  if (mediaTypes.includes('image') && /这是谁|出自|出处|什么梗|认得/.test(text)) operations.add('media.image.origin');
  return [...operations];
}

/** Only explicit public media fields are retrieval material; raw arguments, shell output and secrets never enter this route. */
export function toolOperationEvidence(name: string, result: { isError?: boolean; value?: unknown; error?: unknown },
  auxiliary?: 'frames' | 'text'): OperationEvidence | undefined {
  const operation = TOOL_OPERATIONS[name];
  if (!operation) return undefined;
  const value = result.value && typeof result.value === 'object' ? result.value as Record<string, unknown> : {};
  const reverse = name === 'qqbot_reverse_image';
  const failed = result.isError === true || (reverse && value.status === 'failed');
  const error = result.error && typeof result.error === 'object' ? result.error as Record<string, unknown> : {};
  const isFrameExtract = name === 'qqbot_describe_video' && (failed ? auxiliary === 'frames'
    : value.mode === 'extract' || Array.isArray(value.extractedFrames));
  const isNativeVideo = name === 'qqbot_describe_video' && !failed && value.mode === 'native';
  const isTextOnly = name === 'qqbot_describe_video' && (failed ? auxiliary === 'text' : value.mode === 'text');
  const effectiveOperation = isFrameExtract
    ? 'media.video.frames'
    : name === 'read_media' && value.mediaKind === 'audio'
      ? 'media.audio.transcribe'
      : operation;
  const video = !failed && name === 'qqbot_describe_video' && !isFrameExtract && !isTextOnly ? videoWindow(value) : undefined;
  const partial = (reverse && value.status === 'partial') || value.partial === true || value.truncated === true || value.textTruncated === true;
  const outcome = failed ? '失败' : reverse && value.status === 'no_match' ? '无匹配' : video ? '本次区间已返回' : partial ? '部分完成' : '成功';
  const facts = [`工具:${name}`, `结果:${outcome}`];
  if (typeof value.analyzedStart === 'number' && typeof value.analyzedEnd === 'number') {
    const label = value.availableOnly ? '附件可读（非已看）' : video ? '本次区间' : '实际覆盖';
    facts.push(`${label}:${value.analyzedStart}–${value.analyzedEnd}秒`);
  }
  if (!failed && (isTextOnly || isFrameExtract)) facts.push(isTextOnly ? '仅文本，未看视频' : '仅抽查指定帧');
  const missingSpeech = !isFrameExtract && !isNativeVideo && !isTextOnly && value.transcribed === false && name === 'qqbot_describe_video'
    && !(Array.isArray(value.segments) && value.segments.length && value.segments.every(s => s?.speechStatus === 'no-audio' || s?.speechStatus === 'empty'));
  if (missingSpeech) facts.push('音轨未转写，不能据此声称已听完');
  // Error text is classified, never copied into the note query (could include URLs or credentials).
  const errorMessage = typeof error.message === 'string' ? error.message : '';
  const operations = [effectiveOperation];
  const missingKey = name === 'qqbot_transcribe' && value.incompleteReason === 'chunk_failed'
    && value.chunkError === '未配置转写凭证';
  if (missingKey || (failed && /凭证|credential|api.?key|unauthorized/i.test(errorMessage))) operations.push('credentials.resolve.missing');
  const allowed = failed || (reverse && partial) ? '' : [value.text, value.title].filter((x): x is string => typeof x === 'string').join('\n');
  const query = allowed.replace(/(?:https?:\/\/|[A-Za-z]:[\\/])\S+/g, ' ').slice(0, 4000);
  return { operations, query, media: true, incomplete: failed || partial || missingSpeech || !!(video && firstGap(video, video.usable)), facts,
    ...(video && { video }), ...(failed && !auxiliary && name === 'qqbot_describe_video' && { videoFailed: true }) };
}

/** Identity includes content revision: a corrected note can be recalled again in the same turn. */
export function noteRevisionKey(hit: { file: string; heading: string; text: string }): string {
  return `${hit.file}\0${hit.heading}\0${createHash('sha256').update(hit.text).digest('hex')}`;
}

export class RecallTurnState {
  readonly seen = new Set<string>();
  readonly events = new Set<string>();
  usedChars = 0;
  factChars = 0;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly query: string, readonly operations: readonly string[], readonly createdAt = Date.now()) {}
  serialize<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
}

/** The underlying read may finish later, but only the returned value may commit recall state. */
export async function boundedRecall<T>(work: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cutoff = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
    onAbort = () => resolve(undefined);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try { return await Promise.race([work, cutoff]); }
  finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
  }
}
