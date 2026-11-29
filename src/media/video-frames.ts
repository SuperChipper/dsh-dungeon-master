/**
 * 原片高清抽帧模块（并入 qqbot_describe_video 的 timestamps/crop 模式，不再单独注册工具）。
 */
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import type { ContentBlock, ImageBlock } from '@deepseek-ai/dsh-llm';
import { execFileAsync } from '../shared/exec-file.ts';
import { probeVideo, type FfmpegBins } from './video-tool.ts';
import type { AttachmentStoreLike } from './vision-tool.ts';

export const MAX_EXTRACTED_FRAMES_TOTAL_BYTES = 24 * 1024 * 1024;
const TIMEOUT_MS = 120_000;

export type VideoFrameAttachment = ImageBlock['attachment'];
export interface VideoFrameCrop { x: number; y: number; width: number; height: number }
export interface ExtractedVideoFrame { timestamp: number; width: number; height: number; attachment: VideoFrameAttachment }
export interface VideoFramesExtractResult { video: string; duration: number; frames: ExtractedVideoFrame[] }
interface Dimensions { width: number; height: number; rotated: boolean }

function fail(toolName: string, message: string): never {
  throw new Error(`${toolName}: ${message}`);
}

async function dimensions(bins: FfmpegBins, path: string, toolName: string, signal: AbortSignal): Promise<Dimensions> {
  signal.throwIfAborted();
  const { stdout } = await execFileAsync(bins.ffprobe, [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=width,height:stream_tags=rotate:stream_side_data=rotation', '-of', 'json', path,
  ], { timeout: TIMEOUT_MS, signal });
  signal.throwIfAborted();
  const json = JSON.parse(stdout) as { streams?: Array<{
    width?: number; height?: number; tags?: { rotate?: string };
    side_data_list?: Array<{ rotation?: number }>;
  }> };
  const stream = json.streams?.[0];
  const width = stream?.width, height = stream?.height;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width! <= 0 || height! <= 0) {
    fail(toolName, 'no readable video stream dimensions');
  }
  const rotations = [stream?.tags?.rotate, ...(stream?.side_data_list ?? []).map(item => item.rotation)]
    .filter(value => value !== undefined).map(Number);
  return { width: width!, height: height!, rotated: rotations.some(value => !Number.isFinite(value) || value % 360 !== 0) };
}

// The host store currently has no signal parameter. Stop waiting on abort and never return a cancelled save.
async function saveImage(
  attachments: AttachmentStoreLike,
  data: Uint8Array,
  name: string,
  signal: AbortSignal,
): Promise<VideoFrameAttachment> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return attachments.saveImage({ data, mediaType: 'image/jpeg', name });
    }).then(ref => {
      signal.throwIfAborted();
      resolve(ref);
    }).catch(reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function validateFrameArgs(
  timestamps: unknown,
  crop: unknown,
  toolName = 'qqbot_describe_video',
): { timestamps: number[]; crop?: VideoFrameCrop } {
  if (!Array.isArray(timestamps) || timestamps.length < 1 || timestamps.length > 6
    || timestamps.some(time => typeof time !== 'number' || !Number.isFinite(time) || time < 0)) {
    fail(toolName, 'timestamps must contain 1–6 finite nonnegative seconds');
  }
  if (crop !== undefined) {
    if (!crop || typeof crop !== 'object') fail(toolName, 'crop must be a pixel rectangle');
    const rect = crop as VideoFrameCrop;
    if (![rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger)
      || rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0) {
      fail(toolName, 'crop x/y must be nonnegative integers and width/height positive integers');
    }
  }
  return { timestamps: [...new Set(timestamps as number[])], crop: crop as VideoFrameCrop | undefined };
}

export interface ExtractVideoFramesOptions {
  bins: FfmpegBins;
  video: string;
  timestamps: number[];
  crop?: VideoFrameCrop;
  attachments: AttachmentStoreLike;
  perImageLimit: number;
  tmpRoot: string;
  signal: AbortSignal;
  toolName?: string;
  /** 当 video 是从原片中按需裁出的区间片段时，标明该片段在原片中的起始偏移（秒） */
  timestampOffset?: number;
  /** 原片总时长（秒）；用于区间片段校验与展示原片时长 */
  sourceDuration?: number;
}

export async function extractVideoFrames(options: ExtractVideoFramesOptions): Promise<VideoFramesExtractResult> {
  const { bins, video, timestamps, crop, attachments, perImageLimit, tmpRoot, signal } = options;
  const toolName = options.toolName ?? 'qqbot_describe_video';
  const offset = options.timestampOffset ?? 0;
  signal.throwIfAborted();

  if (typeof video !== 'string' || !isAbsolute(video)) fail(toolName, 'video must be an absolute local path');
  if (!Number.isFinite(perImageLimit) || perImageLimit <= 0) fail(toolName, 'vision.maxBytes must be positive');

  const info = await stat(video).catch(error => {
    signal.throwIfAborted();
    fail(toolName, `video file not found or unreadable: ${error instanceof Error ? error.message : String(error)}`);
  });
  signal.throwIfAborted();
  if (!info.isFile()) fail(toolName, 'video must be a regular file');

  const { duration: clipDuration } = await probeVideo(bins, video, signal);
  signal.throwIfAborted();
  const duration = options.sourceDuration !== undefined && options.sourceDuration > 0
    ? Math.max(options.sourceDuration, offset + clipDuration)
    : clipDuration;
  if (timestamps.some(time => time >= duration)) fail(toolName, `timestamps must be < video duration (${duration}s)`);

  const source = await dimensions(bins, video, toolName, signal);
  if (crop) {
    if (source.rotated) fail(toolName, 'crop is unsupported for rotated video; omit crop');
    if (crop.x + crop.width > source.width || crop.y + crop.height > source.height) {
      fail(toolName, `crop exceeds ${source.width}×${source.height} source bounds`);
    }
  }

  signal.throwIfAborted();
  await mkdir(tmpRoot, { recursive: true });
  signal.throwIfAborted();
  const work = await mkdtemp(join(tmpRoot, 'qqbot-video-frames-'));
  try {
    const extracted: Array<{ timestamp: number; path: string; width: number; height: number }> = [];
    let totalBytes = 0;
    for (const [index, timestamp] of timestamps.entries()) {
      signal.throwIfAborted();
      const path = join(work, `frame-${index}.jpg`);
      const filters = crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`] : [];
      // min(1, ...) preserves small source pixels and bounds portrait as well as landscape frames.
      filters.push("scale=w='max(1,trunc(iw*min(1,1920/max(iw,ih))))':h='max(1,trunc(ih*min(1,1920/max(iw,ih))))'");
      const localTs = Math.max(0, Math.min(Math.max(0, clipDuration - 0.05), timestamp - offset));
      await execFileAsync(bins.ffmpeg, [
        '-v', 'error', '-y', '-ss', String(localTs), '-i', video, '-map', '0:v:0',
        '-vf', filters.join(','), '-frames:v', '1', '-q:v', '2', path,
      ], { timeout: TIMEOUT_MS, signal });
      signal.throwIfAborted();
      const frameInfo = await stat(path);
      totalBytes += frameInfo.size;
      if (frameInfo.size > perImageLimit) fail(toolName, `frame at ${timestamp}s exceeds vision.maxBytes (${frameInfo.size} bytes)`);
      if (totalBytes > MAX_EXTRACTED_FRAMES_TOTAL_BYTES) fail(toolName, 'frames exceed the 24MiB total image budget');
      const size = await dimensions(bins, path, toolName, signal);
      extracted.push({ timestamp, path, width: size.width, height: size.height });
    }
    // Validate the whole batch's size before any persistent attachment is created.
    const frames: ExtractedVideoFrame[] = [];
    for (const frame of extracted) {
      signal.throwIfAborted();
      const data = await readFile(frame.path, { signal });
      const attachment = await saveImage(attachments, data, `${basename(video)}.${frame.timestamp}s.jpg`, signal);
      frames.push({ timestamp: frame.timestamp, width: frame.width, height: frame.height, attachment });
    }
    signal.throwIfAborted();
    return { video, duration, frames };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export function renderExtractedFrames(result: {
  duration: number;
  video?: string;
  sourceUrl?: string;
  title?: string;
  frames: readonly ExtractedVideoFrame[];
}): ContentBlock[] {
  const headerParts = [`Original video duration: ${result.duration}s. Requested offsets below are original-video seconds.`];
  if (result.title) headerParts.push(`Title: ${result.title}`);
  if (result.sourceUrl) headerParts.push(`Source: ${result.sourceUrl}`);
  if (result.video) headerParts.push(`Local path: ${result.video}`);
  const blocks: ContentBlock[] = [{ type: 'text', text: headerParts.join('\n') }];
  for (const frame of result.frames) {
    blocks.push({ type: 'text', text: `Frame at requested ${frame.timestamp}s — ${frame.width}×${frame.height}px` });
    blocks.push({ type: 'image', attachment: frame.attachment });
  }
  return blocks;
}
