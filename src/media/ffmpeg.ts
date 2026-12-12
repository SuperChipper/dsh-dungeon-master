import { existsSync, readdirSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { execFileAsync } from '../shared/exec-file.ts';

/** ffmpeg 单次调用超时 */
export const FFMPEG_TIMEOUT_MS = 120_000;

/** ffmpeg / ffprobe 可执行文件 */
export interface FfmpegBins {
  ffmpeg: string;
  ffprobe: string;
}

/** 解析 ffmpeg 路径：配置为空用 PATH；配置了则 ffprobe 取同目录 */
export function resolveFfmpegBins(ffmpegPath: string): FfmpegBins {
  if (!ffmpegPath) return { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
  const ext = extname(ffmpegPath);
  return { ffmpeg: ffmpegPath, ffprobe: join(dirname(ffmpegPath), `ffprobe${ext}`) };
}

/** winget 装的 ffmpeg 常常不在 PATH 里（Gyan.FFmpeg 只解压到 Packages 目录，不建 Links）：按固定布局找 */
export function findWingetFfmpeg(localAppData: string | undefined = process.env.LOCALAPPDATA): string | undefined {
  if (!localAppData) return undefined;
  const winget = join(localAppData, 'Microsoft', 'WinGet');
  const link = join(winget, 'Links', 'ffmpeg.exe');
  if (existsSync(link)) return link;
  const packages = join(winget, 'Packages');
  const found: string[] = [];
  for (const pkg of safeReaddir(packages).filter(name => /ffmpeg/i.test(name))) {
    for (const build of safeReaddir(join(packages, pkg))) {
      const exe = join(packages, pkg, build, 'bin', 'ffmpeg.exe');
      if (existsSync(exe)) found.push(exe);
    }
  }
  return found.sort().at(-1);
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export async function checkFfmpegBins(bins: FfmpegBins): Promise<boolean> {
  try {
    await execFileAsync(bins.ffmpeg, ['-version'], { timeout: 10_000 });
    await execFileAsync(bins.ffprobe, ['-version'], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/** 找一个能跑的 ffmpeg：配置了只认配置；没配先试 PATH，再试 winget 安装目录 */
export async function locateFfmpeg(ffmpegPath: string): Promise<FfmpegBins | undefined> {
  const candidates = ffmpegPath ? [ffmpegPath] : ['', findWingetFfmpeg()].filter((p): p is string => p !== undefined);
  for (const candidate of candidates) {
    const bins = resolveFfmpegBins(candidate);
    if (await checkFfmpegBins(bins)) return bins;
  }
  return undefined;
}

/** ffprobe：时长与是否有音轨 */
export async function probeVideo(bins: FfmpegBins, path: string, signal?: AbortSignal): Promise<{ duration: number; hasAudio: boolean }> {
  const { stdout } = await execFileAsync(
    bins.ffprobe,
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', path],
    { timeout: FFMPEG_TIMEOUT_MS, signal },
  );
  const json = JSON.parse(stdout) as { format?: { duration?: string }; streams?: Array<{ codec_type?: string }> };
  const duration = Number(json.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('qqbot_describe_video: cannot read video duration');
  const hasAudio = (json.streams ?? []).some(s => s.codec_type === 'audio');
  return { duration, hasAudio };
}
