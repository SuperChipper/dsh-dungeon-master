/**
 * 持久化群记忆（借鉴 dsh-pet：把群聊沉淀到磁盘 JSONL，重启后可回灌长期上下文）
 * 路径：~/.dsh/qqbot-memory/<appId>-<groupId>.jsonl
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { SELF_SENDER_ID } from '../transport/self-sent.ts';
import { writeJsonAtomic } from '../shared/atomic-fs.ts';
import {
  directMemoryPath,
  groupMemoryCursorPath,
  groupMemoryPath,
  qqbotMemoryDir,
  sanitizeStorageKey,
} from '../shared/paths.ts';
import { DEFAULT_PERSONA_NAME } from './persona-store.ts';
import type { ChatScope, RawAttachment } from '../types.ts';

/** 群消息里的图片（只存 QQ 下发的 URL，真正用到时再下载） */
export interface GroupMemoryImage {
  url: string;
  filename?: string;
}

/** 群文件仅存下载所需的字段；不持久化本地路径或整条 SDK 事件。 */
export type GroupMemoryFile = Pick<RawAttachment, 'url' | 'filename' | 'size' | 'content_type'>;

export interface GroupMemoryEntry {
  messageId: string;
  senderId: string;
  senderName?: string;
  /** 仅 bot 自己发的出站消息带该字段；群友入站消息省略，兼容历史记录 */
  role?: 'assistant';
  content: string;
  timestamp: number;
  /** 图片附件；旧记录没有该字段 */
  images?: GroupMemoryImage[];
  files?: GroupMemoryFile[];
}

export interface ReadGroupMessagesOptions {
  /** 是否包含 bot 自己的发言（默认 true） */
  includeSelf?: boolean;
  /** 过滤旧归档中的命令等条目，先过滤再截取历史条数。 */
  includeEntry?: (entry: GroupMemoryEntry) => boolean;
}

export interface BotGroupMessageInput {
  content: string;
  senderName?: string;
  result?: unknown;
  messageId?: string;
  timestamp?: number;
}

export interface BotPersonaNameSource {
  current?(peerId: string, scope?: 'c2c' | 'group'): { name: string; names: readonly string[] } | undefined;
  defaultPersona?(scope?: 'c2c' | 'group'): { name: string; names: readonly string[] } | undefined;
}

let botMessageSeq = 0;

/** 这条归档记录是不是 bot 自己发的 */
export function isBotMemoryEntry(entry: { senderId?: string; role?: string }): boolean {
  return entry.senderId === SELF_SENDER_ID || entry.role === 'assistant';
}

/** 从 QQ 发送响应里提取可用的消息 ID（优先 message id，其次 ref_idx，都没有就兜底生成） */
export function extractSentMessageId(result: unknown, now: number = Date.now()): string {
  const r = result as {
    id?: unknown;
    ext_info?: { ref_idx?: unknown };
    message?: { id?: unknown; ext_info?: { ref_idx?: unknown } };
  } | undefined;
  for (const candidate of [
    r?.id,
    r?.message?.id,
    r?.ext_info?.ref_idx,
    r?.message?.ext_info?.ref_idx,
  ]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate.trim();
    }
  }
  botMessageSeq += 1;
  return `bot-${now}-${botMessageSeq}`;
}

/** 解析 bot 在某个群当前显示的称呼（非默认人设名 > 配置别名 > 默认人设别名 > 'bot'） */
export function resolveBotSenderName(
  peerId: string,
  configuredNames: readonly string[] | undefined,
  personaStore?: BotPersonaNameSource,
  scope: ChatScope = 'group',
): string {
  const firstTrimmed = (values: readonly string[] | undefined): string | undefined =>
    values?.map((v) => v.trim()).find((v) => v !== '');

  const current = personaStore?.current?.(peerId, scope);
  if (current !== undefined) {
    const display = current.name.trim();
    if (display !== '' && display !== DEFAULT_PERSONA_NAME) return display;
    const alias = firstTrimmed(current.names);
    if (alias !== undefined) return alias;
  }

  const configured = (configuredNames ?? [])
    .flatMap((name) => name.split(/[;；,，、\s]+/))
    .map((name) => name.trim())
    .find((name) => name !== '');
  if (configured !== undefined) return configured;

  const fallback = personaStore?.defaultPersona?.(scope);
  if (fallback !== undefined) {
    const alias = firstTrimmed(fallback.names);
    if (alias !== undefined) return alias;
    const display = fallback.name.trim();
    if (display !== '' && display !== DEFAULT_PERSONA_NAME) return display;
  }

  return 'bot';
}

interface GroupMemoryCacheEntry {
  size: number;
  mtimeMs: number;
  ino: number;
  entries: GroupMemoryEntry[];
}

const MAX_CACHED_GROUPS = 64;
const memoryCache = new Map<string, GroupMemoryCacheEntry>();

function touchCache(path: string, entry: GroupMemoryCacheEntry): void {
  memoryCache.delete(path);
  memoryCache.set(path, entry);
  while (memoryCache.size > MAX_CACHED_GROUPS) {
    const oldest = memoryCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }
}

/** 清空群记忆内存缓存（供测试隔离） */
export function clearGroupMemoryCache(): void {
  memoryCache.clear();
}

/** 追加一条群消息到持久化记忆（JSONL，写失败静默不阻断消息处理） */
export function appendGroupMessage(appId: string, groupId: string, entry: GroupMemoryEntry): void {
  appendMemory(groupMemoryPath(appId, groupId), entry);
}

/** 私聊只保留正文和附件占位，不落下载链接或 SDK 事件。 */
export function appendDirectMessage(appId: string, peerId: string, entry: GroupMemoryEntry): void {
  if (!appId || !peerId || !entry.content.trim()) return;
  const { messageId, senderId, senderName, role, content, timestamp } = entry;
  appendMemory(directMemoryPath(appId, peerId), { messageId, senderId, senderName, role, content, timestamp });
}

function appendMemory(p: string, entry: GroupMemoryEntry): void {
  try {
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    const line = `${JSON.stringify(entry)}\n`;
    appendFileSync(p, line, { encoding: 'utf8', mode: 0o600 });
    const cached = memoryCache.get(p);
    if (cached !== undefined) {
      try {
        const st = statSync(p);
        if (st.ino === cached.ino && st.size === cached.size + Buffer.byteLength(line, 'utf8')) {
          cached.entries.push(entry);
          cached.size = st.size;
          cached.mtimeMs = st.mtimeMs;
          touchCache(p, cached);
        } else {
          memoryCache.delete(p);
        }
      } catch {
        memoryCache.delete(p);
      }
    }
  } catch {
    /* ignore */
  }
}

/** 追加 bot 自己发出的一条群消息到持久化记忆（空白正文不落盘） */
export function appendBotGroupMessage(
  appId: string,
  groupId: string,
  input: BotGroupMessageInput,
): GroupMemoryEntry | undefined {
  return appendBotMessage(appId, 'group', groupId, input);
}

export function appendBotMessage(
  appId: string, scope: ChatScope, peerId: string, input: BotGroupMessageInput,
): GroupMemoryEntry | undefined {
  const content = input.content.trim();
  if (!peerId || content === '') return undefined;
  const timestamp = input.timestamp ?? Date.now();
  const explicitId = input.messageId?.trim();
  const messageId = explicitId !== undefined && explicitId !== ''
    ? explicitId
    : extractSentMessageId(input.result, timestamp);
  const senderName = input.senderName?.trim();
  const entry: GroupMemoryEntry = {
    messageId,
    senderId: SELF_SENDER_ID,
    ...(senderName !== undefined && senderName !== '' ? { senderName } : {}),
    role: 'assistant',
    content,
    timestamp,
  };
  if (scope === 'c2c') appendDirectMessage(appId, peerId, entry);
  else appendGroupMessage(appId, peerId, entry);
  return entry;
}

/** 读取全部群记忆（带基于 stat 校验的内存缓存，坏行跳过，读失败返回空） */
export function readAllGroupMessages(appId: string, groupId: string): GroupMemoryEntry[] {
  return readMemory(groupMemoryPath(appId, groupId));
}

export function readDirectMessages(appId: string, peerId: string, strict = false): GroupMemoryEntry[] {
  return appId && peerId ? readMemory(directMemoryPath(appId, peerId), strict) : [];
}

function readMemory(p: string, strict = false): GroupMemoryEntry[] {
  try {
    if (!strict && !existsSync(p)) {
      memoryCache.delete(p);
      return [];
    }
    const st = statSync(p);
    const cached = memoryCache.get(p);
    if (cached !== undefined && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.ino === st.ino) {
      touchCache(p, cached);
      return [...cached.entries];
    }
    const entries: GroupMemoryEntry[] = [];
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const e = JSON.parse(t) as GroupMemoryEntry;
        if (e) entries.push(e);
      } catch {
        /* 跳过坏行 */
      }
    }
    touchCache(p, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, entries });
    return [...entries];
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [];
  }
}

export type ExcludeMessageIds = string | readonly string[] | ReadonlySet<string>;

function toExcludeSet(exclude: ExcludeMessageIds | undefined): ReadonlySet<string> | undefined {
  if (exclude === undefined) return undefined;
  if (typeof exclude === 'string') return exclude ? new Set([exclude]) : undefined;
  if (exclude instanceof Set) return exclude.size > 0 ? exclude : undefined;
  const set = new Set<string>();
  for (const id of exclude) {
    if (id) set.add(id);
  }
  return set.size > 0 ? set : undefined;
}

/** 读取最近 limit 条群记忆，排除指定 messageId（当前或本批合并消息），按时间正序返回 */
export function readRecentGroupMessages(
  appId: string,
  groupId: string,
  limit: number,
  excludeMessageId?: ExcludeMessageIds,
  options?: ReadGroupMessagesOptions,
): GroupMemoryEntry[] {
  return readGroupMessagesAfter(appId, groupId, limit, undefined, excludeMessageId, options);
}

/**
 * 读取 afterMessageId 之后的群记忆（最多 limit 条，按时间正序，排除当前或本批已合并的消息）。
 * afterMessageId 缺省或在记忆里找不到时，退回最近 limit 条。
 */
export function readGroupMessagesAfter(
  appId: string,
  groupId: string,
  limit: number,
  afterMessageId: string | undefined,
  excludeMessageId?: ExcludeMessageIds,
  options?: ReadGroupMessagesOptions,
): GroupMemoryEntry[] {
  const all = readAllGroupMessages(appId, groupId);
  const cut = afterMessageId === undefined ? -1 : all.findIndex((e) => e.messageId === afterMessageId);
  const since = cut >= 0 ? all.slice(cut + 1) : all;
  const includeSelf = options?.includeSelf ?? true;
  const excluded = toExcludeSet(excludeMessageId);
  return since
    .filter((e) => !(excluded?.has(e.messageId) ?? false)
      && (includeSelf || !isBotMemoryEntry(e)) && (options?.includeEntry?.(e) ?? true))
    .slice(-Math.max(0, limit));
}

/**
 * 从候选 messageId 集合中返回群记忆里最晚落盘的那一条（保证历史游标始终单调推进到本轮实际看过的最高水位）。
 */
export function latestGroupMessageId(
  appId: string,
  groupId: string,
  candidateIds: Iterable<string>,
): string | undefined {
  const candidates = new Set<string>();
  for (const id of candidateIds) {
    if (id) candidates.add(id);
  }
  if (candidates.size === 0) return undefined;
  const all = readAllGroupMessages(appId, groupId);
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const id = all[i]!.messageId;
    if (candidates.has(id)) return id;
  }
  return undefined;
}

/**
 * 群历史游标：某个会话上次注入群历史时，已经覆盖到的消息。
 * 绑定 sessionId——换了新会话（/new、重建）时游标失效，重新注入完整的最近 N 条。
 */
export interface GroupHistoryCursor {
  sessionId: string;
  messageId: string;
}

/** 读取群历史游标（不存在或损坏返回 undefined） */
export function readHistoryCursor(appId: string, groupId: string): GroupHistoryCursor | undefined {
  try {
    const p = groupMemoryCursorPath(appId, groupId);
    if (!existsSync(p)) return undefined;
    const c = JSON.parse(readFileSync(p, 'utf8')) as Partial<GroupHistoryCursor>;
    return typeof c.sessionId === 'string' && typeof c.messageId === 'string'
      ? { sessionId: c.sessionId, messageId: c.messageId }
      : undefined;
  } catch {
    return undefined;
  }
}

/** 写入群历史游标（原子落盘，失败静默：最坏情况是下次多注入几条重复历史） */
export function writeHistoryCursor(appId: string, groupId: string, cursor: GroupHistoryCursor): void {
  try {
    writeJsonAtomic(groupMemoryCursorPath(appId, groupId), cursor);
  } catch {
    /* ignore */
  }
}

/** 只列出群归档。不得递归遍历私聊分区。 */
export function listMemoryChats(appId: string): string[] {
  try {
    const dir = qqbotMemoryDir();
    if (!existsSync(dir)) return [];
    const prefix = `${sanitizeStorageKey(appId)}-`;
    return readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && f.endsWith('.jsonl'))
      .map((f) => f.slice(prefix.length, -'.jsonl'.length));
  } catch {
    return [];
  }
}
