import { createHash } from 'node:crypto';

/** Use direct user text only; quoted replies and platform card titles are not instructions. */
function directRequest(text: string): string {
  return text.replace(/【[^】]*】\s*[-—]?\s*(?:哔哩哔哩|bilibili)?(?=\s*https?:\/\/)/giu, ' ')
    .replace(/https?:\/\/[\w./?%=&#+~-]+|「[^」]*」|“[^”]*”|\x60[^\x60]*\x60/gu, ' ').trim();
}

export function wantsVideoExcerpt(text: string): boolean {
  return /(?:只|仅)(?:用|需要|要)?(?:看|听|读|分析|截取)|(?:看完|看下|看看|看一下|看)(?:这|那)?(?:开头|片头|结尾|片尾|前|后|第)\s*[零一二两三四五六七八九十百半\d]+\s*(?:分钟|分|秒|段)|(?:只|仅).{0,8}\d{1,2}:\d{2}/u.test(directRequest(text));
}

export function wantsFullVideo(text: string, hasVideo: boolean): boolean {
  const request = directRequest(text);
  const followUp = /^(?:请|给我|帮我|你|先|继续|接着|还是|把它)*(?:完整地?|全部)?看完(?:再|了再|吧|就行|不用总结|[。！!，,\s]|$)/u;
  if (!hasVideo && !/视频|这条片|这部片|全片|整部片|整条片|\bvideo\b/iu.test(request) && !followUp.test(request)) return false;
  const whole = /看完|从头(?:到尾|看到底|看到尾)|(?:完整地?|全程|全部)(?:观看|看)|看(?:一下|下)?(?:整个|整条|整部|全)(?:视频|片子?)|看到(?:最后|结尾)|\bwatch\b.{0,30}\b(?:whole|entire|full|all of|to the end|start to finish)\b/iu;
  return request.split(/[，,。；;！!\n]/u).some(raw => {
    // Resolve the subject before looking for a request: “给我看完” is not “我看完”.
    const clause = raw.trim().replace(/(?:给我|帮我|替我)/gu, '请');
    const action = whole.exec(clause);
    if (!action) return false;
    const before = clause.slice(0, action.index);
    const after = clause.slice(action.index + action[0].length);
    if (/(?:不用|不必|不需要|不要求|没必要|无需|不想|别|没|没有|能不能|有没有|已经|你是否)(?:你|再|继续|全部|都|一定要|完整|地|把.{1,12})?$|(?:do not|don't|no need to)\s*$/iu.test(before)) return false;
    if (/要不要|是否|想看就|有兴趣|感兴趣|自行决定|自己决定|看情况|随你|不一定要|不强求/u.test(before)) return false;
    if (/(?:我|他|她)(?:刚刚|刚才|刚|也|才)?$|(?:只|光|仅)(?:用|要|需要)?$/u.test(before)) return false;
    if (/^(?:了|过)?(?:吗|嘛|没|没有|[?？]|了\s*$)|^也没(?:有)?用/u.test(after)) return false;
    return !/^(?:这|那)?(?:前|后\s*\d|第|开头|结尾|片头|片尾|\d+[:秒分])/u.test(after);
  });
}

type Interval = [number, number];
export interface VideoCoverage {
  /** Canonical URL (including part number) or local path is hashed before persistence. */
  key: string;
  duration: number;
  windows: Interval[];
  usable: Interval[];
  available: Interval[];
}

function union(spans: Interval[]): Interval[] {
  const result: Interval[] = [];
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    const tail = result.at(-1);
    if (tail && start <= tail[1] + 0.05) tail[1] = Math.max(tail[1], end);
    else result.push([start, end]);
  }
  return result;
}

/** Attempted windows guide forward progress; only usable windows can close a failed interval.
 * Native client windows mean available, never evidence that a particular frame was inspected. */
export function videoWindow(value: Record<string, unknown>): VideoCoverage | undefined {
  const { duration, analyzedStart: start, analyzedEnd: end } = value;
  const source = value.sourceUrl || value.video;
  if (typeof source !== 'string' || !source || typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0
      || typeof start !== 'number' || typeof end !== 'number' || !(start >= 0 && start < end && end <= duration + 0.05)) return;
  const window: Interval = [start, Math.min(duration, end)];
  const usable: Interval[] = [];
  if (Array.isArray(value.segments) && value.segments.length) {
    for (const segment of value.segments) {
      if (segment?.visualStatus !== 'video' || !['transcribed', 'empty', 'no-audio'].includes(segment.speechStatus)) continue;
      const { start: a, end: b } = segment;
      if (typeof a === 'number' && typeof b === 'number' && a >= start && a < b && b <= end + 0.05) usable.push([a, b]);
    }
  } else if (!value.availableOnly && !value.partial && (value.mode === 'native' || value.transcribed !== false)) usable.push(window);
  return { key: createHash('sha256').update(source).digest('hex'), duration, windows: [window],
    usable: value.textTruncated ? [] : union(usable), available: value.availableOnly ? [window] : [] };
}

export function combineVideo(previous: VideoCoverage | undefined, current: VideoCoverage): VideoCoverage {
  if (!previous || previous.key !== current.key) return current;
  return { ...current, duration: Math.max(previous.duration, current.duration), available: union([...previous.available, ...current.available]),
    windows: union([...previous.windows, ...current.windows]), usable: union([...previous.usable, ...current.usable]) };
}

export function firstGap(video: VideoCoverage, spans = video.windows): Interval | undefined {
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start > cursor + 0.05) return [cursor, start];
    cursor = Math.max(cursor, end);
  }
  return cursor < video.duration - 0.05 ? [cursor, video.duration] : undefined;
}

/** Windows supplied by a client-side reader can require a model check, not another download. */
export function missingMedia(video: VideoCoverage): Interval | undefined {
  return firstGap(video, union([...video.usable, ...video.available]));
}

export function progressOf(videos: VideoCoverage[]): number {
  // Distinguish new windows and successfully repaired segments; do not count overlapping calls twice.
  const length = (ranges: Interval[]) => ranges.reduce((sum, [a, b]) => sum + (b - a), 0);
  return videos.reduce((sum, v) => sum + length(v.windows) + length(v.usable), 0);
}

export function videoHint(video: VideoCoverage, full: boolean, excerpt = false): string {
  if (excerpt && !full) return '按用户指定的片段核对即可，范围外的部分不算遗漏。';
  const gap = firstGap(video);
  if (gap) {
    const [start, end] = gap;
    const cursor = 'start_seconds=' + start + (end < video.duration ? ', end_seconds=' + end : '');
    return '原片' + video.duration + '秒，未覆盖' + start + '–' + end + '秒。'
      + (full ? '用户要求看完，请用原视频继续：' : '按用户意图和已有内容自行判断是否续看；续看参数：') + cursor;
  }
  const missed = missingMedia(video);
  if (missed) return '已到片尾，但' + missed[0] + '–' + missed[1] + '秒存在抽帧、解析或内容缺失，不能据此称完整看过。'
    + (full ? '可补查 start_seconds=' + missed[0] + ', end_seconds=' + missed[1] : '自行判断是否需要补查。');
  return firstGap(video, video.usable) ? '原片时间窗已备齐；按需附件仅表示可读，请按观看要求核实实际读取的画面与声音。' : '已覆盖原片时间范围。';
}
