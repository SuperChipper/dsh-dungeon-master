/**
 * Bilibili 视频读取与登录客户端（仅服务于 qqbot_describe_video 与 qqbot_bili_auth）。
 *
 * - 优先使用本机已登录态（SESSDATA + buvid3），避免游客态频繁触发 -352/-412 限流与画质降级；
 * - 未登录或登录态失效（-101）时自动回退游客 cookie，公开视频与评论仍可直接读取；
 * - 凭证只落在本机 ~/.dsh/bili-read/credential.json，不写进仓库、不打日志；
 * - 仅提供只读视频元信息、直链、字幕与热门评论接口，不提供搜索或任何写操作接口。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { writeJsonAtomic } from '../shared/atomic-fs.ts';
import { biliCredentialPath } from '../shared/paths.ts';
import { isAllowedBiliHost, isShortBiliHost, parseBiliVideoInput } from './url.ts';

export const BILI_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BASE_HEADERS: Record<string, string> = {
  'user-agent': BILI_USER_AGENT,
  referer: 'https://www.bilibili.com/',
  origin: 'https://www.bilibili.com',
  accept: 'application/json, text/plain, */*',
};
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28,
  14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21,
  56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];
const GUEST_COOKIE_TTL_MS = 6 * 60 * 60 * 1000;
const WBI_TTL_MS = 60 * 60 * 1000;
const MAX_SHORT_REDIRECTS = 4;

export interface BiliCredential {
  cookie: string;
  savedAt: number;
}

/** 播放直链：durl 可能是多段（老视频按 10 分钟切），调用方按顺序下载再拼接 */
export interface BiliPlayUrl {
  quality: number;
  acceptQuality: number[];
  segments: Array<{ url: string; size: number }>;
  lengthMs: number;
}

export interface BiliVideoInfo {
  bvid: string;
  aid: number;
  cid: number;
  title: string;
  author: string;
  authorUid: number;
  pubdate: number;
  duration: number;
  description: string;
  cover: string;
  stats: { view: number; like: number; reply: number; favorite: number; coin: number; share: number };
  pages: Array<{ cid: number; page: number; part: string; duration: number }>;
}

export interface BiliComment {
  rpid: number;
  author: string;
  message: string;
  like: number;
  ctime: number;
  replyCount: number;
  pinned?: boolean;
}

export interface BiliSubtitle {
  lan: string;
  lines: number;
  text: string;
  truncated: boolean;
}

export interface BiliSubtitleRange {
  startSeconds?: number;
  endSeconds?: number;
}

export interface BiliLoginStart {
  qrcodeKey: string;
  url: string;
  expiresInSeconds: number;
}

export type BiliLoginStatus =
  | { state: 'waiting'; message: string }
  | { state: 'scanned'; message: string }
  | { state: 'expired'; message: string }
  | { state: 'success'; message: string; cookieSaved: true };

export type ResolvedBiliVideoRef =
  | { kind: 'bvid'; bvid: string; page?: number }
  | { kind: 'aid'; aid: number; page?: number };

export class BiliApiError extends Error {
  public readonly code: number;

  public constructor(code: number, message: string) {
    super(`Bilibili API ${code}: ${message}`);
    this.name = 'BiliApiError';
    this.code = code;
  }
}

export function md5(value: string): string {
  return createHash('md5').update(value).digest('hex');
}

/** WBI mixin key：从 img/sub key 按固定表取 32 位 */
export function mixinKey(imgKey: string, subKey: string): string {
  const raw = imgKey + subKey;
  return MIXIN_KEY_ENC_TAB.map((index) => raw[index] ?? '').join('').slice(0, 32);
}

/** WBI 签名，返回带 wts/w_rid 的 query string */
export function signWbi(params: Record<string, string | number>, mixin: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const all: Record<string, string | number> = { ...params, wts: nowSeconds };
  const query = Object.keys(all)
    .sort()
    .map((key) => {
      const value = String(all[key]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join('&');
  return `${query}&w_rid=${md5(query + mixin)}`;
}

function cookieFromSetCookie(headers: Headers): string | undefined {
  const setCookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  const wanted = new Map<string, string>();
  for (const line of setCookies) {
    const first = line.split(';', 1)[0] ?? '';
    const index = first.indexOf('=');
    if (index <= 0) continue;
    const name = first.slice(0, index).trim();
    if (['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'].includes(name)) {
      wanted.set(name, first.slice(index + 1).trim());
    }
  }
  if (wanted.size === 0) return undefined;
  return [...wanted.entries()].map(([key, value]) => `${key}=${value}`).join('; ');
}

export function cookieFromLoginUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const wanted = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'];
    const values = wanted
      .map((key) => [key, parsed.searchParams.get(key)])
      .filter((entry): entry is [string, string] => entry[1] !== null && entry[1] !== '');
    return values.length > 0 ? values.map(([key, value]) => `${key}=${value}`).join('; ') : undefined;
  } catch {
    return undefined;
  }
}

function withTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
}

async function readJson(response: Response): Promise<{ code?: number; message?: string; data?: unknown }> {
  const text = await response.text();
  try {
    return JSON.parse(text) as { code?: number; message?: string; data?: unknown };
  } catch {
    throw new Error(`Bilibili 返回了非 JSON（HTTP ${response.status}）：${text.slice(0, 120)}`);
  }
}

export class BiliClient {
  private guestCookie: { value: string; expiresAt: number } | undefined;
  private wbi: { mixin: string; expiresAt: number } | undefined;
  private credential: BiliCredential | undefined;

  public constructor(private readonly credentialPath: string = biliCredentialPath()) {
    this.loadCredential();
  }

  public hasCredential(): boolean {
    return this.credential !== undefined;
  }

  /** 对外提供当前有效 cookie（优先登录态 + buvid3，未登录时为游客 cookie），用于直链下载减少风控 */
  public async getRequestCookie(signal?: AbortSignal): Promise<string> {
    return this.requestCookie(true, signal);
  }

  private async requestCookie(authenticated: boolean, signal?: AbortSignal): Promise<string> {
    if (!authenticated || this.credential === undefined) {
      return this.getGuestCookie(signal);
    }
    const cred = this.credential.cookie;
    if (/\bbuvid3=/.test(cred)) return cred;
    try {
      const guest = await this.getGuestCookie(signal);
      return `${cred}; ${guest}`;
    } catch {
      signal?.throwIfAborted();
      return cred;
    }
  }

  private async getGuestCookie(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (this.guestCookie && this.guestCookie.expiresAt > Date.now()) return this.guestCookie.value;
    const response = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: BASE_HEADERS,
      signal: withTimeout(15000, signal),
    });
    const body = await readJson(response);
    const data = (body.data ?? {}) as { b_3?: string; b_4?: string };
    if (!data.b_3) throw new Error('Bilibili 游客 cookie 获取失败');
    const value = `buvid3=${data.b_3}${data.b_4 ? `; buvid4=${data.b_4}` : ''}`;
    this.guestCookie = { value, expiresAt: Date.now() + GUEST_COOKIE_TTL_MS };
    return value;
  }

  private async getWbi(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (this.wbi && this.wbi.expiresAt > Date.now()) return this.wbi.mixin;
    const cookie = await this.requestCookie(true, signal);
    const response = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      headers: { ...BASE_HEADERS, cookie },
      signal: withTimeout(15000, signal),
    });
    const body = await readJson(response);
    // 未登录时 code=-101，但 data.wbi_img 仍然有效
    const data = (body.data ?? {}) as { wbi_img?: { img_url?: string; sub_url?: string } };
    const img = data.wbi_img?.img_url?.split('/').pop()?.split('.')[0];
    const sub = data.wbi_img?.sub_url?.split('/').pop()?.split('.')[0];
    if (!img || !sub) throw new Error(`Bilibili WBI key 获取失败：${body.code ?? '?'} ${body.message ?? ''}`);
    const mixin = mixinKey(img, sub);
    this.wbi = { mixin, expiresAt: Date.now() + WBI_TTL_MS };
    return mixin;
  }

  private async getJson(
    url: string,
    options: { allowNonZero?: boolean; authenticated?: boolean; fallbackToGuestOnExpired?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ code: number; message: string; data: unknown }> {
    options.signal?.throwIfAborted();
    const useAuth = options.authenticated === true;
    const fetchOnce = async (authenticated: boolean) => {
      const cookie = await this.requestCookie(authenticated, options.signal);
      const response = await fetch(url, {
        headers: { ...BASE_HEADERS, cookie },
        signal: withTimeout(20000, options.signal),
      });
      if (response.status === 412) {
        throw new BiliApiError(-412, '请求被 B 站风控拦截（HTTP 412）');
      }
      const body = await readJson(response);
      return { code: Number(body.code ?? -1), message: String(body.message ?? 'unknown error'), data: body.data };
    };

    let result = await fetchOnce(useAuth);
    if (useAuth && this.credential !== undefined && options.fallbackToGuestOnExpired === true && result.code === -101) {
      result = await fetchOnce(false);
    }
    if (options.allowNonZero !== true && result.code !== 0) {
      throw new BiliApiError(result.code, result.message);
    }
    return result;
  }

  /** 安全解析 b23.tv / bili2233.cn 短链，逐跳校验目标域名防止 SSRF */
  public async resolveShortUrl(shortUrl: string, signal?: AbortSignal): Promise<ResolvedBiliVideoRef> {
    signal?.throwIfAborted();
    const initial = parseBiliVideoInput(shortUrl);
    if (initial === undefined) throw new Error(`不是有效的 B 站链接：${shortUrl}`);
    if (initial.kind !== 'short') return initial;

    let current = initial.url;
    for (let hop = 0; hop < MAX_SHORT_REDIRECTS; hop++) {
      signal?.throwIfAborted();
      const parsedCurrent = new URL(current);
      if (!isAllowedBiliHost(parsedCurrent.hostname)) {
        throw new Error(`B 站短链跳转到了非 B 站域名：${parsedCurrent.hostname}`);
      }
      const response = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': BILI_USER_AGENT, referer: 'https://www.bilibili.com/' },
        signal: withTimeout(15000, signal),
      });
      // Drain/cancel body to avoid open socket leaks on redirect responses
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get('location');
      if (location === null || location.trim() === '') {
        break;
      }
      const nextUrl = new URL(location, current);
      if ((nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') || !isAllowedBiliHost(nextUrl.hostname)) {
        throw new Error(`B 站短链跳转目标不被允许：${nextUrl.hostname}`);
      }
      const parsed = parseBiliVideoInput(nextUrl.toString());
      if (parsed !== undefined && parsed.kind !== 'short') {
        return parsed;
      }
      if (!isShortBiliHost(nextUrl.hostname)) {
        throw new Error(`该 B 站短链未指向视频页面：${nextUrl.origin}${nextUrl.pathname}`);
      }
      current = nextUrl.toString();
    }
    throw new Error(`无法从 B 站短链解析视频地址：${shortUrl}`);
  }

  public async video(target: string | { bvid?: string; aid?: number }, signal?: AbortSignal): Promise<BiliVideoInfo> {
    const query = typeof target === 'string'
      ? `bvid=${encodeURIComponent(target)}`
      : (target.bvid ? `bvid=${encodeURIComponent(target.bvid)}` : `aid=${encodeURIComponent(String(target.aid ?? ''))}`);
    const { data: raw } = await this.getJson(`https://api.bilibili.com/x/web-interface/view?${query}`, {
      authenticated: true,
      fallbackToGuestOnExpired: true,
      signal,
    });
    const data = (raw ?? {}) as Record<string, unknown>;
    const owner = (data.owner ?? {}) as { name?: string; mid?: number };
    const stat = (data.stat ?? {}) as Record<string, number>;
    const pages = Array.isArray(data.pages) ? data.pages : [];
    const fallbackBvid = typeof target === 'string' ? target : (target.bvid ?? '');
    return {
      bvid: String(data.bvid ?? fallbackBvid),
      aid: Number(data.aid ?? 0),
      cid: Number(data.cid ?? 0),
      title: String(data.title ?? ''),
      author: String(owner.name ?? ''),
      authorUid: Number(owner.mid ?? 0),
      pubdate: Number(data.pubdate ?? 0),
      duration: Number(data.duration ?? 0),
      description: String(data.desc ?? ''),
      cover: String(data.pic ?? ''),
      stats: {
        view: Number(stat.view ?? 0),
        like: Number(stat.like ?? 0),
        reply: Number(stat.reply ?? 0),
        favorite: Number(stat.favorite ?? 0),
        coin: Number(stat.coin ?? 0),
        share: Number(stat.share ?? 0),
      },
      pages: pages.map((page: Record<string, unknown>) => ({
        cid: Number(page.cid ?? 0),
        page: Number(page.page ?? 0),
        part: String(page.part ?? ''),
        duration: Number(page.duration ?? 0),
      })),
    };
  }

  /**
   * 取播放直链（durl 版）。
   * 已登录时自动带登录态（减少风控限流并提升清晰度上限），未登录时走游客态。
   * 拿不到 durl（付费/大会员专享、纯 DASH 或风控拦截）就明确报错，不做猜测。
   */
  public async playUrl(bvid: string, cid: number, qn = 64, signal?: AbortSignal): Promise<BiliPlayUrl> {
    const query = new URLSearchParams({
      bvid,
      cid: String(cid),
      qn: String(qn),
      fnval: '1',
      fnver: '0',
      fourk: '1',
    }).toString();
    const result = await this.getJson(`https://api.bilibili.com/x/player/playurl?${query}`, {
      allowNonZero: true,
      authenticated: true,
      fallbackToGuestOnExpired: true,
      signal,
    });
    const data = (result.data ?? null) as Record<string, unknown> | null;
    const durl = Array.isArray(data?.durl) ? (data?.durl as Array<Record<string, unknown>>) : [];
    const segments = durl
      .map((item) => ({ url: String(item.url ?? ''), size: Number(item.size ?? 0) }))
      .filter((item) => item.url !== '');
    if (segments.length === 0) {
      if (result.code === -352 || result.code === -412) {
        const hint = this.hasCredential()
          ? '（当前登录态可能已受风控或过期，可在主人/管理员私聊用 qqbot_bili_auth(action="login") 重新扫码）'
          : '（游客态触发风控，可在主人/管理员私聊用 qqbot_bili_auth(action="login") 扫码登录减少限流）';
        throw new BiliApiError(result.code, `${result.message}${hint}`);
      }
      const loginTip = this.hasCredential()
        ? ''
        : '（若非付费视频，可在主人/管理员私聊调用 qqbot_bili_auth(action="login") 登录后重试）';
      throw new Error(`${bvid} 没有可直接下载的视频流（付费/大会员专享，或接口只给了 DASH）${loginTip}`);
    }
    return {
      quality: Number(data?.quality ?? 0),
      acceptQuality: Array.isArray(data?.accept_quality) ? (data?.accept_quality as unknown[]).map(Number) : [],
      segments,
      lengthMs: Number(data?.timelength ?? 0),
    };
  }

  /** 读取视频置顶与热门评论（默认按热度排序，只读，不翻页） */
  public async comments(
    target: string | { bvid?: string; aid?: number },
    limit = 10,
    signal?: AbortSignal,
  ): Promise<BiliComment[]> {
    const aid = typeof target === 'object' && typeof target.aid === 'number' && target.aid > 0
      ? target.aid
      : (await this.video(target, signal)).aid;
    if (!aid) throw new Error('Bilibili 视频缺少 aid，无法读取评论');
    const count = Math.min(Math.max(Math.trunc(limit), 1), 30);
    const { data: raw } = await this.getJson(
      `https://api.bilibili.com/x/v2/reply?oid=${aid}&type=1&pn=1&ps=${count}&sort=2`,
      { authenticated: true, fallbackToGuestOnExpired: true, signal },
    );
    const data = (raw ?? {}) as {
      top_replies?: Array<Record<string, unknown>> | null;
      replies?: Array<Record<string, unknown>> | null;
    };
    const seen = new Set<number>();
    const out: BiliComment[] = [];
    const pushReply = (reply: Record<string, unknown>, pinned: boolean): void => {
      const rpid = Number(reply.rpid ?? 0);
      if (rpid > 0 && seen.has(rpid)) return;
      if (rpid > 0) seen.add(rpid);
      const member = (reply.member ?? {}) as { uname?: string };
      const content = (reply.content ?? {}) as { message?: string };
      const message = String(content.message ?? '').trim();
      if (!message) return;
      out.push({
        rpid,
        author: String(member.uname ?? ''),
        message,
        like: Number(reply.like ?? 0),
        ctime: Number(reply.ctime ?? 0),
        replyCount: Number(reply.rcount ?? 0),
        ...(pinned ? { pinned: true } : {}),
      });
    };
    for (const reply of data.top_replies ?? []) {
      if (out.length >= count) break;
      pushReply(reply, true);
    }
    for (const reply of data.replies ?? []) {
      if (out.length >= count) break;
      pushReply(reply, false);
    }
    return out;
  }

  public async subtitle(
    bvid: string,
    cid?: number,
    signal?: AbortSignal,
    range?: BiliSubtitleRange,
  ): Promise<BiliSubtitle | undefined> {
    const resolvedCid = cid ?? (await this.video(bvid, signal)).cid;
    if (!resolvedCid) throw new Error(`视频 ${bvid} 没有 cid`);
    const mixin = await this.getWbi(signal);
    const query = signWbi({ bvid, cid: resolvedCid }, mixin);
    const { data: raw } = await this.getJson(`https://api.bilibili.com/x/player/wbi/v2?${query}`, {
      authenticated: true,
      fallbackToGuestOnExpired: true,
      signal,
    });
    const data = (raw ?? {}) as {
      need_login_subtitle?: boolean;
      subtitle?: { subtitles?: Array<{ lan?: string; subtitle_url?: string }> };
    };
    const subtitles = data.subtitle?.subtitles ?? [];
    if (subtitles.length === 0) {
      if (data.need_login_subtitle === true && !this.hasCredential()) {
        throw new Error('这个视频的字幕需要登录 B 站：请先由主人/管理员私聊调用 qqbot_bili_auth(action="login") 扫码登录，再重试');
      }
      return undefined;
    }
    const chosen = subtitles.find((item) => (item.lan ?? '').startsWith('zh')) ?? subtitles[0]!;
    const rawUrl = chosen.subtitle_url ?? '';
    if (!rawUrl) return undefined;
    const url = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
    const response = await fetch(url, {
      headers: { ...BASE_HEADERS, cookie: await this.requestCookie(true, signal) },
      signal: withTimeout(20000, signal),
    });
    if (!response.ok) throw new Error(`字幕下载失败：HTTP ${response.status}`);
    const body = (await response.json()) as { body?: Array<{ from?: number; to?: number; content?: string }> };
    const allLines = body.body ?? [];
    const hasRange = range !== undefined && (range.startSeconds !== undefined || range.endSeconds !== undefined);
    const selectedLines = hasRange
      ? allLines.filter((line) => {
        const from = Number(line.from ?? 0);
        const to = Number(line.to ?? from);
        if (range.startSeconds !== undefined && to < range.startSeconds) return false;
        if (range.endSeconds !== undefined && from > range.endSeconds) return false;
        return true;
      })
      : allLines;
    const formatCueTime = (seconds: number): string => {
      const s = Math.max(0, Math.floor(seconds));
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const sec = s % 60;
      return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    };
    const full = selectedLines
      .map((line) => {
        const text = String(line.content ?? '').trim();
        if (!text) return '';
        if (!hasRange || !Number.isFinite(line.from)) return text;
        return `[${formatCueTime(Number(line.from))}] ${text}`;
      })
      .filter(Boolean)
      .join('\n');
    if (full === '') return undefined;
    const truncated = full.length > 12000;
    return {
      lan: String(chosen.lan ?? ''),
      lines: selectedLines.length,
      text: truncated ? `${full.slice(0, 12000)}\n…（已截断）` : full,
      truncated,
    };
  }

  /** 生成扫码登录二维码（返回 URL 和 key，由调用方画图） */
  public async loginStart(signal?: AbortSignal): Promise<BiliLoginStart> {
    const cookie = await this.getGuestCookie(signal);
    const response = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
      headers: { ...BASE_HEADERS, cookie },
      signal: withTimeout(15000, signal),
    });
    const body = await readJson(response);
    if (body.code !== 0) throw new BiliApiError(body.code ?? -1, body.message ?? '二维码生成失败');
    const data = (body.data ?? {}) as { url?: string; qrcode_key?: string };
    if (!data.url || !data.qrcode_key) throw new Error('Bilibili 没有返回二维码');
    return { qrcodeKey: data.qrcode_key, url: data.url, expiresInSeconds: 180 };
  }

  /** 轮询扫码状态；成功时保存 cookie 到本机 */
  public async loginPoll(qrcodeKey: string, signal?: AbortSignal): Promise<BiliLoginStatus> {
    const cookie = await this.getGuestCookie(signal);
    const response = await fetch(
      `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(qrcodeKey)}`,
      { headers: { ...BASE_HEADERS, cookie }, signal: withTimeout(15000, signal) },
    );
    const body = await readJson(response);
    const data = (body.data ?? {}) as { code?: number; message?: string; url?: string };
    const code = data.code ?? body.code ?? -1;
    if (code === 0) {
      const fromHeaders = cookieFromSetCookie(response.headers);
      const fromUrl = data.url ? cookieFromLoginUrl(data.url) : undefined;
      const cookieValue = fromHeaders ?? fromUrl;
      if (!cookieValue) throw new Error('扫码成功但 Bilibili 没有返回登录 cookie');
      this.saveCredential({ cookie: cookieValue, savedAt: Date.now() });
      return { state: 'success', message: 'B 站登录成功，凭证已保存到本机', cookieSaved: true };
    }
    if (code === 86090) return { state: 'scanned', message: '已扫码，等待手机确认' };
    if (code === 86038) return { state: 'expired', message: '二维码已失效，请重新调用 qqbot_bili_auth(action="login")' };
    return { state: 'waiting', message: data.message ?? '等待扫码' };
  }

  public clearCredential(): void {
    this.credential = undefined;
    if (existsSync(this.credentialPath)) rmSync(this.credentialPath, { force: true });
  }

  private loadCredential(): void {
    try {
      if (!existsSync(this.credentialPath)) return;
      const parsed = JSON.parse(readFileSync(this.credentialPath, 'utf8')) as Partial<BiliCredential>;
      if (typeof parsed.cookie === 'string' && parsed.cookie.length > 0) {
        this.credential = { cookie: parsed.cookie, savedAt: Number(parsed.savedAt ?? 0) };
      }
    } catch {
      // 损坏的凭证当作未登录，下一次扫码覆盖
    }
  }

  private saveCredential(credential: BiliCredential): void {
    this.credential = credential;
    writeJsonAtomic(this.credentialPath, credential, { indent: 2, trailingNewline: true, mode: 0o600 });
  }
}
