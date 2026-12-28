import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { stat } from 'node:fs/promises';
import type { ImQQBotConfig } from '../config.ts';
import { MAX_VOICE_BYTES } from '../media/asr.ts';
import { nativeMediaKindForPath, type NativeMediaLimits } from '../media/native-media.ts';
import { prepareVoiceInputs, type VoiceInput } from '../media/voice-input.ts';
import type { SessionManager, SessionRecord } from '../session/index.ts';
import type { Logger, RawAttachment } from '../types.ts';
import { DEFAULT_MAX_MB, isVoiceContentType, type DownloadedFile } from './attachment.ts';

/** 以实际接收消息的会话为准。一次入站中的多条语音、文件共用一次路由能力查询。 */
export function inboundMedia(
  manager: SessionManager, record: SessionRecord, config: ImQQBotConfig, signal: AbortSignal,
) {
  let route: { provider?: string; model?: string } | undefined;
  function currentRoute() {
    route ??= manager.getEffectiveSessionRoute(record) ?? record.agent.options ?? config;
    return { provider: route.provider ?? '', model: route.model ?? '' };
  }

  const limits: Partial<Record<'audio' | 'video', Promise<NativeMediaLimits | undefined>>> = {};
  function limitsFor(kind: 'audio' | 'video') {
    const { provider, model } = currentRoute();
    return limits[kind] ??= manager.nativeMediaLimits(provider, model, kind, signal);
  }

  async function voices(attachments: RawAttachment[] | undefined, logger: Logger): Promise<VoiceInput[]> {
    if (!attachments?.some(att => isVoiceContentType(att.content_type))) return [];
    const native = config.asr.native !== false && config.media.enabled;
    const audio = native ? await limitsFor('audio') : undefined;
    const maxBytes = Math.min(MAX_VOICE_BYTES, (config.media.maxMB ?? DEFAULT_MAX_MB) * 1024 * 1024);
    const inputs = await prepareVoiceInputs(attachments, config.asr, logger, {
      signal,
      maxBytes: audio ? maxBytes : MAX_VOICE_BYTES,
      attach: audio ? clip => manager.createNativeMediaBlock(clip, Math.min(audio.maxBytes, maxBytes), signal) : undefined,
    });
    if (inputs.length) logger.debug(`im-qqbot: QQ 语音处理方式 ${inputs.map(v => v.source).join(', ')}`);
    return inputs;
  }

  return {
    currentRoute, voices,
    appendFiles: (content: ContentBlock[], files: DownloadedFile[], fullViewing: boolean) =>
      appendNativeFiles(content, files, fullViewing, manager, limitsFor, signal),
  };
}

/** 语音条属于当前用户消息。不能把识别文本、签名链接或转写指令混入原声。 */
export function appendVoiceBlocks(content: ContentBlock[], voices: readonly VoiceInput[]): void {
  for (const [index, voice] of voices.entries()) {
    if (voice.source !== 'native') continue;
    content.push({ type: 'text', text: `[语音#${index + 1}] 请直接听用户的原声并回应，无需另行转写。若附件无法读取，请如实说明。` }, voice.block);
  }
}

/** 超过路由上限的视频留给 qqbot_describe_video 压缩或分段处理。 */
async function appendNativeFiles(
  content: ContentBlock[], mediaCandidates: DownloadedFile[], fullViewing: boolean, manager: SessionManager,
  limitsFor: (kind: 'audio' | 'video') => Promise<NativeMediaLimits | undefined>, signal: AbortSignal,
): Promise<void> {
  const seenMedia = new Set<string>();
  const nativeMediaBlocks: ContentBlock[] = [];
  let attachedVideos = 0;
  let onDemandVideo = false;
  let attachedAudios = 0;
  let oversizedVideoLimitMb: number | undefined;

  for (const file of mediaCandidates) {
    if (signal.aborted) return;
    if (file.contentType === 'image' || seenMedia.has(file.localPath)) continue;
    seenMedia.add(file.localPath);
    const kind = file.contentType === 'video' ? 'video' : nativeMediaKindForPath(file.localPath);
    if (kind === undefined) continue;
    // For a full watch use the same range-aware tool as links, not a second untracked attachment.
    if (kind === 'video' && fullViewing && manager.videoToolRegistered) continue;
    const limits = await limitsFor(kind);
    if (limits === undefined) continue;
    const fileStat = await stat(file.localPath).catch(() => undefined);
    if (fileStat === undefined || !fileStat.isFile() || fileStat.size <= 0) continue;
    if (fileStat.size > limits.maxBytes) {
      if (kind === 'video') oversizedVideoLimitMb = Math.max(1, Math.round(limits.maxBytes / (1024 * 1024)));
      continue;
    }
    const block = await manager.createNativeMediaBlock(file.localPath, limits.maxBytes, signal);
    if (block === undefined) continue;
    nativeMediaBlocks.push(block);
    if (kind === 'video') {
      attachedVideos++;
      onDemandVideo = limits.videoRead === 'client';
    } else attachedAudios++;
  }

  if (attachedVideos > 0) {
    content.push({
      type: 'text' as const,
      text: onDemandVideo
        ? '[视频附件可按需读取。请用随附的读取工具看画面和听原声；随手分享时自行判断是否续看，只描述实际读取的内容。]'
        : '[视频已原生附上（含原音轨），可直接看画面和听声音。]',
    });
  }
  if (attachedAudios > 0) {
    content.push({
      type: 'text' as const,
      text: '[音频已原生附上，可直接听原声，不用调用 qqbot_transcribe。]',
    });
  }
  if (oversizedVideoLimitMb !== undefined) {
    content.push({
      type: 'text' as const,
      text: `[部分视频超过当前路由 ${oversizedVideoLimitMb} MB 原生直传上限，请调用 qqbot_describe_video 查看。]`,
    });
  }
  content.push(...nativeMediaBlocks);
}
