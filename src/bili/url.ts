/**
 * Pure Bilibili video identifier & URL parser (shared by tool-guard and qqbot_describe_video).
 *
 * Strictly rejects local paths (absolute paths, drive-letter paths, relative dot/tilde paths)
 * so downloaded files containing BV IDs in their filename (e.g. `media/video/BV...-p1.mp4`)
 * are never mistaken for Bilibili links.
 */
import { isAbsolute } from 'node:path';

export type ParsedBiliVideoInput =
  | { kind: 'bvid'; bvid: string; page?: number }
  | { kind: 'aid'; aid: number; page?: number }
  | { kind: 'short'; url: string };

const BVID_EXACT_RE = /^(BV[0-9A-Za-z]{10})$/;
const VIDEO_BVID_PATH_RE = /\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/;
const VIDEO_AID_PATH_RE = /\/video\/av(\d+)(?:\/|$)/i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const BARE_BILI_HOST_RE = /^(?:(?:www\.|m\.)?bilibili\.com|b23\.tv|bili2233\.cn)(?:\/|\?|$)/i;

const SHORT_HOSTS = new Set(['b23.tv', 'bili2233.cn']);

export function isAllowedBiliHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'bilibili.com' || host.endsWith('.bilibili.com') || SHORT_HOSTS.has(host);
}

export function isShortBiliHost(hostname: string): boolean {
  return SHORT_HOSTS.has(hostname.toLowerCase());
}

function parsePositivePage(raw: string | null): number | undefined {
  if (raw === null || !/^\d+$/.test(raw)) return undefined;
  const page = Number(raw);
  return Number.isSafeInteger(page) && page >= 1 ? page : undefined;
}

/**
 * Parse a Bilibili BVID, video URL, or b23.tv / bili2233.cn short link.
 * Returns `undefined` for local file paths and non-Bilibili inputs.
 */
export function parseBiliVideoInput(raw: string): ParsedBiliVideoInput | undefined {
  const s = raw.trim();
  if (s === '') return undefined;

  // Local paths must never be classified as Bilibili inputs.
  if (isAbsolute(s) || WINDOWS_DRIVE_RE.test(s) || s.startsWith('.') || s.startsWith('~') || s.includes('\\')) {
    return undefined;
  }

  const exact = BVID_EXACT_RE.exec(s);
  if (exact) {
    return { kind: 'bvid', bvid: exact[1]! };
  }

  let urlText = s;
  if (BARE_BILI_HOST_RE.test(s)) {
    urlText = `https://${s}`;
  } else if (!/^https?:\/\//i.test(s)) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(urlText);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;

  const host = parsed.hostname.toLowerCase();
  if (isShortBiliHost(host)) {
    // Reject bare root without a short code path
    if (parsed.pathname === '' || parsed.pathname === '/') return undefined;
    return { kind: 'short', url: parsed.toString() };
  }

  if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
    const page = parsePositivePage(parsed.searchParams.get('p'));
    const bvMatch = VIDEO_BVID_PATH_RE.exec(parsed.pathname);
    if (bvMatch) {
      return { kind: 'bvid', bvid: bvMatch[1]!, ...(page !== undefined ? { page } : {}) };
    }
    const avMatch = VIDEO_AID_PATH_RE.exec(parsed.pathname);
    if (avMatch) {
      const aid = Number(avMatch[1]);
      if (Number.isSafeInteger(aid) && aid > 0) {
        return { kind: 'aid', aid, ...(page !== undefined ? { page } : {}) };
      }
    }
  }

  return undefined;
}

/** Whether the raw string is a recognized Bilibili video URL / short link / BVID (not a local path). */
export function isBiliVideoInput(raw: string): boolean {
  return parseBiliVideoInput(raw) !== undefined;
}
