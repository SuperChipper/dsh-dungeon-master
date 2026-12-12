import { isAbsolute } from 'node:path';
import { parseBiliVideoInput } from '../bili/url.ts';
import type { BiliTextReadArgs, BiliVideoSourceArgs } from './bili-video-source.ts';
import { validateFrameArgs, type VideoFrameCrop } from './video-frames.ts';

/** qqbot_describe_video 的合法参数 */
interface DescribeVideoArgs {
  video: string;
  prompt?: string;
  start_seconds?: number;
  end_seconds?: number;
  page?: number;
  quality?: number;
  max_mb?: number;
  include_subtitle?: boolean;
  include_comments?: boolean;
  comments_limit?: number;
  skip_video?: boolean;
  timestamps?: number[];
  crop?: VideoFrameCrop;
}

export const DESCRIBE_VIDEO_TOOL_NAME = 'qqbot_describe_video';

export type FrameRequest = { mode: 'frames'; source: string | BiliVideoSourceArgs } & ReturnType<typeof validateFrameArgs>;
export type AnalysisRequest = {
  mode: 'analyze';
  source: string | BiliVideoSourceArgs;
  startSeconds?: number;
  endSeconds?: number;
  prompt?: string;
};
type VideoRequest = FrameRequest | AnalysisRequest | { mode: 'text'; source: BiliTextReadArgs };

function fail(message: string): never {
  throw new Error(`${DESCRIBE_VIDEO_TOOL_NAME}: ${message}`);
}

/** 在访问文件或网络之前确定唯一的读取模式。字符串来源只表示本地绝对路径。 */
export function parseVideoRequest(args: unknown): VideoRequest {
  if (!args || typeof args !== 'object') fail('arguments must be an object');
  const {
    video, prompt, page, quality, max_mb, timestamps, crop,
    start_seconds: startSeconds, end_seconds: endSeconds, skip_video,
    include_comments, comments_limit: commentsLimit, include_subtitle,
  } = args as DescribeVideoArgs;
  if (typeof video !== 'string' || !video.trim()) fail('`video` must be a non-empty local path or Bilibili URL/BVID');
  const input = video.trim();
  const includeComments = include_comments === true || (include_comments === undefined && commentsLimit !== undefined);
  if (commentsLimit !== undefined && (!Number.isInteger(commentsLimit) || commentsLimit < 1 || commentsLimit > 30)) {
    fail('comments_limit must be an integer between 1 and 30');
  }

  const bili = parseBiliVideoInput(input) !== undefined;
  const source = bili ? { input, page, quality, max_mb } : input;
  if (timestamps !== undefined) {
    if (skip_video === true) fail('skip_video cannot be combined with timestamps');
    if (startSeconds !== undefined || endSeconds !== undefined) fail('start_seconds/end_seconds cannot be combined with timestamps');
    if (includeComments || include_subtitle !== undefined) fail('include_comments/comments_limit/include_subtitle cannot be combined with timestamps');
    const frames = validateFrameArgs(timestamps, crop, DESCRIBE_VIDEO_TOOL_NAME);
    if (!bili) requireAbsolutePath(input);
    return { mode: 'frames', source, ...frames };
  }
  if (crop !== undefined) fail('crop requires timestamps');
  if (skip_video === true && !bili) fail('skip_video is only supported for Bilibili URLs/BVIDs');
  if (startSeconds !== undefined && (!Number.isFinite(startSeconds) || startSeconds < 0)) fail('start_seconds must be a non-negative number');
  if (endSeconds !== undefined && (!Number.isFinite(endSeconds) || endSeconds <= (startSeconds ?? 0))) {
    fail('end_seconds must be greater than start_seconds');
  }

  const extras = { includeComments, commentsLimit, startSeconds, endSeconds };
  if (skip_video === true) {
    return { mode: 'text', source: { input, page, ...extras, includeSubtitle: include_subtitle ?? !includeComments } };
  }

  if (typeof source === 'string') {
    if (includeComments || include_subtitle === true) fail('include_comments/comments_limit/include_subtitle are only supported for Bilibili URLs/BVIDs');
    requireAbsolutePath(source);
    return { mode: 'analyze', source, prompt, startSeconds, endSeconds };
  }
  return {
    mode: 'analyze', prompt, startSeconds, endSeconds,
    source: { ...source, ...extras, includeSubtitle: include_subtitle ?? true, explicitSubtitle: include_subtitle === true },
  };
}

function requireAbsolutePath(path: string): void {
  if (!isAbsolute(path)) fail('`video` must be an absolute local path or a Bilibili video URL / BVID');
}
