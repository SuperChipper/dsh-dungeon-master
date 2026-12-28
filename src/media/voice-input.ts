import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { AsrConfig } from '../config.ts';
import type { Logger, RawAttachment } from '../types.ts';
import { isVoiceContentType } from '../transport/attachment.ts';
import { downloadVoiceAudio, transcribeVoice, type VoiceAudio } from './asr.ts';

/** 每条 QQ 语音只投递一种表示。原声与转写混排时仍保留原始顺序。 */
export type VoiceInput =
  | { source: 'native'; block: ContentBlock }
  | { source: 'qq' | 'asr'; text: string; duration?: number }
  | { source: 'unavailable'; offline: boolean };

interface VoiceOptions {
  signal?: AbortSignal;
  maxBytes?: number;
  attach?: (audio: VoiceAudio) => Promise<ContentBlock | undefined>;
  download?: typeof downloadVoiceAudio;
  transcribe?: typeof transcribeVoice;
}

async function prepareVoice(
  att: RawAttachment, asr: AsrConfig, logger: Logger, options: VoiceOptions,
): Promise<VoiceInput> {
  const { attach, signal, download = downloadVoiceAudio, transcribe = transcribeVoice } = options;
  const text = att.asr_refer_text?.trim();
  const fallback = (offline = false): VoiceInput => text
    ? { source: 'qq', text }
    : { source: 'unavailable', offline };
  const useAsr = asr.enabled && !(text && asr.preferQQ);
  if (!attach && !useAsr) return fallback();

  const audio = await download(att, signal, options.maxBytes);
  signal?.throwIfAborted();
  if (!audio) {
    logger.warn('im-qqbot: QQ 语音下载或解码失败');
    return fallback();
  }
  if (attach) {
    const block = await attach(audio);
    signal?.throwIfAborted();
    if (block) return { source: 'native', block };
    logger.debug('im-qqbot: QQ 语音无法作为会话附件，按转写设置处理');
  }
  if (!useAsr) return fallback();
  const transcript = await transcribe(audio, asr, logger, signal);
  if (transcript && 'text' in transcript) {
    return { source: 'asr', text: transcript.text, duration: transcript.duration };
  }
  return fallback(transcript?.offline);
}

export async function prepareVoiceInputs(
  attachments: readonly RawAttachment[] | undefined,
  asr: AsrConfig,
  logger: Logger,
  options: VoiceOptions = {},
): Promise<VoiceInput[]> {
  const inputs: VoiceInput[] = [];
  for (const att of attachments ?? []) {
    if (options.signal?.aborted) break;
    if (!isVoiceContentType(att.content_type)) continue;
    try {
      inputs.push(await prepareVoice(att, asr, logger, options));
    } catch (err) {
      if (options.signal?.aborted) break;
      throw err;
    }
  }
  return inputs;
}
