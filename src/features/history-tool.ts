/**
 * qqbot_history_search — 查群/私聊的历史聊天记录（JSONL 归档，只读）。
 *
 * 为什么需要它：归档每条消息都写了，但平时只有「被 @ 时回灌最近 historyLimit 条」
 * 这一条读取路径，等于写得多、读得少。这个工具把归档变成可检索的档案：
 * 关键词 + 时间范围 + 发言人，想不起某件事时主动查一次。
 *
 * 只读。普通 QQ 消息限本会话，主人私聊和可信本地交互可检索群归档。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { existsSync, readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { Logger } from '../types.ts';
import type { DshAgent, DshAgentRegistry, SessionManager } from '../session/index.ts';
import { getHostService, tryReadSessionEvents } from '../host-adapter/index.ts';
import { isOwnerUserSource } from './learn-inbox.ts';
import { senderAliasesPath } from '../shared/paths.ts';
import { isBotMemoryEntry, listMemoryChats, readAllGroupMessages, readDirectMessages } from './group-memory.ts';

export const HISTORY_SEARCH_TOOL_NAME = 'qqbot_history_search';

const DESCRIPTION =
  'Search archived group history or the current private chat, including earlier sessions. '
  + 'Read-only. Use it when you half-remember something said earlier: a repo name, a promise, a running joke, '
  + 'who said what. Filters: keywords (all must appear), optional regex, sender name/id substring, date range, chat. '
  + 'QQ searches are scoped to the current chat. Owner DMs and local owner prompts can search other groups. '
  + 'Private history is always limited to the current DM. Wildcard search covers groups only. '
  + 'Returns matched messages oldest-first with timestamps.';

/** 单条命中里保留的正文字符数，避免一次把整段聊天拉进上下文 */
const SNIPPET_CHARS = 200;
const MAX_LIMIT = 200;
const MAX_PATTERN = 256;
const MAX_REGEX_CHARS = 16 * 1024 * 1024;

// Only fixed module code runs. Patterns and prefiltered message bodies are data, never source.
// One disposable worker per search keeps regex backtracking off the QQ gateway thread.
const MATCHER = new URL('data:text/javascript,' + encodeURIComponent(`
  import { parentPort, workerData } from 'node:worker_threads';
  const re = new RegExp(workerData.pattern, 'iu');
  const positions = Int32Array.from(workerData.messages, text => re.exec(text)?.index ?? -1);
  parentPort.postMessage(positions, [positions.buffer]);
`));

async function matchOffsets(pattern: string, hits: HistoryHit[]): Promise<Int32Array> {
  const worker = new Worker(MATCHER, {
    workerData: { pattern, messages: hits.map(h => h.text) }, execArgv: [],
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Int32Array>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('qqbot_history_search: 正则匹配超时，请简化表达式或缩小时间范围。')), 1000);
      worker.once('message', resolve);
      const fail = () => reject(new Error('qqbot_history_search: 正则匹配未完成，请简化表达式。'));
      worker.once('error', fail);
      worker.once('exit', fail);
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

function snippet(text: string, index: number): string {
  if (text.length <= SNIPPET_CHARS) return text;
  const start = Math.max(0, Math.min(index - 48, text.length - SNIPPET_CHARS));
  const end = start + SNIPPET_CHARS;
  return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}

interface ToolsRegistryLike {
  register(definition: unknown): unknown;
}

interface SearchArgs {
  query?: string;
  regex?: string;
  chat?: string;
  sender?: string;
  since?: string;
  until?: string;
  limit?: number;
}

interface HistoryHit {
  chat: string;
  time: string;
  sender: string;
  text: string;
}

interface SearchOutput {
  chat: string;
  count: number;
  truncated: boolean;
  message: string;
}

/** 'YYYY-MM-DD' / 'YYYY-MM-DD HH:mm' → 毫秒；无时区按本地时间算 */
function parseTime(raw: string, endOfDay: boolean): number | undefined {
  const trimmed = raw.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(trimmed);
  if (m === null) return undefined;
  const [, y, mo, d, hh, mm] = m;
  const dt = new Date(
    Number(y), Number(mo) - 1, Number(d),
    hh === undefined ? (endOfDay ? 23 : 0) : Number(hh),
    hh === undefined ? (endOfDay ? 59 : 0) : Number(mm),
    hh === undefined && endOfDay ? 59 : 0,
  );
  return Number.isNaN(dt.getTime()) ? undefined : dt.getTime();
}

function renderHits(args: SearchArgs, hits: HistoryHit[], chat: string, truncated: boolean): string {
  const filter = [
    args.query !== undefined ? `关键词「${args.query}」` : '',
    args.regex !== undefined ? `正则「${args.regex}」` : '',
    args.sender !== undefined ? `发言人「${args.sender}」` : '',
    args.since !== undefined ? `起 ${args.since}` : '',
    args.until !== undefined ? `止 ${args.until}` : '',
  ].filter(Boolean).join('、');
  const head = hits.length === 0
    ? `没有找到符合条件的聊天记录（${filter || '无条件'}，范围 ${chat}）。`
    : `找到 ${hits.length} 条（${filter || '全量'}，范围 ${chat}）${truncated ? '，已截断到上限' : ''}：`;
  if (hits.length === 0) return head;
  const body = hits.map((h, i) => `${i + 1}. [${h.time}] ${h.sender}：${h.text}`).join('\n');
  return `${head}\n${body}`;
}

/** 归档里的时间字段有两种写法：早期的 `ts`、现在的 `timestamp`，两个都得认 */
interface RawEntry {
  senderId?: string;
  senderName?: string;
  role?: 'assistant';
  content?: string;
  timestamp?: number | string;
  ts?: number | string;
}

function entryTime(entry: RawEntry): number {
  const raw = entry.timestamp ?? entry.ts;
  return typeof raw === 'number' ? raw : Number(raw);
}

/**
 * 别名（U3）→ openid。归档里存的是原始 openid，模型看到的是 #U3 这种短别名，
 * 不查这张表就没法按别名检索。
 */
function aliasMap(appId: string, chat: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const p = senderAliasesPath(appId, chat);
    if (!existsSync(p)) return map;
    const raw = JSON.parse(readFileSync(p, 'utf8')) as { aliases?: Record<string, string> };
    for (const [alias, openid] of Object.entries(raw.aliases ?? {})) {
      if (typeof openid === 'string' && openid.length > 0) map.set(alias.toUpperCase(), openid);
    }
  } catch {
    /* 别名表坏了就退化成按名字/原始 id 匹配 */
  }
  return map;
}

/** A registered root Agent and a live owner RPC distinguish Web/Desktop from an unbound QQ child or a timer. */
function trustedTurn(agent: DshAgent, local: boolean): boolean {
  const events = tryReadSessionEvents<{ type: string; data?: { source?: { kind?: string; rpcId?: string } } }>(agent.session);
  if (!events) return false;
  let human = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === 'turn/end') return false;
    if (event.type === 'turn/start') return human;
    if (event.type !== 'user/message' || event.data?.source?.kind !== 'user') continue;
    const source = event.data.source;
    if (!isOwnerUserSource(source)) return false;
    if (local && !(typeof source.rpcId === 'string' && source.rpcId.trim())) return false;
    human = true;
  }
  return false;
}

function historyScope(ctx: Context, manager: SessionManager, agent: DshAgent | undefined,
  owner: string, wanted: string | undefined): { direct: string } | { group: string } | undefined {
  const session = agent?.session;
  const header = session?.header;
  if (!agent || !session?.id || !header || header.parentSession !== undefined || (header.delegationDepth ?? 0) !== 0) return;
  if (getHostService<DshAgentRegistry>(ctx, 'agents')?.get(session.id) !== agent) return;
  const record = manager.findByAgent(agent);
  if (!record) {
    // An active or retired QQ id alone cannot attest a local call.
    if (manager.findBySessionId(session.id) || !trustedTurn(agent, true)) return;
    return { group: wanted || '*' };
  }
  const { peerId, scope } = record;
  if (record.agent !== agent || record.sessionId !== session.id || !peerId || peerId === '*') return;
  if (!trustedTurn(agent, false)) return;
  if (!wanted || wanted === peerId) {
    if (scope === 'c2c') return { direct: peerId };
    if (scope === 'group') return { group: peerId };
    return;
  }
  if (scope === 'c2c' && owner && peerId === owner) return { group: wanted };
}

export function registerHistorySearchTool(
  ctx: Context,
  appId: string,
  manager: SessionManager,
  logger: Logger,
  options: { ownerOpenid?: string } = {},
): void {
  const tools = ctx.get('tools') as ToolsRegistryLike | undefined;
  if (!tools?.register) {
    logger.warn('im-qqbot: tools 服务不可用，qqbot_history_search 工具未注册');
    return;
  }

  tools.register({
    name: HISTORY_SEARCH_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords; every whitespace-separated term must appear in the message (case-insensitive).',
        },
        regex: {
          type: 'string', minLength: 1, maxLength: MAX_PATTERN,
          description: 'Optional JavaScript pattern on the whole message (iu, no / delimiters), e.g. (博士|PhD).*申请. AND with query and other filters.',
        },
        chat: {
          type: 'string',
          description: 'Omit for the current chat. Only owner DMs or local owner prompts can select another group or * (all groups).',
        },
        sender: { type: 'string', description: 'Sender name or id substring, e.g. "薯条", "U3", or "bot".' },
        since: { type: 'string', description: 'Inclusive start: "YYYY-MM-DD" or "YYYY-MM-DD HH:mm" (local time).' },
        until: { type: 'string', description: 'Inclusive end, same format; a bare date covers the whole day.' },
        limit: { type: 'integer', description: `Max messages to return (1-${MAX_LIMIT}, default 20). Newest matches win.` },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          chat: { type: 'string' },
          count: { type: 'integer' },
          truncated: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['chat', 'count', 'truncated', 'message'],
        additionalProperties: false,
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => {
        const v = value as SearchOutput;
        return [{ type: 'text', text: v.message }];
      },
    },
    async execute(args: unknown, exec: { agent?: unknown }): Promise<SearchOutput> {
      const a = (args ?? {}) as SearchArgs;
      const limit = typeof a.limit === 'number' && Number.isFinite(a.limit)
        ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(a.limit)))
        : 20;

      const pattern = a.regex;
      if (pattern !== undefined) {
        if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > MAX_PATTERN) {
          throw new Error('qqbot_history_search: 正则表达式须非空且不超过 ' + MAX_PATTERN + ' 个字符。');
        }
        try { new RegExp(pattern, 'iu'); }
        catch { throw new Error('qqbot_history_search: 正则表达式语法无效，请检查括号、字符组和转义。'); }
      }
      if (a.chat !== undefined && typeof a.chat !== 'string') throw new Error('qqbot_history_search: chat 须为字符串。');
      const scopeAccess = historyScope(ctx, manager, exec.agent as DshAgent | undefined,
        options.ownerOpenid?.trim() ?? '', a.chat?.trim());
      if (!scopeAccess) {
        return { chat: '(无)', count: 0, truncated: false, message: '当前会话无权检索该范围的归档。' };
      }
      // Resolve access before listing files, reading aliases or creating the regex worker.
      const directPeer = 'direct' in scopeAccess ? scopeAccess.direct : undefined;
      const chats = 'direct' in scopeAccess ? [scopeAccess.direct]
        : scopeAccess.group === '*' ? listMemoryChats(appId) : [scopeAccess.group];
      if (chats.length === 0) {
        return { chat: '(无)', count: 0, truncated: false, message: '还没有任何聊天归档。' };
      }

      const terms = (a.query ?? '').toLowerCase().split(/\s+/).filter((t) => t.length > 0);
      const sender = a.sender?.trim().toLowerCase();
      const from = a.since !== undefined ? parseTime(a.since, false) : undefined;
      const to = a.until !== undefined ? parseTime(a.until, true) : undefined;
      if (a.since !== undefined && from === undefined) throw new Error('qqbot_history_search: `since` 要写成 YYYY-MM-DD');
      if (a.until !== undefined && to === undefined) throw new Error('qqbot_history_search: `until` 要写成 YYYY-MM-DD');

      const hits: HistoryHit[] = [];
      let chars = 0;
      for (const chat of chats) {
        // sender 写成 U3 / #u3 时先翻成 openid，再按 openid 精确匹配
        const aliases = !directPeer && sender !== undefined ? aliasMap(appId, chat) : undefined;
        const aliasKey = sender !== undefined ? sender.replace(/^#/, '').toUpperCase() : undefined;
        const aliasOpenid = aliasKey !== undefined ? aliases?.get(aliasKey) : undefined;
        const entries = directPeer ? readDirectMessages(appId, directPeer) : readAllGroupMessages(appId, chat);
        for (const entry of entries as RawEntry[]) {
          const ts = entryTime(entry);
          if (!Number.isFinite(ts)) continue;
          if (from !== undefined && ts < from) continue;
          if (to !== undefined && ts > to) continue;
          const content = entry.content ?? '';
          if (terms.length > 0) {
            const haystack = content.toLowerCase();
            if (!terms.every((t) => haystack.includes(t))) continue;
          }
          const isBot = isBotMemoryEntry(entry);
          if (sender !== undefined) {
            if (aliasOpenid !== undefined) {
              if ((entry.senderId ?? '').toUpperCase() !== aliasOpenid.toUpperCase()) continue;
            } else {
              const who = `${entry.senderName ?? ''} ${entry.senderId ?? ''}${isBot ? ' bot assistant 自己 你自己' : ''}`.toLowerCase();
              if (!who.includes(sender)) continue;
            }
          }
          if (pattern !== undefined && (chars += content.length) > MAX_REGEX_CHARS) {
            throw new Error('qqbot_history_search: 正则搜索范围过大，请加时间、关键词或发言人过滤。');
          }
          const trimmedName = entry.senderName?.trim();
          const botDisplay = trimmedName && trimmedName.toLowerCase() !== 'bot'
            ? `${trimmedName}(bot)`
            : 'bot';
          hits.push({
            chat,
            time: new Date(ts).toISOString().replace('T', ' ').slice(0, 16),
            sender: isBot ? botDisplay : (entry.senderName ?? entry.senderId ?? '(未知)'),
            text: content,
          });
        }
      }

      const offsets = pattern !== undefined && hits.length ? await matchOffsets(pattern, hits) : undefined;
      const kept: HistoryHit[] = [];
      let total = 0;
      for (let i = hits.length - 1; i >= 0; i--) {
        const offset = offsets?.[i] ?? 0;
        if (offset < 0) continue;
        total++;
        if (kept.length >= limit) continue;
        const hit = hits[i]!;
        kept.push({ ...hit, text: snippet(hit.text, offset) });
      }
      kept.reverse();
      const truncated = total > limit;
      const scope = chats.length === 1 ? chats[0]! : `${chats.length} 个会话`;
      logger.info(`qqbot_history_search: scope=${directPeer ? 'c2c' : 'group'} terms=${terms.length} hits=${total}/${limit}`);
      return {
        chat: scope,
        count: kept.length,
        truncated,
        message: renderHits(a, kept, scope, truncated),
      };
    },
  });

  logger.info('im-qqbot: qqbot_history_search 工具已注册');
}
