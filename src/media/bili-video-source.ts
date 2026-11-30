/**
 * B 站视频源拉取与缓存模块（仅作为 qqbot_describe_video 的内部源适配器，不单独注册工具）。
 *
 * - 支持 BVID、完整 bilibili.com/video/BV... 或 av... 链接（含 ?p= 分P）、以及 b23.tv / bili2233.cn 短链；
 * - 优先使用 BiliClient 已登录态（SESSDATA + buvid3）降低风控限流并提升画质/字幕命中率；未登录自动走游客态；
 * - 短片/小片：完整下载并原子落盘至 media/video/<bvid>-p<page>-q<qn>.mp4，后续按 timestamps 抽高清帧或续看直接复用缓存；
 * - 长片/大体积片或指定子区间：通过 ffmpeg HTTP Range 按需只拉取目标时间窗（默认最多 5 分钟）并缓存为区间片段，
 *   避免动辄下载数百 MB 导致工具超时或触发体积上限。
 */
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BILI_USER_AGENT, type BiliClient, type BiliComment, type BiliSubtitle, type BiliVideoInfo } from '../bili/client.ts';
import { parseBiliVideoInput } from '../bili/url.ts';
import { execFileAsync } from '../shared/exec-file.ts';
import { MEDIA_ROOT } from './media-cleaner.ts';

const DEFAULT_MAX_MB = 200;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** 超过此体积（25 MB）或时长（10 分钟）的 B 站单段视频改走 HTTP Range 按需拉段 */
export const BILI_RANGE_CLIP_SIZE_BYTES = 25 * 1024 * 1024;
export const BILI_RANGE_CLIP_DURATION_SECONDS = 600;
/** 显式只请求子区间时，超过 10 MB 或 5 分钟即改走按需拉段 */
const EXPLICIT_SLICE_SIZE_BYTES = 10 * 1024 * 1024;
/** 未传 end_seconds 时按需拉段的单次上限（5 分钟，保证单次调用稳妥完成不超时） */
export const BILI_DEFAULT_CLIP_SECONDS = 300;
const FFMPEG_CLIP_TIMEOUT_MS = 90_000;
/** 无法按需拉段时，若已知总大小明显超出上限且 >50MB，直接快速失败而不空耗下载时间 */
const FAIL_FAST_MIN_KNOWN_BYTES = 50 * 1024 * 1024;

export interface BiliRangeClipParams {
  ffmpegPath: string;
  url: string;
  headers: string;
  startSeconds: number;
  durationSeconds: number;
  outPath: string;
  signal?: AbortSignal;
}

export interface BiliVideoSourceDeps {
  client: BiliClient;
  logger: { info(message: string): void; warn(message: string): void; debug?(message: string): void };
  /** 多段 durl 拼接与长片 HTTP Range 按需拉段用；没给就只能下整片 */
  ffmpegPath?: string;
  /** 下载目录覆写（默认 MEDIA_ROOT/video，主要供测试隔离） */
  mediaDir?: string;
  /** 仅测试注入：覆盖 ffmpeg HTTP Range 拉段实现 */
  fetchRangeClip?: (params: BiliRangeClipParams) => Promise<void>;
}

export interface BiliVideoSourceArgs {
  input: string;
  page?: number;
  quality?: number;
  max_mb?: number;
  /** 仅在理解视频模式下尝试顺带拉取 B 站字幕；抽高清帧模式跳过 */
  includeSubtitle?: boolean;
  /** 调用方是否显式要求读取字幕（显式要求时，无字幕或需登录会给出可见提示而非静默省略） */
  explicitSubtitle?: boolean;
  /** 是否顺带拉取 B 站热门评论（默认 false） */
  includeComments?: boolean;
  /** 拉取热评条数上限（1–30，默认 10） */
  commentsLimit?: number;
  /** 请求起始秒数（长片/大体积片会按需只拉取对应区间） */
  startSeconds?: number;
  /** 请求结束秒数（开区间） */
  endSeconds?: number;
  /** 按需拉段时的单次最大时长（默认 300s） */
  maxClipSeconds?: number;
  /** 允许在有 ffmpeg 且满足条件时按需拉段（默认 true） */
  allowRangeClip?: boolean;
}

export interface BiliTextReadArgs {
  input: string;
  page?: number;
  includeSubtitle?: boolean;
  includeComments?: boolean;
  commentsLimit?: number;
  startSeconds?: number;
  endSeconds?: number;
}

export interface PreparedBiliText {
  sourceUrl: string;
  info: BiliVideoInfo;
  pageNo: number;
  pageTitle: string;
  fullDuration: number;
  subtitle?: BiliSubtitle;
  subtitleNote?: string;
  comments?: BiliComment[];
  commentsNote?: string;
}

export interface PreparedBiliVideo {
  localPath: string;
  sourceUrl: string;
  info: BiliVideoInfo;
  pageNo: number;
  pageTitle: string;
  quality: number;
  bytes: number;
  cached: boolean;
  subtitle?: BiliSubtitle;
  subtitleNote?: string;
  comments?: BiliComment[];
  commentsNote?: string;
  /** 本分 P 原片总时长（秒） */
  fullDuration: number;
  /** 当只拉取了局部区间片段而非整片时为 true */
  isClip?: boolean;
  /** 局部片段在原片中的起始秒数 */
  clipStart?: number;
  /** 局部片段在原片中的结束秒数 */
  clipEnd?: number;
}

function qualityLabel(qn: number): string {
  const table: Record<number, string> = { 16: '360P', 32: '480P', 64: '720P', 74: '720P60', 80: '1080P', 112: '1080P+' };
  return table[qn] ?? `${qn}`;
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function mmss(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

function withTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
}

function buildFfmpegHttpHeaders(cookie: string | undefined): string {
  const lines = [
    'Referer: https://www.bilibili.com/',
    `User-Agent: ${BILI_USER_AGENT}`,
    ...(cookie ? [`Cookie: ${cookie}`] : []),
  ];
  return `${lines.join('\r\n')}\r\n`;
}

/** 通过 ffmpeg HTTP Range 只拉取指定时间窗（无重编码 stream copy，几秒拉出几 MB） */
async function defaultFetchRangeClip(params: BiliRangeClipParams): Promise<void> {
  await execFileAsync(
    params.ffmpegPath,
    [
      '-v', 'error', '-y',
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '2',
      '-headers', params.headers,
      '-ss', String(params.startSeconds),
      '-t', String(params.durationSeconds),
      '-i', params.url,
      '-c', 'copy',
      '-avoid_negative_ts', 'make_zero',
      '-movflags', '+faststart',
      params.outPath,
    ],
    { timeout: FFMPEG_CLIP_TIMEOUT_MS, signal: params.signal },
  );
}

/** 流式写盘，超上限立刻中断，避免 4K 视频把磁盘吃满 */
async function downloadSegment(
  url: string,
  outPath: string,
  capBytes: number,
  cookie: string | undefined,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  const headers: Record<string, string> = {
    referer: 'https://www.bilibili.com/',
    'user-agent': BILI_USER_AGENT,
    ...(cookie ? { cookie } : {}),
  };
  const response = await fetch(url, {
    headers,
    signal: withTimeout(180_000, signal),
  });
  signal?.throwIfAborted();
  if (!response.ok || response.body === null) throw new Error(`下载视频直链失败：HTTP ${response.status}`);
  let written = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.length;
      if (written > capBytes) {
        callback(new Error(`视频超过 ${mb(capBytes)} 上限，已中断`));
        return;
      }
      callback(null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body as unknown as Parameters<typeof Readable.fromWeb>[0]),
    counter,
    createWriteStream(outPath),
    ...(signal !== undefined ? [{ signal }] : []),
  );
  return written;
}

/** 解析 B 站输入（支持 BVID/URL/b23短链），短片整片缓存，长片/大体积片按需 Range 拉段，并按需附带字幕 */
export async function prepareBiliVideo(
  deps: BiliVideoSourceDeps,
  args: BiliVideoSourceArgs,
  signal?: AbortSignal,
): Promise<PreparedBiliVideo> {
  signal?.throwIfAborted();
  const { client, logger } = deps;
  const parsed = parseBiliVideoInput(args.input);
  if (parsed === undefined) {
    throw new Error(`qqbot_describe_video: 不是有效的 B 站视频链接或 BV 号：${args.input}`);
  }
  const resolved = parsed.kind === 'short' ? await client.resolveShortUrl(parsed.url, signal) : parsed;
  signal?.throwIfAborted();

  const pageNo = Math.max(1, Math.trunc(args.page ?? resolved.page ?? 1));
  const qn = Math.trunc(args.quality ?? 64);
  const capBytes = Math.max(1, args.max_mb ?? DEFAULT_MAX_MB) * 1024 * 1024;

  const info = await client.video(
    resolved.kind === 'bvid' ? { bvid: resolved.bvid } : { aid: resolved.aid },
    signal,
  );
  signal?.throwIfAborted();

  const page = info.pages.find((item) => item.page === pageNo) ?? info.pages[pageNo - 1];
  const cid = page?.cid ?? (pageNo === 1 ? info.cid : 0);
  if (!cid) throw new Error(`qqbot_describe_video: ${info.bvid} 没有第 ${pageNo} P`);

  const fullDuration = (page?.duration && page.duration > 0) ? page.duration : info.duration;
  if (args.startSeconds !== undefined && fullDuration > 0 && args.startSeconds >= fullDuration) {
    throw new Error(`qqbot_describe_video: start_seconds (${args.startSeconds}s) 超过视频总时长 (${fullDuration}s)`);
  }

  const dir = deps.mediaDir ?? join(MEDIA_ROOT, 'video');
  await mkdir(dir, { recursive: true });
  const fullTarget = join(dir, `${info.bvid}-p${pageNo}-q${qn}.mp4`);

  const allowRangeClip = args.allowRangeClip !== false && deps.ffmpegPath !== undefined;
  const clipMaxSeconds = Math.max(1, Math.trunc(args.maxClipSeconds ?? BILI_DEFAULT_CLIP_SECONDS));
  const clipStart = Math.max(0, args.startSeconds ?? 0);
  const requestedEnd = fullDuration > 0
    ? Math.min(fullDuration, args.endSeconds ?? fullDuration)
    : args.endSeconds;
  const clipEnd = requestedEnd !== undefined
    ? Math.min(requestedEnd, clipStart + clipMaxSeconds)
    : clipStart + clipMaxSeconds;
  const clipDuration = Math.max(1, clipEnd - clipStart);
  const clipTarget = join(dir, `${info.bvid}-p${pageNo}-q${qn}-s${Math.floor(clipStart)}-e${Math.ceil(clipEnd)}.mp4`);

  const hasExplicitSlice = (args.startSeconds !== undefined && args.startSeconds > 0)
    || (args.endSeconds !== undefined && fullDuration > 0 && args.endSeconds < fullDuration * 0.85);
  const isLongDuration = fullDuration > BILI_RANGE_CLIP_DURATION_SECONDS;

  let target = fullTarget;
  let bytes = 0;
  let actualQuality = qn;
  let cached = false;
  let isClip = false;

  const existingFull = await stat(fullTarget).catch(() => null);
  if (existingFull?.isFile() && existingFull.size > 0 && Date.now() - existingFull.mtimeMs < CACHE_TTL_MS) {
    bytes = existingFull.size;
    cached = true;
    logger.info(`im-qqbot: 复用本地缓存 B 站视频 ${info.bvid} p${pageNo} (${mb(bytes)}) -> ${fullTarget}`);
  } else if (allowRangeClip && (isLongDuration || hasExplicitSlice)) {
    const existingClip = await stat(clipTarget).catch(() => null);
    if (existingClip?.isFile() && existingClip.size > 0 && Date.now() - existingClip.mtimeMs < CACHE_TTL_MS) {
      target = clipTarget;
      bytes = existingClip.size;
      cached = true;
      isClip = true;
      logger.info(
        `im-qqbot: 复用本地缓存 B 站片段 ${info.bvid} p${pageNo} [${mmss(clipStart)}–${mmss(clipEnd)}] (${mb(bytes)}) -> ${clipTarget}`,
      );
    }
  }

  if (!cached) {
    const play = await client.playUrl(info.bvid, cid, qn, signal);
    signal?.throwIfAborted();
    actualQuality = play.quality || qn;
    const cookie = await client.getRequestCookie(signal).catch(() => undefined);
    const knownTotalBytes = play.segments.reduce(
      (sum, segment) => sum + (Number.isFinite(segment.size) && segment.size > 0 ? segment.size : 0),
      0,
    );

    const shouldRangeClip = allowRangeClip
      && play.segments.length === 1
      && (
        isLongDuration
        || knownTotalBytes > BILI_RANGE_CLIP_SIZE_BYTES
        || knownTotalBytes > capBytes
        || (hasExplicitSlice && (knownTotalBytes > EXPLICIT_SLICE_SIZE_BYTES || fullDuration > BILI_DEFAULT_CLIP_SECONDS))
      );

    let clipSucceeded = false;
    if (shouldRangeClip) {
      const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const tmpClip = `${clipTarget}.${stamp}.tmp.mp4`;
      const clipFetcher = deps.fetchRangeClip ?? defaultFetchRangeClip;
      try {
        await clipFetcher({
          ffmpegPath: deps.ffmpegPath!,
          url: play.segments[0]!.url,
          headers: buildFfmpegHttpHeaders(cookie),
          startSeconds: clipStart,
          durationSeconds: clipDuration,
          outPath: tmpClip,
          signal,
        });
        signal?.throwIfAborted();
        const clipStat = await stat(tmpClip);
        if (clipStat.size <= 0) throw new Error('ffmpeg 按需拉段输出为空文件');
        if (clipStat.size > capBytes) {
          throw new Error(`区间片段 ${mb(clipStat.size)} 超过 ${mb(capBytes)} 上限`);
        }
        await rename(tmpClip, clipTarget);
        target = clipTarget;
        bytes = clipStat.size;
        isClip = true;
        clipSucceeded = true;
        logger.info(
          `im-qqbot: B 站视频按需拉取片段 ${info.bvid} p${pageNo} [${mmss(clipStart)}–${mmss(clipEnd)} / ${mmss(fullDuration)}] (${qualityLabel(actualQuality)}, ${mb(bytes)}) -> ${clipTarget}`,
        );
      } catch (err) {
        await rm(tmpClip, { force: true }).catch(() => {});
        if (signal?.aborted) throw err;
        const reason = err instanceof Error ? err.message : String(err);
        if (knownTotalBytes > capBytes) {
          throw new Error(
            `qqbot_describe_video: 按需拉取 B 站视频区间 [${mmss(clipStart)}–${mmss(clipEnd)}] 失败（${reason}），且整片约 ${mb(knownTotalBytes)} 超过 ${mb(capBytes)} 上限`,
          );
        }
        logger.warn(`im-qqbot: B 站按需拉段失败，回退整片下载 (${info.bvid}): ${reason}`);
      }
    }

    if (!clipSucceeded) {
      if (knownTotalBytes > capBytes && knownTotalBytes > FAIL_FAST_MIN_KNOWN_BYTES) {
        throw new Error(
          `qqbot_describe_video: B 站视频整片约 ${mb(knownTotalBytes)} 超过 ${mb(capBytes)} 上限，`
          + '请传 start_seconds/end_seconds 分段读取、降低 quality（如 16/32）或调大 max_mb',
        );
      }
      const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const tmpTarget = `${fullTarget}.${stamp}.tmp`;
      const parts: string[] = [];
      const listFile = `${tmpTarget}.concat.txt`;

      try {
        if (play.segments.length === 1) {
          bytes = await downloadSegment(play.segments[0]!.url, tmpTarget, capBytes, cookie, signal);
        } else {
          if (deps.ffmpegPath === undefined) {
            throw new Error(`这个视频被切成 ${play.segments.length} 段，需要 ffmpeg 拼接，但本机没找到 ffmpeg`);
          }
          let downloaded = 0;
          for (const [index, segment] of play.segments.entries()) {
            signal?.throwIfAborted();
            const part = `${tmpTarget}.part${index}`;
            parts.push(part);
            downloaded += await downloadSegment(segment.url, part, capBytes - downloaded, cookie, signal);
          }
          await writeFile(listFile, parts.map((part) => `file '${part.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
          await execFileAsync(
            deps.ffmpegPath,
            ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', tmpTarget],
            { signal },
          );
          bytes = (await stat(tmpTarget)).size;
        }
        signal?.throwIfAborted();
        await rename(tmpTarget, fullTarget);
        target = fullTarget;
        logger.info(`im-qqbot: B 站视频已下载 ${info.bvid} p${pageNo} (${qualityLabel(actualQuality)}, ${mb(bytes)}) -> ${fullTarget}`);
      } catch (err) {
        await rm(tmpTarget, { force: true }).catch(() => {});
        throw err;
      } finally {
        await rm(listFile, { force: true }).catch(() => {});
        await Promise.all(parts.map((part) => rm(part, { force: true }).catch(() => {})));
      }
    }
  }

  const subRange = isClip
    ? { startSeconds: clipStart, endSeconds: clipEnd }
    : (args.startSeconds !== undefined || args.endSeconds !== undefined
      ? { startSeconds: args.startSeconds, endSeconds: args.endSeconds }
      : undefined);

  const { subtitle, subtitleNote, comments, commentsNote } = await fetchBiliExtras(
    client,
    logger,
    info,
    cid,
    {
      includeSubtitle: args.includeSubtitle === true,
      explicitSubtitle: args.explicitSubtitle === true,
      includeComments: args.includeComments === true,
      commentsLimit: args.commentsLimit,
      subRange,
    },
    signal,
  );

  const sourceUrl = `https://www.bilibili.com/video/${info.bvid}${pageNo > 1 ? `?p=${pageNo}` : ''}`;
  return {
    localPath: target,
    sourceUrl,
    info,
    pageNo,
    pageTitle: page?.part ?? '',
    quality: actualQuality,
    bytes,
    cached,
    fullDuration,
    ...(isClip ? { isClip: true, clipStart, clipEnd } : {}),
    ...(subtitle !== undefined ? { subtitle } : {}),
    ...(subtitleNote !== undefined ? { subtitleNote } : {}),
    ...(comments !== undefined ? { comments } : {}),
    ...(commentsNote !== undefined ? { commentsNote } : {}),
  };
}

async function fetchBiliExtras(
  client: BiliClient,
  logger: BiliVideoSourceDeps['logger'],
  info: BiliVideoInfo,
  cid: number,
  options: {
    includeSubtitle: boolean;
    explicitSubtitle: boolean;
    includeComments: boolean;
    commentsLimit?: number;
    subRange?: { startSeconds?: number; endSeconds?: number };
  },
  signal?: AbortSignal,
): Promise<{
  subtitle?: BiliSubtitle;
  subtitleNote?: string;
  comments?: BiliComment[];
  commentsNote?: string;
}> {
  let subtitle: BiliSubtitle | undefined;
  let subtitleNote: string | undefined;
  let comments: BiliComment[] | undefined;
  let commentsNote: string | undefined;

  const subTask = (async () => {
    if (!options.includeSubtitle || typeof client.subtitle !== 'function') return;
    try {
      subtitle = options.subRange === undefined
        ? await client.subtitle(info.bvid, cid, signal)
        : await client.subtitle(info.bvid, cid, signal, options.subRange);
      if (subtitle === undefined && options.explicitSubtitle) {
        subtitleNote = options.subRange !== undefined
          ? '该时间区间内无可用字幕'
          : '该视频无可用字幕（可能未上传字幕，或需要登录后才可读）';
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      logger.debug?.(`im-qqbot: B 站字幕读取跳过 (${info.bvid}): ${reason}`);
      if (options.explicitSubtitle) {
        subtitleNote = `字幕读取失败：${reason}`;
      }
    }
  })();

  const commentsTask = (async () => {
    if (!options.includeComments) return;
    if (typeof client.comments !== 'function') {
      commentsNote = '当前客户端不支持读取评论';
      return;
    }
    try {
      const limit = options.commentsLimit ?? 10;
      const list = await client.comments({ bvid: info.bvid, aid: info.aid }, limit, signal);
      if (list.length > 0) {
        comments = list;
      } else {
        commentsNote = '暂无评论（或评论区已关闭）';
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn(`im-qqbot: B 站评论读取失败 (${info.bvid}): ${reason}`);
      commentsNote = `评论读取失败：${reason}`;
    }
  })();

  await Promise.all([subTask, commentsTask]);
  return { subtitle, subtitleNote, comments, commentsNote };
}

/** 轻量文本模式：只读取 B 站视频元信息以及请求的字幕/热评，不拉取播放直链也不下载视频 */
export async function readBiliMetadata(
  deps: Pick<BiliVideoSourceDeps, 'client' | 'logger'>,
  args: BiliTextReadArgs,
  signal?: AbortSignal,
): Promise<PreparedBiliText> {
  signal?.throwIfAborted();
  const { client, logger } = deps;
  const parsed = parseBiliVideoInput(args.input);
  if (parsed === undefined) {
    throw new Error(`qqbot_describe_video: 不是有效的 B 站视频链接或 BV 号：${args.input}`);
  }
  const resolved = parsed.kind === 'short' ? await client.resolveShortUrl(parsed.url, signal) : parsed;
  signal?.throwIfAborted();

  const pageNo = Math.max(1, Math.trunc(args.page ?? resolved.page ?? 1));
  const info = await client.video(
    resolved.kind === 'bvid' ? { bvid: resolved.bvid } : { aid: resolved.aid },
    signal,
  );
  signal?.throwIfAborted();

  const page = info.pages.find((item) => item.page === pageNo) ?? info.pages[pageNo - 1];
  const cid = page?.cid ?? (pageNo === 1 ? info.cid : 0);
  if (!cid) throw new Error(`qqbot_describe_video: ${info.bvid} 没有第 ${pageNo} P`);

  const fullDuration = (page?.duration && page.duration > 0) ? page.duration : info.duration;
  if (args.startSeconds !== undefined && fullDuration > 0 && args.startSeconds >= fullDuration) {
    throw new Error(`qqbot_describe_video: start_seconds (${args.startSeconds}s) 超过视频总时长 (${fullDuration}s)`);
  }

  const subRange = args.startSeconds !== undefined || args.endSeconds !== undefined
    ? { startSeconds: args.startSeconds, endSeconds: args.endSeconds }
    : undefined;

  const { subtitle, subtitleNote, comments, commentsNote } = await fetchBiliExtras(
    client,
    logger,
    info,
    cid,
    {
      includeSubtitle: args.includeSubtitle === true,
      explicitSubtitle: args.includeSubtitle === true,
      includeComments: args.includeComments === true,
      commentsLimit: args.commentsLimit,
      subRange,
    },
    signal,
  );

  const sourceUrl = `https://www.bilibili.com/video/${info.bvid}${pageNo > 1 ? `?p=${pageNo}` : ''}`;
  return {
    sourceUrl,
    info,
    pageNo,
    pageTitle: page?.part ?? '',
    fullDuration,
    ...(subtitle !== undefined ? { subtitle } : {}),
    ...(subtitleNote !== undefined ? { subtitleNote } : {}),
    ...(comments !== undefined ? { comments } : {}),
    ...(commentsNote !== undefined ? { commentsNote } : {}),
  };
}

function appendBiliSubtitleAndComments(
  lines: string[],
  data: {
    info: BiliVideoInfo;
    subtitle?: BiliSubtitle;
    subtitleNote?: string;
    comments?: BiliComment[];
    commentsNote?: string;
  },
): void {
  const { info, subtitle, subtitleNote, comments, commentsNote } = data;
  if (subtitle !== undefined) {
    lines.push(`[Subtitle (${subtitle.lan || 'unknown'}, ${subtitle.lines} lines${subtitle.truncated ? ', truncated' : ''})]\n${subtitle.text}`);
  } else if (subtitleNote !== undefined) {
    lines.push(`[Subtitle] (${subtitleNote})`);
  }
  if (comments !== undefined && comments.length > 0) {
    const totalTag = info.stats.reply > 0 ? ` / total ${info.stats.reply}` : '';
    const formatted = comments.map((item, idx) => {
      const pinTag = item.pinned ? '[置顶] ' : '';
      const replyTag = item.replyCount > 0 ? `, ${item.replyCount} replies` : '';
      const clean = truncate(item.message.replace(/\s+/g, ' ').trim(), 500);
      return `${idx + 1}. ${pinTag}${item.author || '匿名'} (👍${item.like}${replyTag}): ${clean}`;
    });
    lines.push(`[Comments (top ${comments.length}${totalTag})]\n${formatted.join('\n')}`);
  } else if (commentsNote !== undefined) {
    lines.push(`[Comments] (${commentsNote})`);
  }
}

/** 构造附在视频理解结果顶部的 B 站来源摘要（含可选字幕与热评） */
export function formatBiliSourceBlock(prepared: PreparedBiliVideo): string {
  const { info, pageNo, pageTitle, quality, bytes, cached, sourceUrl, localPath, fullDuration, isClip, clipStart, clipEnd } = prepared;
  const pageSuffix = info.pages.length > 1
    ? `；分P：P${pageNo}/${info.pages.length}${pageTitle ? ` ${pageTitle}` : ''}`
    : '';
  const desc = info.description.replace(/\s+/g, ' ').trim();
  const totalSec = fullDuration > 0 ? fullDuration : info.duration;
  const localLine = isClip
    ? `[Local] path=${localPath}（按需拉取区间 ${mmss(clipStart ?? 0)}–${mmss(clipEnd ?? totalSec)} / 全片 ${mmss(totalSec)}，${qualityLabel(quality)}，${mb(bytes)}${cached ? '，命中本地缓存' : ''}；查看其它时段或对其它时间点抽高清帧请继续传 B 站链接/BV 号并指定 start_seconds/end_seconds 或 timestamps）`
    : `[Local] path=${localPath}（${qualityLabel(quality)}，${mb(bytes)}，时长 ${mmss(totalSec)}${cached ? '，命中本地缓存' : ''}；后续抽高清帧或续看可直接传此路径）`;
  const lines = [
    `[Bilibili] 标题：${info.title}；UP主：${info.author}；链接：${sourceUrl}${pageSuffix}`,
    localLine,
  ];
  if (desc !== '') {
    lines.push(`[Description] ${truncate(desc, 400)}`);
  }
  appendBiliSubtitleAndComments(lines, prepared);
  return lines.join('\n');
}

/** 构造 skip_video=true 纯文本模式的 B 站元信息、字幕与热评输出 */
export function formatBiliTextBlock(meta: PreparedBiliText): string {
  const { info, pageNo, pageTitle, sourceUrl, fullDuration } = meta;
  const pageSuffix = info.pages.length > 1
    ? `；分P：P${pageNo}/${info.pages.length}${pageTitle ? ` ${pageTitle}` : ''}`
    : '';
  const desc = info.description.replace(/\s+/g, ' ').trim();
  const totalSec = fullDuration > 0 ? fullDuration : info.duration;
  const statParts: string[] = [];
  if (info.stats.view > 0) statParts.push(`播放 ${info.stats.view}`);
  if (info.stats.like > 0) statParts.push(`点赞 ${info.stats.like}`);
  if (info.stats.reply > 0) statParts.push(`评论 ${info.stats.reply}`);
  const statLine = `[Metadata] mode=text (video/audio skipped); duration=${mmss(totalSec)}${statParts.length > 0 ? `; ${statParts.join(' · ')}` : ''}`;
  const lines = [
    `[Bilibili] 标题：${info.title}；UP主：${info.author}；链接：${sourceUrl}${pageSuffix}`,
    statLine,
  ];
  if (desc !== '') {
    lines.push(`[Description] ${truncate(desc, 600)}`);
  }
  appendBiliSubtitleAndComments(lines, meta);
  return lines.join('\n');
}
