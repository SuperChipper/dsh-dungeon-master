/** 群文件走群记忆与现有媒体下载器，不枚举 QQ 客户端的下载目录。 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig, MediaConfig } from '../config.ts';
import type { SessionManager } from '../session/session-manager.ts';
import { readRecentGroupMessages, type GroupMemoryEntry, type GroupMemoryFile } from '../features/group-memory.ts';
import type { SenderLabeler } from '../features/message-format.ts';
import type { Logger, RawAttachment } from '../types.ts';
import { classifyContentType, DEFAULT_MAX_MB, downloadMediaAttachments, formatSize, sanitizeFilename } from '../transport/attachment.ts';

const MAX_HISTORY_FILES = 4;
const CACHE_LIMIT = 200;
const localPaths = new Map<string, string>();

export function collectGroupFiles(attachments: readonly RawAttachment[]): GroupMemoryFile[] {
  return attachments.filter(a => classifyContentType(a.content_type) === 'file').map(a => ({
    filename: sanitizeFilename(a.filename || 'attachment'),
    url: a.url || '',
    size: a.size || 0,
    content_type: a.content_type || 'file',
  }));
}

interface HistoryFileRequest {
  appId: string;
  groupId: string;
  limit: number;
  text: string;
  exclude: string[];
  fresh: readonly GroupMemoryEntry[];
  label: SenderLabeler;
  media: MediaConfig;
  logger: Logger;
  signal: AbortSignal;
}

// 单说「上面」可能在聊图；单说「文件」也可能在问使用方法。
const fileWord = /文件(?!夹)|文档|附件|材料|压缩包|表格|报告|论文|课件|简历|资料|\b(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z)\b/i;
const referenceWord = /上面|上边|楼上|前面|刚才|刚发|刚刚|之前|最近|这[个份几些批]|那[个份几些批]/;
const actionWord = /读|看|分析|审|解压|提取|下载|打开|总结|整理|处理|打分|翻译|对比|检查|修改/;
const missingFile = '[近期群文件] 本群最近消息中没有找到对应附件，请让发送者引用文件并 @ 或重发，不要搜索个人下载目录。';

type DownloadRequest = Pick<HistoryFileRequest, 'appId' | 'groupId' | 'media' | 'logger' | 'signal'>;

async function resolveFile(file: GroupMemoryFile, req: DownloadRequest): Promise<string> {
  if (!req.media.enabled) return '媒体下载已关闭';
  if (!file.url) return 'QQ 未提供下载链接';
  const maxBytes = (req.media.maxMB ?? DEFAULT_MAX_MB) * 1024 * 1024;
  if (file.size > maxBytes) return '超过下载上限 ' + formatSize(maxBytes);
  const key = JSON.stringify([req.appId, req.groupId, file.url]);
  const cached = localPaths.get(key);
  if (cached && existsSync(cached)) return cached;
  // 单件取结果，不能按文件名匹配：群友可能连发多份同名材料，且部分下载会失败。
  let failure = '下载失败';
  try {
    const [saved] = await downloadMediaAttachments([file], req.media, req.logger, req.signal,
      (_, reason) => { failure = reason; });
    if (!saved) return failure;
    localPaths.set(key, saved.localPath);
    if (localPaths.size > CACHE_LIMIT) localPaths.delete(localPaths.keys().next().value!);
    return saved.localPath;
  } catch {
    req.logger.warn('im-qqbot: 群历史文件无法保存');
    return '文件无法保存';
  }
}

/** 引用只用于点选，权限来自执行工具的群会话。按消息和位置区分同名附件。 */
export function historyFileRef(messageId: string, index: number, file: GroupMemoryFile): string {
  const key = JSON.stringify([messageId, index, file.filename, file.url]);
  return 'qqfile:' + createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function registerFetchFileTool(ctx: Context, config: ImQQBotConfig, manager: SessionManager, logger: Logger): void {
  const tools = ctx.get('tools') as { register(definition: unknown): unknown } | undefined;
  if (!tools?.register) return;
  tools.register({
    name: 'qqbot_fetch_file',
    description: '按群历史中的 qqfile: 短引用取本群附件，返回本地路径或失败原因。',
    parameters: {
      type: 'object', properties: { ref: { type: 'string', pattern: '^qqfile:[0-9a-f]{16}$' } },
      required: ['ref'], additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
    },
    async execute({ ref }: { ref: string }, exec: { agent?: unknown; signal: AbortSignal }): Promise<string> {
      const record = exec.agent === undefined ? undefined : manager.findByAgent(exec.agent as never);
      if (!record || record.scope !== 'group') throw new Error('仅可在当前 QQ 群中取文件');
      if (typeof ref !== 'string' || !/^qqfile:[0-9a-f]{16}$/.test(ref)) throw new Error('请使用群历史里的 qqfile: 引用');
      const { appId, historyLimit, media } = config;
      if (historyLimit <= 0) throw new Error('群历史已关闭');
      const groupId = record.peerId;
      // 按含文件的消息计数，避免当前提问或中间的闲聊挤掉刚引用的附件。
      const recent = readRecentGroupMessages(appId, groupId, historyLimit, undefined, {
        includeSelf: false, includeEntry: entry => !!entry.files?.length,
      });
      for (const entry of recent) {
        const file = entry.files?.find((f, i) => historyFileRef(entry.messageId, i, f) === ref);
        if (!file) continue;
        exec.signal.throwIfAborted();
        return resolveFile(file, { appId, groupId, media, logger, signal: exec.signal });
      }
      throw new Error('当前群没有对应的近期附件，请引用原文件并 @ 我');
    },
  });
}

/** 按文件名点选或处理最近一批。跨过文本游标时只回查同群附件，不重放聊天。 */
export async function historyFileContext(req: HistoryFileRequest): Promise<string> {
  const { appId, groupId, text, limit, exclude, signal } = req;
  if (limit <= 0 || signal.aborted) return '';
  const byReference = referenceWord.test(text) && fileWord.test(text);
  const byAction = actionWord.test(text) && (fileWord.test(text) || /解压/.test(text));
  const mentionsName = /\.[a-z][a-z0-9]{0,9}\b|\.7z\b/i.test(text);
  if (!byReference && !byAction && !mentionsName) return '';
  const recent = readRecentGroupMessages(appId, groupId, limit, exclude, { includeSelf: false });
  const candidates = recent.flatMap(entry => (entry.files ?? []).map(file => ({ entry, file })));
  const query = text.toLowerCase();
  const named = candidates.filter(({ file }) => query.includes(file.filename.toLowerCase()));
  // 点名未命中绝不拿别的文件顶替；泛泛提及文件时也不翻已消费的旧批次。
  if (mentionsName && !named.length) return byReference || byAction ? missingFile : '';
  const freshIds = new Set(req.fresh.map(entry => entry.messageId));
  const fresh = candidates.filter(({ entry }) => freshIds.has(entry.messageId));
  const selected = named.length ? named : fresh.length || !byReference ? fresh : candidates;
  const seen = new Set<string>();
  const unique = selected.reverse().filter(({ file }) => {
    if (!file.url) return true;
    if (seen.has(file.url)) return false;
    seen.add(file.url);
    return true;
  });
  if (!unique.length) return byReference ? missingFile : '';
  const lines = ['[近期群文件] 仅使用下列本地路径；未取得的文件请说明原因并让发送者引用或重发，不要搜索个人下载目录。'];
  if (unique.length > MAX_HISTORY_FILES) lines.push('仅取最近 ' + MAX_HISTORY_FILES + ' 份，其余请按文件名指定。');
  for (const { entry, file } of unique.slice(0, MAX_HISTORY_FILES).reverse()) {
    if (signal.aborted) return '';
    const result = await resolveFile(file, req);
    const size = file.size > 0 ? ' (' + formatSize(file.size) + ')' : '';
    lines.push(req.label(entry.senderId, entry.senderName) + ' ' + file.filename + size + '：' + result);
  }
  return lines.join('\n');
}
