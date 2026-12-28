/**
 * QQ 语音下载与解码。原生输入和在线转写共用同一份音频。
 *
 * 两种协议（`asr.mode`）：
 * - `chat`（默认）：POST {baseUrl}/chat/completions + input_audio，端点/凭证取自配置或 `QQBOT_TRANSCRIBE_*`。
 * - `openai`：POST {baseUrl}/audio/transcriptions（multipart: file + model），
 *   SiliconFlow / Groq / OpenAI / 自建 whisper 服务都能直接换用。
 * 两种都能再配一个 `fallback`，主接口连不上或 5xx 时改走它。
 *
 * 音频来源：优先 QQ 网关给的 voice_wav_url（已是 WAV），否则下载 url 的 SILK 并用 silk-wasm 解码成 WAV。
 */
import { decode, isSilk, isWav } from 'silk-wasm';
import { chatEndpointFromConfig, resolveOptionalKey, transcribeViaChat } from './chat-gateway.ts';
import type { AsrConfig } from '../config.ts';
import type { Logger, RawAttachment } from '../types.ts';
import { fetchSafe } from '../transport/attachment.ts';

/** 语音下载上限：QQ 语音最长 60s，10MB 足够 */
export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
/** SILK 解码采样率（QQ 语音为 24kHz） */
const SILK_SAMPLE_RATE = 24000;

/** 转写结果 */
export interface VoiceTranscript {
  text: string;
  /** 时长（秒），仅 SILK 解码时可得 */
  duration?: number;
}

/** 给单声道 pcm_s16le 包一层 WAV 头 */
export function pcmToWav(pcm: Uint8Array, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export interface VoiceAudio { data: Buffer; name: string; duration?: number }

/** SILK → WAV，WAV 原样，其他格式保留原文件名供转写接口判断。 */
export async function toUploadableAudio(
  bytes: Buffer,
  filename: string,
): Promise<VoiceAudio> {
  if (isWav(bytes)) return { data: bytes, name: 'voice.wav' };
  if (isSilk(bytes)) {
    const { data, duration } = await decode(bytes, SILK_SAMPLE_RATE);
    return { data: pcmToWav(data, SILK_SAMPLE_RATE), name: 'voice.wav', duration: Math.round(duration / 1000) };
  }
  return { data: bytes, name: filename || 'voice.amr' };
}

/** QQ 的 WAV 链接可能已过期或返回错误页，此时仍可从原语音解码。 */
export async function downloadVoiceAudio(
  att: RawAttachment,
  signal?: AbortSignal,
  maxBytes = MAX_VOICE_BYTES,
): Promise<VoiceAudio | undefined> {
  const wav = typeof att.voice_wav_url === 'string' ? att.voice_wav_url.trim() : '';
  const sources = new Set([wav, att.url].filter(Boolean));
  for (const url of sources) {
    try {
      const bytes = await fetchSafe(url, maxBytes, { signal });
      if (!bytes.length || (url === wav && url !== att.url && !isWav(bytes))) continue;
      const audio = await toUploadableAudio(bytes, att.filename);
      signal?.throwIfAborted();
      return audio;
    } catch {
      signal?.throwIfAborted();
    }
  }
  return undefined;
}

/** 转写服务连不上（拒绝连接 / 找不到主机），区别于超时和 HTTP 错误 */
export class AsrOfflineError extends Error {
  constructor(baseUrl: string, cause: unknown) {
    super(`ASR server unreachable: ${baseUrl}`, { cause });
    this.name = 'AsrOfflineError';
  }
}

/**
 * 服务不可用时给模型的说明：明确拒绝，不让它自己找别的办法转写。
 * （本机 whisper 2026-11 已退役，默认走 chat 网关，这条只在两种协议都不可用时出现。）
 */
export const ASR_OFFLINE_HINT =
  'speech recognition is unavailable right now. Tell the user, and do not try to transcribe the audio '
  + 'any other way (no ffmpeg/whisper scripts, no third-party services). They can retry later, or hand '
  + 'over a local file path so qqbot_transcribe can read it directly.';

/** 语音消息和视频音轨的转写指令：只要文字，别加时间轴和说话人标签 */
const SPEECH_PROMPT = '把这通语音转成文字。只输出说话内容本身，不要时间轴、不要说话人标签、不要分析过程。';

/** chat 协议只吃 wav / mp3；SILK 解码和 QQ 的 voice_wav_url 都会落到 wav */
function chatFormatOf(name: string): 'wav' | 'mp3' {
  const lower = name.toLowerCase();
  if (lower.endsWith('.mp3')) return 'mp3';
  if (lower.endsWith('.wav')) return 'wav';
  throw new Error(`chat 转写只支持 wav/mp3，这次拿到的是 ${name}；这种格式请用 qqbot_transcribe`);
}


/** 连接层错误码（undici 把它们挂在 TypeError('fetch failed').cause 上） */
const OFFLINE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** fetch 抛出的错误是否意味着服务连不上 */
export function isConnectionError(err: unknown): boolean {
  if (!(err instanceof TypeError)) return false;
  const cause = (err as { cause?: { code?: unknown; errors?: Array<{ code?: unknown }> } }).cause;
  const codes = [cause?.code, ...(cause?.errors ?? []).map(e => e.code)];
  return codes.some(c => typeof c === 'string' && OFFLINE_CODES.has(c));
}

/** 一个转写接口：主接口或备用接口 */
interface AsrEndpoint {
  baseUrl: string;
  apiKey: string;
  apiKeyEnv?: string;
  model: string;
  timeoutMs: number;
}

/** 服务端出错（5xx）：服务在但坏了，和鉴权/参数错误（4xx）区分开，前者值得换备用接口 */
class AsrServerError extends Error {
  constructor(status: number, body: string) {
    super(`HTTP ${status} ${body.slice(0, 200)}`);
    this.name = 'AsrServerError';
  }
}

/** 读取接口密钥（配置直填 > apiKeyEnv 凭证/环境变量 > 默认环境变量；免鉴权本机服务允许空串） */
async function resolveApiKey(endpoint: AsrEndpoint, isFallback = false): Promise<string> {
  const direct = endpoint.apiKey?.trim();
  if (direct) return direct;
  const explicitRef = endpoint.apiKeyEnv?.trim();
  if (explicitRef) return (await resolveOptionalKey(explicitRef)) ?? '';
  if (isFallback) {
    return (await resolveOptionalKey('QQBOT_ASR_FALLBACK_API_KEY'))
      ?? (await resolveOptionalKey('QQBOT_ASR_API_KEY'))
      ?? '';
  }
  return (await resolveOptionalKey('QQBOT_ASR_API_KEY')) ?? '';
}

/** 取消不能被当成服务故障，否则会向备用接口重复发送同一段音频。 */
function rethrowCancellation(err: unknown, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) throw err;
}

export interface TranscribeBufferOptions {
  prompt?: string;
  language?: string;
  /** chat 模式未传 prompt 时的默认提示词（入站语音走 SPEECH_PROMPT，qqbot_transcribe 默认保留时间轴） */
  defaultChatPrompt?: string;
}

/** 调用一个 OpenAI 兼容转写接口；连不上时抛 AsrOfflineError，5xx 抛 AsrServerError */
async function postTranscription(
  audio: { data: Buffer; name: string },
  endpoint: AsrEndpoint,
  signal?: AbortSignal,
  isFallback = false,
  opts: { prompt?: string; language?: string } = {},
): Promise<string> {
  signal?.throwIfAborted();
  const apiKey = await resolveApiKey(endpoint, isFallback);
  signal?.throwIfAborted();
  const timeoutSignal = AbortSignal.timeout(endpoint.timeoutMs);
  const requestSignal = signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, signal]);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audio.data)]), audio.name);
  form.append('model', endpoint.model);
  if (opts.prompt) form.append('prompt', opts.prompt);
  if (opts.language) form.append('language', opts.language);

  let resp: Response;
  try {
    resp = await fetch(`${endpoint.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`, {
      method: 'POST',
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      body: form,
      signal: requestSignal,
    });
  } catch (err) {
    rethrowCancellation(err, requestSignal);
    throw isConnectionError(err) ? new AsrOfflineError(endpoint.baseUrl, err) : err;
  }
  requestSignal.throwIfAborted();
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    requestSignal.throwIfAborted();
    if (resp.status >= 500) throw new AsrServerError(resp.status, body);
    throw new Error(`HTTP ${resp.status} ${body.slice(0, 200)}`);
  }
  const json = await resp.json() as { text?: unknown };
  requestSignal.throwIfAborted();
  return typeof json.text === 'string' ? json.text.trim() : '';
}

/**
 * 音频块转写核心：同时返回转写文本与实际命中的模型名（含 fallback 切换）。
 * `chat` 协议优先读 config.asr.chat*，缺省回落 env / opencode-go；`openai` 协议走 /audio/transcriptions。
 */
export async function transcribeAudioBuffer(
  audio: { data: Buffer; name: string },
  asr: AsrConfig,
  logger?: Logger,
  signal?: AbortSignal,
  options: TranscribeBufferOptions = {},
): Promise<{ text: string; model: string }> {
  signal?.throwIfAborted();
  const prompt = options.prompt?.trim() || undefined;
  const language = options.language?.trim() || undefined;

  if (asr.mode === 'chat') {
    const endpoint = chatEndpointFromConfig(asr);
    try {
      const text = await transcribeViaChat(audio.data, chatFormatOf(audio.name), {
        prompt: prompt ?? options.defaultChatPrompt,
        language,
        endpoint,
        timeoutMs: asr.timeoutMs,
        logger,
        signal,
      });
      return { text, model: endpoint.model };
    } catch (err) {
      rethrowCancellation(err, signal);
      if (isConnectionError(err)) throw new AsrOfflineError(endpoint.baseUrl, err);
      const fallback = asr.fallback;
      if (fallback?.enabled !== true) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      logger?.info(`im-qqbot: ASR chat 网关不可用（${reason}），改用备用接口 ${fallback.baseUrl}`);
      const text = await postTranscription(audio, fallback, signal, true, { prompt, language });
      return { text, model: fallback.model };
    }
  }

  try {
    const text = await postTranscription(audio, asr, signal, false, { prompt, language });
    return { text, model: asr.model };
  } catch (err) {
    rethrowCancellation(err, signal);
    const fallback = asr.fallback;
    const switchable = err instanceof AsrOfflineError || err instanceof AsrServerError;
    if (!switchable || fallback === undefined || !fallback.enabled) throw err;
    logger?.info(`im-qqbot: ASR 主接口不可用（${err.message}），改用备用接口 ${fallback.baseUrl}`);
    const text = await postTranscription(audio, fallback, signal, true, { prompt, language });
    return { text, model: fallback.model };
  }
}

/**
 * 转写：`chat` 协议走配置或订阅网关，`openai` 协议走 /audio/transcriptions（原有行为）。
 * 两种协议都在连不上或 5xx 时改走 `fallback`（fallback 永远是 openai 协议）。
 * 超时不切换：长音频本来就要时间，再发一遍只会更久。
 */
export async function requestTranscription(
  audio: { data: Buffer; name: string },
  asr: AsrConfig,
  logger?: Logger,
  signal?: AbortSignal,
): Promise<string> {
  const result = await transcribeAudioBuffer(audio, asr, logger, signal, { defaultChatPrompt: SPEECH_PROMPT });
  return result.text;
}

/**
 * 转写一段已下载的语音，直传失败时复用解码结果。服务连不上返回 { offline: true }。
 */
export async function transcribeVoice(
  audio: VoiceAudio,
  asr: AsrConfig,
  logger: Logger,
  signal?: AbortSignal,
): Promise<VoiceTranscript | { offline: true } | undefined> {
  try {
    const text = await requestTranscription(audio, asr, logger, signal);
    if (!text) return undefined;
    logger.debug(`im-qqbot: voice transcribed (${text.length} chars)`);
    return { text, duration: audio.duration };
  } catch (err) {
    if (signal?.aborted) throw err;
    logger.warn(`im-qqbot: voice transcription failed: ${err instanceof Error ? err.message : String(err)}`);
    return err instanceof AsrOfflineError ? { offline: true } : undefined;
  }
}
