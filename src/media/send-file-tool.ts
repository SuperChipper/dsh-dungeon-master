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
import { canonical, sensitivePathsApply } from '../shared/tool-guard.ts';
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
  'Send a local file (image, video, voice, or generic file) to the QQ user or group '
  + 'of the current conversation. Pass the absolute path of a file that already exists on disk. '
  + 'Use this when the user asks you to deliver a generated file (chart, report, exported data, '
  + 'screenshot, etc.) or to send an existing media/file back to them. '
  + 'For an image/video/file, put the entire short companion reply in `caption`: at most two sentences, '
  + 'no line breaks and no lists. Send any longer explanation as a separate text message. Do not repeat '
  + 'the caption as a separate reply; QQ sends it in the same rich-media message. '
  // 以前写「空回复就行」：听话的模型真的什么都不输出，宿主把零内容的回复判成 EMPTY_RESPONSE，
  // 重试几次后整轮报错。纯标点的回复会在出站时丢掉（text-guard 的 isBlankReply），拿它当收尾。
  + 'After a captioned send, if you have nothing new to say, reply with a single `。` to end the turn: '
  + 'a punctuation-only reply is dropped and never shown to anyone. Never end with a completely empty reply: '
  + 'the runtime rejects it as a failed response and the turn errors out. '
  + 'For audio files sent as voice messages: ' + VOICE_REPLY_TOOL_HINT;

/** 发送器最小接口（QQBot 实例满足） */
interface MediaSendResult {
  upload: { file_uuid: string };
  message?: { id?: string };
}

export interface MediaSenderLike {
  sendImage(target: ReplyTarget, source: { localPath?: string }, opts?: { content?: string }): Promise<MediaSendResult>;
  sendVideo(target: ReplyTarget, source: { localPath?: string }, opts?: { content?: string }): Promise<MediaSendResult>;
  sendVoice(target: ReplyTarget, source: { localPath?: string }): Promise<MediaSendResult>;
  sendFile(
    target: ReplyTarget,
    source: { localPath?: string },
    opts?: { fileName?: string; content?: string },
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
const recentSends = new Map<string, number>();

/** 清掉过期记录后判断这次是不是重复（顺带做一次懒惰清理） */
function isRecentDuplicate(key: string, now: number): boolean {
  for (const [k, at] of recentSends) {
    if (now - at > RECENT_SEND_TTL_MS) recentSends.delete(k);
  }
  const at = recentSends.get(key);
  return at !== undefined && now - at <= RECENT_SEND_TTL_MS;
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
  onSent?: (absPath: string) => void,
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
          description: 'Absolute path to the local file to send (image/video/voice/generic file).',
        },
        target: {
          type: 'string',
          description: 'Optional send target as "c2c:openid" or "group:openid". Omit to send to the current conversation.',
        },
        caption: {
          type: 'string',
          description: 'Optional short reply for an image/video/generic file in the SAME message: at most two sentences, no line breaks, no lists. Put all companion text here; send longer explanations separately, without repeating the caption. Not supported for voice bubbles; omit caption when sending as voice.',
        },
        as_voice: {
          type: 'boolean',
          description: 'Optional: set true to deliver an audio file as a QQ voice bubble (auto-converts non-mp3/silk/amr audio via ffmpeg when needed, <=20MB); set false to send an audio file as a regular file attachment (supporting caption). Omit to auto-detect by file extension.',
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
          deduped: { type: 'boolean' },
          sentAsVoice: { type: 'boolean' },
        },
        required: ['fileName', 'fileSize', 'target', 'fileUuid'],
        additionalProperties: false,
      },
      render: (args: unknown, value: unknown): ContentBlock[] => {
        const v = value as { fileName: string; target: string; deduped?: boolean; sentAsVoice?: boolean };
        const caption = (args as { caption?: unknown } | undefined)?.caption;
        if (v.deduped === true) {
          return [{
            type: 'text',
            text: `没有重复发送 ${v.fileName} → ${v.target}：二十秒内已经发过同一张，`
              + 'QQ 里的消息改不了。要补充说明就发一条文字，不要再发同一张图。',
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
      const { file_path, target, caption, as_voice } = args as SendFileArgs;
      if (typeof file_path !== 'string' || file_path.length === 0) {
        throw new Error('qqbot_send_file: `file_path` must be a non-empty string');
      }
      const captionText = typeof caption === 'string' && caption.trim().length > 0 ? caption.trim() : undefined;

      // 1. 解析发送目标：显式 target > 当前会话（exec.agent → SessionRecord）
      let replyTarget: ReplyTarget | undefined;
      if (target !== undefined && target !== '') {
        replyTarget = parseTarget(target);
        if (replyTarget === undefined) {
          throw new Error(`qqbot_send_file: target 格式错误，需要 c2c:openid 或 group:openid，收到: ${target}`);
        }
      } else if (exec.agent !== undefined) {
        replyTarget = manager.findByAgent(exec.agent as DshAgent)?.replyTarget;
      }
      if (replyTarget === undefined) {
        throw new Error('qqbot_send_file: 无法确定发送目标，请显式传 target 参数');
      }
      replyTarget = withFreshReplyTarget(replyTarget);

      // 2. 校验文件 + 路径白名单
      const absPath = resolve(file_path);
      if (!isPathAllowed(absPath, config.sendFile, cwd)) {
        throw new Error(`qqbot_send_file: file_path 不在允许的目录内: ${absPath}`);
      }
      // 白名单会话不拦，和 tools.guard 一致；本机会话和显式 target 的调用查不到 QQ 会话，照拦
      const caller = exec.agent === undefined ? undefined : manager.findByAgent(exec.agent as DshAgent);
      const trusted = caller !== undefined
        && manager.toolAccess?.isFullAccess({ scope: caller.scope, peerId: caller.peerId }) === true;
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

      // 20 秒内已经发过同一文件（同发送模式）：不重复发，只回一条说明（QQ 不能撤回重发）
      const dedupeKey = `${targetLabel}|${absPath}${as_voice === undefined ? '' : `|voice=${as_voice}`}`;
      if (isRecentDuplicate(dedupeKey, Date.now())) {
        logger.info(`im-qqbot: qqbot_send_file 跳过 20 秒内的重复发送 ${fileName}`);
        return {
          fileName,
          fileSize: info.size,
          target: targetLabel,
          fileUuid: 'duplicate-skipped',
          deduped: true,
        };
      }

      let result: MediaSendResult;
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
              if (exec.signal.aborted) throw err;
              await rm(converted, { force: true }).catch(() => {});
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
          result = await bot.sendVoice(replyTarget, { localPath: voicePath });
        } finally {
          if (tempVoicePath !== undefined) {
            await rm(tempVoicePath, { force: true }).catch(() => {});
          }
        }
      } else if (IMAGE_EXTS.has(ext)) {
        result = await bot.sendImage(replyTarget, source, captionText !== undefined ? { content: captionText } : undefined);
      } else if (VIDEO_EXTS.has(ext)) {
        result = await bot.sendVideo(replyTarget, source, captionText !== undefined ? { content: captionText } : undefined);
      } else {
        result = await bot.sendFile(replyTarget, source, {
          fileName,
          ...(captionText !== undefined ? { content: captionText } : {}),
        });
      }

      logger.info(
        `im-qqbot: qqbot_send_file 发送 ${fileName} (${info.size} bytes${sendAsVoice ? ', voice' : ''}) → ${replyTarget.scope}:${replyTarget.targetId}`
        + (captionText !== undefined && !sendAsVoice ? `，caption ${captionText.length} 字` : ''),
      );
      recentSends.set(dedupeKey, Date.now());
      try {
        onSent?.(absPath);
      } catch (err) {
        logger.warn(`im-qqbot: qqbot_send_file 发送后回调失败: ${err instanceof Error ? err.message : String(err)}`);
      }

      return {
        fileName,
        fileSize: info.size,
        target: `${replyTarget.scope}:${replyTarget.targetId}`,
        fileUuid: result.upload.file_uuid,
        ...(result.message?.id !== undefined ? { messageId: result.message.id } : {}),
        sentAsVoice: sendAsVoice,
      };
    },
  };

  tools.register(definition);
  logger.info('im-qqbot: qqbot_send_file 工具已注册');
}
