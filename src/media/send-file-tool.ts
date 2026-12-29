/**
 * 内置 qqbot_send_file 工具 — 将本地文件发送给 QQ 用户或群。
 *
 *   - 发送目标默认自动定位（exec.agent → SessionManager.findByAgent → replyTarget），
 *     无需模型手动传 openid；显式 target 参数作为覆盖。
 *   - 按扩展名分发到 SDK 的 sendImage / sendVideo / sendVoice / sendFile。
 *   - 路径白名单：默认只允许访问 media 目录 + agent cwd，可开关 + 扩展白名单。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { ImQQBotConfig, SendFileConfig } from '../config.ts';
import type { DshAgent, SessionManager } from '../session/index.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import { execFileAsync } from '../shared/exec-file.ts';
import { MEDIA_ROOT } from './media-cleaner.ts';
import { resolveTmpDir } from './tmp-dir.ts';
import { isSensitivePath } from '../shared/file-access.ts';
import { canonical, credentialFile, isOwnerChat, ownerPrivateFilesAllowed, sensitivePathsApply } from '../shared/tool-guard.ts';
import { replyWindowMs } from '../transport/msgid-cache.ts';
import { isVoiceFile, VOICE_REPLY_REMINDER, VOICE_REPLY_TOOL_HINT } from './voice-reply.ts';

/**
 * 群聊被动回复窗口过期后清掉 msgId，降级为主动推送。
 *
 * 会话里保存的 replyTarget 是上一条入站消息的 msg_id；定时任务或长时间空闲后
 * 该 id 早已超出 QQ 的被动回复窗口，直接发送会收到「回复消息msg_id已过期」。
 */
export function withFreshReplyTarget(target: ReplyTarget): ReplyTarget {
  if (target.scope !== 'group' || target.msgId === undefined) return target;
  const age = target.receivedAt === undefined ? 0 : Date.now() - target.receivedAt;
  return age >= replyWindowMs('group') ? { ...target, msgId: undefined } : target;
}

/** 工具名（qqbot 前缀避免与其他通道的同名工具冲突） */
export const SEND_FILE_TOOL_NAME = 'qqbot_send_file';

const DESCRIPTION =
  'Send an existing local file (image/video/voice/file) to QQ. '
  + 'For image/video/file, put short companion text in `caption` (<=2 sentences, no line breaks/lists; do not repeat it). '
  + 'If nothing else to say after a captioned send, reply with a single `。` (dropped silently; never send an empty reply). '
  + 'If status is unknown, verify delivery before retrying. A duplicate sends no new caption. '
  + 'Voice audio: ' + VOICE_REPLY_TOOL_HINT;

/** 发送器最小接口（QQBot 实例满足） */
interface MediaSendResult {
  upload: { file_uuid: string };
  message?: { id?: string };
}

export interface MediaSenderLike {
  sendImage(target: ReplyTarget, source: { localPath?: string }, opts?: { content?: string }, signal?: AbortSignal): Promise<MediaSendResult>;
  sendVideo(target: ReplyTarget, source: { localPath?: string }, opts?: { content?: string }, signal?: AbortSignal): Promise<MediaSendResult>;
  sendVoice(target: ReplyTarget, source: { localPath?: string }, signal?: AbortSignal): Promise<MediaSendResult>;
  sendFile(
    target: ReplyTarget,
    source: { localPath?: string },
    opts?: { fileName?: string; content?: string },
    signal?: AbortSignal,
  ): Promise<MediaSendResult>;
}

/** tools 服务最小接口 */
interface ToolsRegistryLike {
  register(definition: unknown): unknown;
}

/** qqbot_send_file 的合法参数 */
interface SendFileArgs {
  file_path: string;
  target?: string;
  caption?: string;
  as_voice?: boolean;
}

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm']);
/** 直接可被 QQ 语音泡投递而无需 ffmpeg 转码的扩展名 */
const DIRECT_VOICE_EXTS = new Set(['.mp3', '.silk', '.amr']);
const MAX_QQ_VOICE_BYTES = 20 * 1024 * 1024;

/**
 * 同一目标、同一文件在这个时间窗内再发一次，判为重复。
 *
 * 常见情形：图先发了一版配文，回头发现漏了出处/画师，又想「补上再发一次」——
 * QQ 里就是两张一样的图并排。窗口只取 20 秒：要真的重发（用户明说再来一张），
 * 等一会儿就正常了，不会被永久拦住。
 */
const RECENT_SEND_TTL_MS = 20_000;
type Receipt =
  | { status: 'sent'; fileUuid: string; messageId?: string }
  | { status: 'duplicate'; deduped: true }
  | { status: 'unknown'; nextAction: 'verify_delivery' };

const recentSends = new Map<string, { result: Promise<Receipt>; expires: number }>();

/** 同一文件同时到达时共享发送结果。只在完成后开始计时，明确失败不占用去重窗口。 */
async function deliverOnce(key: string, signal: AbortSignal, send: () => Promise<Receipt>): Promise<Receipt> {
  signal.throwIfAborted();
  const now = Date.now();
  for (const [k, entry] of recentSends) if (now > entry.expires) recentSends.delete(k);
  const previous = recentSends.get(key);
  if (previous) {
    // A second caller can stop waiting without cancelling the original delivery.
    let cancel!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    try {
      const result = await Promise.race([previous.result, aborted]);
      return result.status === 'sent' ? { status: 'duplicate', deduped: true } : result;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  const result = Promise.resolve().then(send);
  const entry = { result, expires: Infinity };
  recentSends.set(key, entry);
  try {
    const receipt = await result;
    entry.expires = Date.now() + RECENT_SEND_TTL_MS;
    return receipt;
  } catch (err) {
    if (recentSends.get(key) === entry) recentSends.delete(key);
    throw err;
  }
}

// 仅分类送达阶段的网络错误。转码或检查文件失败时还没开始投递。
async function deliveryReceipt(request: Promise<MediaSendResult>, signal: AbortSignal): Promise<Receipt> {
  try {
    const result = await request;
    return {
      status: 'sent',
      fileUuid: result.upload.file_uuid,
      ...(result.message?.id !== undefined ? { messageId: result.message.id } : {}),
    };
  } catch (err) {
    if (signal.aborted && err === signal.reason) throw err;
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (err instanceof Error && /timeout|timed out|超时|ECONNRESET|EPIPE|UND_ERR_SOCKET|fetch failed/i.test(
      `${code ?? ''} ${err.name} ${err.message}`,
    )) return { status: 'unknown', nextAction: 'verify_delivery' };
    throw err;
  }
}

/** 清空去重表（测试用） */
export function resetRecentSends(): void {
  recentSends.clear();
}

/** 解析显式 target（"c2c:openid" / "group:openid"），非法返回 undefined */
export function parseTarget(input: string): ReplyTarget | undefined {
  const idx = input.indexOf(':');
  if (idx <= 0) return undefined;
  const scope = input.slice(0, idx);
  const targetId = input.slice(idx + 1);
  if (!targetId || (scope !== 'c2c' && scope !== 'group')) return undefined;
  return { scope, targetId };
}

/** 判断 filePath 是否位于 root 目录内（含 root 本身）；两边都解析符号链接，否则目录里的链接能把外面的文件发出去 */
function isWithinRoot(filePath: string, root: string): boolean {
  const rel = relative(canonical(root), canonical(filePath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** 路径白名单校验：restrictPaths 关闭时放行任意路径，否则限定 media + cwd + extraRoots */
function isPathAllowed(filePath: string, config: SendFileConfig, cwd: string): boolean {
  if (!config.restrictPaths) return true;
  const roots = [MEDIA_ROOT, cwd, ...config.extraRoots];
  return roots.some((root) => isWithinRoot(filePath, root));
}

/** 注册 qqbot_send_file 工具（tools 服务缺失时优雅降级，不阻断插件启动） */
export function registerSendFileTool(
  ctx: Context,
  bot: MediaSenderLike,
  manager: SessionManager,
  config: ImQQBotConfig,
  logger: Logger,
  /** 发送成功后的回调（搜图工具用它把发出去的候选记为已发） */
  onSent?: (absPath: string, delivered?: { sessionId: string; caption: string }) => void,
): void {
  const tools = ctx.get('tools') as ToolsRegistryLike | undefined;
  if (!tools?.register) {
    logger.warn('im-qqbot: tools 服务不可用，qqbot_send_file 工具未注册');
    return;
  }

  const cwd = config.cwd || process.cwd();

  const definition = {
    name: SEND_FILE_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Absolute local file path.',
        },
        target: {
          type: 'string',
          description: '"c2c:openid" or "group:openid" (omit for current chat).',
        },
        caption: {
          type: 'string',
          description: 'Short reply for image/video/file (<=2 sentences, 1 line; omit for voice).',
        },
        as_voice: {
          type: 'boolean',
          description: 'true = QQ voice bubble (<=20MB); false = regular file; omit = auto.',
        },
      },
      required: ['file_path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          fileName: { type: 'string' },
          fileSize: { type: 'integer' },
          target: { type: 'string' },
          fileUuid: { type: 'string' },
          messageId: { type: 'string' },
          status: { type: 'string', enum: ['sent', 'duplicate', 'unknown'] },
          nextAction: { type: 'string', enum: ['verify_delivery'] },
          captionSent: { type: 'boolean' },
          deduped: { type: 'boolean' },
          sentAsVoice: { type: 'boolean' },
        },
        required: ['fileName', 'fileSize', 'target', 'status'],
        additionalProperties: false,
      },
      render: (args: unknown, value: unknown): ContentBlock[] => {
        const v = value as { status: Receipt['status']; fileName: string; target: string; deduped?: boolean; sentAsVoice?: boolean };
        const caption = (args as { caption?: unknown } | undefined)?.caption;
        if (v.status === 'unknown') {
          return [{ type: 'text', text: `${v.fileName} 送达状态未知，请先核对 QQ 记录，勿自动重发。确认未送达后仅补发此文件。` }];
        }
        if (v.status === 'duplicate' || v.deduped === true) {
          return [{
            type: 'text',
            text: `没有重复发送 ${v.fileName} → ${v.target}：二十秒内已经发过同一文件，`
              + 'QQ 里的消息改不了。要补充说明就发一条文字，不要再发同一文件。',
          }];
        }
        const voiceDelivered = v.sentAsVoice === true || (v.sentAsVoice !== false && isVoiceFile(v.fileName));
        if (voiceDelivered) {
          return [{
            type: 'text',
            text: `已发送语音 ${v.fileName} → ${v.target}。`
              + (typeof caption === 'string' && caption.trim() ? '本次 caption 未发送（语音不支持）。' : '')
              + VOICE_REPLY_REMINDER,
          }];
        }
        // 这里只报事实。曾经拖一句「caption 已随文件发出，不要再复述…」的提醒，
        // 但它会跟着工具结果一起出现在界面上，像是给用户看的旁白；
        // 「别复述」的规则在【发图配文】里，去重也由 caption-echo 在出站时兜底。
        return [{
          type: 'text',
          text: `已发送 ${v.fileName} → ${v.target}`,
        }];
      },
    },
    async execute(args: unknown, exec: { signal: AbortSignal; agent?: unknown }): Promise<Record<string, unknown>> {
      exec.signal.throwIfAborted();
      const { file_path, target, caption, as_voice } = (args ?? {}) as SendFileArgs;
      if (target !== undefined && typeof target !== 'string') throw new Error('qqbot_send_file: 发送到当前会话请省略 target');
      if (as_voice !== undefined && typeof as_voice !== 'boolean') throw new Error('qqbot_send_file: as_voice 必须是布尔值');
      if (typeof file_path !== 'string' || file_path.length === 0) {
        throw new Error('qqbot_send_file: `file_path` must be a non-empty string');
      }
      const captionText = typeof caption === 'string' ? caption.trim() || undefined : undefined;

      // 1. 解析发送目标：显式 target > 当前会话（exec.agent → SessionRecord）
      const caller = exec.agent === undefined ? undefined : manager.findByAgent(exec.agent as DshAgent);
      const trusted = caller !== undefined
        && manager.toolAccess?.isFullAccess({ scope: caller.scope, peerId: caller.peerId }) === true;
      let replyTarget: ReplyTarget | undefined;
      if (target !== undefined && target !== '') {
        replyTarget = parseTarget(target);
        if (replyTarget === undefined) {
          throw new Error(`qqbot_send_file: target 格式错误，需要 c2c:openid 或 group:openid，收到: ${target}`);
        }
      } else {
        replyTarget = caller?.replyTarget;
      }
      if (replyTarget === undefined) {
        throw new Error('qqbot_send_file: 无法确定发送目标，请显式传 target 参数');
      }
      const sameChat = caller?.replyTarget.scope === replyTarget.scope && caller.replyTarget.targetId === replyTarget.targetId;
      if (caller && config.toolAccess?.enabled && !trusted && !sameChat) {
        throw new Error('qqbot_send_file: 受限会话仅可发回当前会话，请省略 target。');
      }
      replyTarget = withFreshReplyTarget(sameChat ? caller.replyTarget : replyTarget);

      // 2. 校验文件 + 路径白名单
      const absPath = resolve(cwd, file_path);
      const privateReply = sameChat && ownerPrivateFilesAllowed(caller, config)
        && replyTarget.scope === 'c2c' && replyTarget.targetId === caller?.peerId;
      if (isOwnerChat(caller, config) && credentialFile(absPath, config)) {
        throw new Error('qqbot_send_file: 不能发送凭据文件或敏感目录中的文件。');
      }
      if (!privateReply && !isPathAllowed(absPath, config.sendFile, cwd)) {
        throw new Error(`qqbot_send_file: file_path 不在允许的目录内: ${absPath}`);
      }
      if (sensitivePathsApply(config, trusted) && (isSensitivePath(absPath, config) || isSensitivePath(canonical(absPath), config))) {
        throw new Error(`qqbot_send_file: file_path 位于敏感目录，禁止访问: ${absPath}`);
      }
      if (!existsSync(absPath)) {
        throw new Error(`qqbot_send_file: 文件不存在: ${absPath}`);
      }
      const info = await stat(absPath);
      if (!info.isFile()) {
        throw new Error(`qqbot_send_file: 路径不是普通文件: ${absPath}`);
      }

      // 3. 按扩展名与 as_voice 显式覆盖分类发送
      const fileName = basename(absPath);
      const dotIdx = absPath.lastIndexOf('.');
      const ext = dotIdx >= 0 ? absPath.slice(dotIdx).toLowerCase() : '';
      const source = { localPath: absPath };
      const targetLabel = `${replyTarget.scope}:${replyTarget.targetId}`;
      const sendAsVoice = as_voice === true || (as_voice !== false && isVoiceFile(fileName));

      if (as_voice === true && (IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext))) {
        throw new Error(`qqbot_send_file: as_voice=true 不适用于图片或视频文件: ${fileName}`);
      }

      const opts = captionText !== undefined ? { content: captionText } : undefined;
      const identity = canonical(absPath);
      const key = JSON.stringify([config.appId, targetLabel, identity, info.size, info.mtimeMs, sendAsVoice]);
      const receipt = await deliverOnce(key, exec.signal, async () => {
        exec.signal.throwIfAborted();
        if (sendAsVoice) {
          if (captionText !== undefined) {
            logger.warn('im-qqbot: qqbot_send_file 语音消息不支持 caption，已忽略');
          }
          let voicePath = absPath;
          let tempVoicePath: string | undefined;
          try {
            if (as_voice === true && !DIRECT_VOICE_EXTS.has(ext)) {
              const voiceTmpDir = join(resolveTmpDir(config), 'voice');
              await mkdir(voiceTmpDir, { recursive: true });
              const converted = join(voiceTmpDir, `send-${randomUUID()}.mp3`);
              const ffmpegBin = manager.ffmpegPath || config.video?.ffmpegPath?.trim() || 'ffmpeg';
              try {
                await execFileAsync(
                  ffmpegBin,
                  ['-hide_banner', '-loglevel', 'error', '-y', '-i', absPath, '-vn', '-codec:a', 'libmp3lame', '-q:a', '4', converted],
                  { timeout: 120_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, signal: exec.signal },
                );
                if (existsSync(converted)) {
                  voicePath = converted;
                  tempVoicePath = converted;
                }
              } catch (err) {
                await rm(converted, { force: true }).catch(() => {});
                exec.signal.throwIfAborted();
                if (!isVoiceFile(fileName)) {
                  throw new Error(
                    `qqbot_send_file: 将 ${fileName} 转为语音 MP3 失败（需要 ffmpeg）: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
                logger.warn(`im-qqbot: qqbot_send_file 转码 MP3 失败，尝试直接发送原音频 (${fileName}): ${err instanceof Error ? err.message : String(err)}`);
              }
            }
            const voiceInfo = await stat(voicePath);
            if (voiceInfo.size > MAX_QQ_VOICE_BYTES) {
              throw new Error(
                `qqbot_send_file: 语音文件体积 ${(voiceInfo.size / (1024 * 1024)).toFixed(1)}MB 超过 QQ 语音 20MB 上限，可改传 as_voice=false 按文件发送`,
              );
            }
            exec.signal.throwIfAborted();
            return await deliveryReceipt(bot.sendVoice(replyTarget, { localPath: voicePath }, exec.signal), exec.signal);
          } finally {
            if (tempVoicePath !== undefined) {
              await rm(tempVoicePath, { force: true }).catch(() => {});
            }
          }
        } else if (IMAGE_EXTS.has(ext)) {
          return deliveryReceipt(bot.sendImage(replyTarget, source, opts, exec.signal), exec.signal);
        } else if (VIDEO_EXTS.has(ext)) {
          return deliveryReceipt(bot.sendVideo(replyTarget, source, opts, exec.signal), exec.signal);
        } else {
          return deliveryReceipt(bot.sendFile(replyTarget, source, { fileName, ...opts }, exec.signal), exec.signal);
        }
      });
      const file = { fileName, fileSize: info.size, target: targetLabel };
      if (receipt.status === 'unknown') return { ...file, ...receipt };
      if (receipt.status === 'duplicate') return { ...file, ...receipt, sentAsVoice: false, captionSent: false };
      const captionSent = !sendAsVoice && captionText !== undefined;

      logger.info(
        `im-qqbot: qqbot_send_file 发送 ${fileName} (${info.size} bytes${sendAsVoice ? ', voice' : ''}) → ${replyTarget.scope}:${replyTarget.targetId}`
        + (captionText !== undefined && !sendAsVoice ? `，caption ${captionText.length} 字` : ''),
      );
      try {
        onSent?.(absPath, captionSent && sameChat ? { sessionId: caller.sessionId, caption: captionText } : undefined);
      } catch (err) {
        logger.warn(`im-qqbot: qqbot_send_file 发送后回调失败: ${err instanceof Error ? err.message : String(err)}`);
      }

      return { ...file, ...receipt, sentAsVoice: sendAsVoice, captionSent };
    },
  };

  tools.register(definition);
  logger.info('im-qqbot: qqbot_send_file 工具已注册');
}
