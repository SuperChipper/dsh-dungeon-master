import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BiliClient, BiliVideoInfo } from '../bili/client.ts';
import { formatBiliSourceBlock, formatBiliTextBlock, prepareBiliVideo, readBiliMetadata } from './bili-video-source.ts';

const dirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bili-source-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeInfo(overrides: Partial<BiliVideoInfo> = {}): BiliVideoInfo {
  return {
    bvid: 'BV1qbn16kEFh',
    aid: 100,
    cid: 200,
    title: '示例视频标题',
    author: '示例UP主',
    authorUid: 42,
    pubdate: 1700000000,
    duration: 95,
    description: '一段视频简介',
    cover: '',
    stats: { view: 10, like: 2, reply: 1, favorite: 1, coin: 1, share: 0 },
    pages: [
      { cid: 200, page: 1, part: '第一P', duration: 95 },
      { cid: 201, page: 2, part: '第二P', duration: 60 },
    ],
    ...overrides,
  };
}

const pageReaders = [prepareBiliVideo, readBiliMetadata].map(read => [read.name, read] as const);
describe.each(pageReaders)('%s 分 P 校验', (_, read) => {
  it('显式指定的分 P 优先于短链，按分 P 时长校验起点，失败时不拉流', async () => {
    const client = {
      resolveShortUrl: vi.fn(async () => ({ kind: 'bvid', bvid: 'BV1qbn16kEFh', page: 1 })),
      video: vi.fn(async () => fakeInfo()),
      playUrl: vi.fn(),
    } as unknown as BiliClient;
    const deps = { client, logger: { info: vi.fn(), warn: vi.fn() }, mediaDir: makeDir() };
    await expect(read(deps, { input: 'https://b23.tv/abc123', page: 2, startSeconds: 60 }))
      .rejects.toThrow('超过视频总时长 (60s)');
    await expect(read(deps, { input: 'BV1qbn16kEFh', page: 3 })).rejects.toThrow('没有第 3 P');
    expect(client.playUrl).not.toHaveBeenCalled();
  });
});

describe('prepareBiliVideo', () => {
  it('下载 B 站视频并落盘缓存，后续同片复用本地缓存且按需附带字幕（不读评论）', async () => {
    const mediaDir = makeDir();
    const payload = Buffer.from('fake-mp4-binary-content');
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers.cookie).toBe('SESSDATA=ok; buvid3=b3');
      return new Response(payload, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const playUrl = vi.fn(async () => ({
      quality: 64,
      acceptQuality: [64, 32],
      segments: [{ url: 'https://upos.bilivideo.com/test.mp4', size: payload.length }],
      lengthMs: 95000,
    }));
    const subtitle = vi.fn(async () => ({ lan: 'zh-CN', lines: 2, text: '你好世界', truncated: false }));
    const client = {
      resolveShortUrl: vi.fn(async () => ({ kind: 'bvid' as const, bvid: 'BV1qbn16kEFh', page: 2 })),
      video: vi.fn(async () => fakeInfo()),
      playUrl,
      subtitle,
      getRequestCookie: vi.fn(async () => 'SESSDATA=ok; buvid3=b3'),
    } as unknown as BiliClient;
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const first = await prepareBiliVideo(
      { client, logger, mediaDir },
      { input: 'https://b23.tv/short123', includeSubtitle: true },
    );
    expect(first.cached).toBe(false);
    expect(first.pageNo).toBe(2);
    expect(first.sourceUrl).toBe('https://www.bilibili.com/video/BV1qbn16kEFh?p=2');
    expect(first.subtitle?.text).toBe('你好世界');
    expect(readFileSync(first.localPath)).toEqual(payload);
    expect(playUrl).toHaveBeenCalledWith('BV1qbn16kEFh', 201, 64, undefined);
    expect(subtitle).toHaveBeenCalledWith('BV1qbn16kEFh', 201, undefined);

    const header = formatBiliSourceBlock(first);
    expect(header).toContain('示例视频标题');
    expect(header).toContain('第二P');
    expect(header).toContain('[Subtitle (zh-CN, 2 lines)]');
    expect(header).toContain(first.localPath);

    // 二次读取（例如抽高清帧）直接复用缓存，不重下流也不拉字幕
    const second = await prepareBiliVideo(
      { client, logger, mediaDir },
      { input: 'https://www.bilibili.com/video/BV1qbn16kEFh/?p=2', includeSubtitle: false },
    );
    expect(second.cached).toBe(true);
    expect(second.localPath).toBe(first.localPath);
    expect(second.subtitle).toBeUndefined();
    expect(playUrl).toHaveBeenCalledTimes(1);
    expect(subtitle).toHaveBeenCalledTimes(1);
    expect(statSync(second.localPath).size).toBe(payload.length);
  });

  it('字幕拉取失败时静默降级，不阻断视频读取；下载超上限时中断并清理临时文件', async () => {
    const mediaDir = makeDir();
    const bigChunk = Buffer.alloc(2 * 1024 * 1024, 0x41);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(bigChunk, { status: 200 })));

    const client = {
      video: vi.fn(async () => fakeInfo()),
      playUrl: vi.fn(async () => ({
        quality: 64,
        acceptQuality: [64],
        segments: [{ url: 'https://upos.bilivideo.com/big.mp4', size: bigChunk.length }],
        lengthMs: 95000,
      })),
      subtitle: vi.fn(async () => { throw new Error('need login'); }),
      getRequestCookie: vi.fn(async () => 'buvid3=b3'),
    } as unknown as BiliClient;
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    await expect(prepareBiliVideo(
      { client, logger, mediaDir },
      { input: 'BV1qbn16kEFh', max_mb: 1, includeSubtitle: true },
    )).rejects.toThrow('上限');

    // 超限中断后不残留正式缓存文件
    const smallPayload = Buffer.from('small-ok');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(smallPayload, { status: 200 })));
    const ok = await prepareBiliVideo(
      { client, logger, mediaDir },
      { input: 'BV1qbn16kEFh', max_mb: 1, includeSubtitle: true },
    );
    expect(ok.cached).toBe(false);
    expect(ok.subtitle).toBeUndefined();
    expect(readFileSync(ok.localPath)).toEqual(smallPayload);
  });

  it('超长/超大 B 站视频优先走 HTTP Range 按需拉取目标片段并复用片段缓存，避免整片下载超时', async () => {
    const mediaDir = makeDir();
    const fetchMock = vi.fn(async () => { throw new Error('should not full-download 336MB video'); });
    vi.stubGlobal('fetch', fetchMock);

    const playUrl = vi.fn(async () => ({
      quality: 64,
      acceptQuality: [64, 16],
      segments: [{ url: 'https://upos.bilivideo.com/long.mp4', size: 336_500_000 }],
      lengthMs: 9_065_000,
    }));
    const subtitle = vi.fn(async () => ({
      lan: 'ai-zh',
      lines: 2,
      text: '[00:05] 量化巨头靠波动赚钱',
      truncated: false,
    }));
    const client = {
      video: vi.fn(async () => fakeInfo({
        bvid: 'BV1UPyEztEnH',
        duration: 9065,
        pages: [{ cid: 300, page: 1, part: 'P1', duration: 9065 }],
      })),
      playUrl,
      subtitle,
      getRequestCookie: vi.fn(async () => 'SESSDATA=ok; buvid3=b3'),
    } as unknown as BiliClient;
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const fetchRangeClip = vi.fn(async (params: { outPath: string; startSeconds: number; durationSeconds: number; headers: string }) => {
      expect(params.headers).toContain('Referer: https://www.bilibili.com/');
      expect(params.headers).toContain('Cookie: SESSDATA=ok; buvid3=b3');
      writeFileSync(params.outPath, Buffer.from(`clip-${params.startSeconds}-${params.durationSeconds}`));
    });

    const first = await prepareBiliVideo(
      { client, logger, ffmpegPath: 'ffmpeg', mediaDir, fetchRangeClip },
      { input: 'BV1UPyEztEnH', startSeconds: 0, endSeconds: 100, includeSubtitle: true },
    );
    expect(first.isClip).toBe(true);
    expect(first.clipStart).toBe(0);
    expect(first.clipEnd).toBe(100);
    expect(first.fullDuration).toBe(9065);
    expect(first.cached).toBe(false);
    expect(first.localPath).toContain('BV1UPyEztEnH-p1-q64-s0-e100.mp4');
    expect(fetchRangeClip).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(subtitle).toHaveBeenCalledWith('BV1UPyEztEnH', 300, undefined, { startSeconds: 0, endSeconds: 100 });
    expect(formatBiliSourceBlock(first)).toContain('按需拉取区间 00:00–01:40 / 全片 2:31:05');

    // 同区间二次读取直接命中片段缓存，不再触发 playUrl 或拉流
    const second = await prepareBiliVideo(
      { client, logger, ffmpegPath: 'ffmpeg', mediaDir, fetchRangeClip },
      { input: 'BV1UPyEztEnH', startSeconds: 0, endSeconds: 100, includeSubtitle: false },
    );
    expect(second.cached).toBe(true);
    expect(second.isClip).toBe(true);
    expect(second.localPath).toBe(first.localPath);
    expect(playUrl).toHaveBeenCalledTimes(1);
    expect(fetchRangeClip).toHaveBeenCalledTimes(1);

    // 未传 endSeconds 时默认封顶 300s，不会尝试整片下载 336MB
    const headOnly = await prepareBiliVideo(
      { client, logger, ffmpegPath: 'ffmpeg', mediaDir, fetchRangeClip },
      { input: 'BV1UPyEztEnH', includeSubtitle: true },
    );
    expect(headOnly.isClip).toBe(true);
    expect(headOnly.clipStart).toBe(0);
    expect(headOnly.clipEnd).toBe(300);
    expect(fetchRangeClip).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('支持按需附带热门评论（含置顶）与显式字幕提示，且评论拉取失败不阻断视频读取', async () => {
    const mediaDir = makeDir();
    const payload = Buffer.from('mp4-with-comments');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(payload, { status: 200 })));

    const comments = vi.fn(async () => [
      { rpid: 1, author: 'UP主', message: '置顶补充说明', like: 99, ctime: 1, replyCount: 3, pinned: true },
      { rpid: 2, author: '观众A', message: '太强了\n三连支持', like: 45, ctime: 2, replyCount: 0 },
    ]);
    const client = {
      video: vi.fn(async () => fakeInfo({ stats: { view: 1200, like: 88, reply: 35, favorite: 10, coin: 5, share: 2 } })),
      playUrl: vi.fn(async () => ({
        quality: 64,
        acceptQuality: [64],
        segments: [{ url: 'https://upos.bilivideo.com/ok.mp4', size: payload.length }],
        lengthMs: 95000,
      })),
      subtitle: vi.fn(async () => undefined),
      comments,
      getRequestCookie: vi.fn(async () => 'buvid3=b3'),
    } as unknown as BiliClient;
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const prepared = await prepareBiliVideo(
      { client, logger, mediaDir },
      { input: 'BV1qbn16kEFh', includeSubtitle: true, explicitSubtitle: true, includeComments: true, commentsLimit: 5 },
    );
    expect(comments).toHaveBeenCalledWith({ bvid: 'BV1qbn16kEFh', aid: 100 }, 5, undefined);
    const block = formatBiliSourceBlock(prepared);
    expect(block).toContain('[Subtitle] (该视频无可用字幕');
    expect(block).toContain('[Comments (top 2 / total 35)]');
    expect(block).toContain('1. [置顶] UP主 (👍99, 3 replies): 置顶补充说明');
    expect(block).toContain('2. 观众A (👍45): 太强了 三连支持');

    // 评论接口抛错时降级记录提示，不阻断视频本身
    comments.mockRejectedValueOnce(new Error('HTTP 412'));
    const degraded = await prepareBiliVideo(
      { client, logger, mediaDir },
      { input: 'BV1qbn16kEFh', includeSubtitle: false, includeComments: true },
    );
    expect(degraded.cached).toBe(true);
    expect(formatBiliSourceBlock(degraded)).toContain('[Comments] (评论读取失败：HTTP 412)');
  });
});

describe('readBiliMetadata', () => {
  it('纯文本模式不请求 playUrl 与下载流，按需并发读取区间字幕与热门评论', async () => {
    const playUrl = vi.fn(async () => { throw new Error('playUrl must not be called in text-only mode'); });
    const subtitle = vi.fn(async () => ({ lan: 'ai-zh', lines: 2, text: '[01:00] 关键论点', truncated: false }));
    const comments = vi.fn(async () => [
      { rpid: 9, author: '课代表', message: '省流总结来了', like: 520, ctime: 10, replyCount: 15 },
    ]);
    const client = {
      video: vi.fn(async () => fakeInfo({ stats: { view: 50000, like: 3000, reply: 210, favorite: 800, coin: 400, share: 50 } })),
      playUrl,
      subtitle,
      comments,
    } as unknown as BiliClient;
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const meta = await readBiliMetadata(
      { client, logger },
      { input: 'BV1qbn16kEFh', includeSubtitle: true, includeComments: true, commentsLimit: 8, startSeconds: 60, endSeconds: 90 },
    );
    expect(playUrl).not.toHaveBeenCalled();
    expect(subtitle).toHaveBeenCalledWith('BV1qbn16kEFh', 200, undefined, { startSeconds: 60, endSeconds: 90 });
    expect(comments).toHaveBeenCalledWith({ bvid: 'BV1qbn16kEFh', aid: 100 }, 8, undefined);

    const text = formatBiliTextBlock(meta);
    expect(text).toContain('mode=text (video/audio skipped)');
    expect(text).toContain('播放 50000 · 点赞 3000 · 评论 210');
    expect(text).toContain('[Subtitle (ai-zh, 2 lines)]');
    expect(text).toContain('[01:00] 关键论点');
    expect(text).toContain('[Comments (top 1 / total 210)]');
    expect(text).toContain('1. 课代表 (👍520, 15 replies): 省流总结来了');
  });
});
