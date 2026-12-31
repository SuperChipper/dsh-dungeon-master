/**
 * 走 chat/completions 的多模态网关：音频转写、整段视频理解都从这里出去。
 *
 * 为什么不用 /audio/transcriptions 或视觉抽帧：
 * - opencode-go 的 mimo 是 chat 形态，没有单独的 ASR 端点；一个 OPENCODE_GO_API_KEY 覆盖全部。
 * - `video_url` + data URI 能直接吃整段 mp4（实测 115s / 3.7MB 原片 → 9.9s 返回、认得准），
 *   比在本地抽 8 帧靠谱，代价是 token：约 274 tokens/秒，10 分钟视频 ≈ 16 万。
 *
 * 两个坑（都踩过）：
 * 1. `reasoning_effort` 必须显式给 `"none"`。默认它会先「逐秒听一遍」再写结论，
 *    把 max_tokens 花在思考上、`content` 回 null。症状看着像 token 不够，调大 max_tokens 没用。
 * 2. opencode-go 网关缺 `x-opencode-session` 直接 400 MissingSessionID。
 */
import type { AsrConfig, VideoConfig } from '../config.ts';
import type { Logger } from '../types.ts';

export const DEFAULT_CHAT_BASE_URL = '';
export const DEFAULT_CHAT_MODEL = '';
export const DEFAULT_CHAT_KEY_REF = '';

/** 单次请求的音频上限（base64 后约 4/3）。wav 16k 单声道 ≈ 32 KB/s，16MB ≈ 8 分钟 */
export const DEFAULT_CHAT_MAX_BYTES = 16 * 1024 * 1024;

export const DEFAULT_CHAT_PROMPT =
  '逐句转写这段音频里的人声，保留时间轴，标注说话人（SPEAKER_00/01）。只输出转写结果，不要分析过程。';

/** 一个 chat 形态的多模态端点（音频转写 / 整段视频理解） */
export interface ChatEndpoint {
  baseUrl: string;
  model: string;
  keyRef: string;
  /** 可选直填密钥（优先于 keyRef）；留空按 keyRef 走 credentials / 环境变量 */
  apiKey?: string;
  /** reasoning_effort（默认 'none'；设为 'omit' 或 '-' 时不在请求体传该字段） */
  reasoningEffort?: string;
}

const OPENCODE_HOST_RE = /(?:^https?:\/\/)?(?:[^/]+\.)?opencode\.ai(?:\/|$)/i;

/** 仅向 opencode.ai 网关附带其要求的 x-opencode-session 与 user-agent，避免向第三方网关伪造请求头 */
export function isOpenCodeGatewayUrl(baseUrl: string): boolean {
  return OPENCODE_HOST_RE.test(baseUrl.trim());
}

export function chatEndpointFromEnv(): ChatEndpoint {
  return {
    baseUrl: (process.env.QQBOT_TRANSCRIBE_BASE_URL ?? DEFAULT_CHAT_BASE_URL).replace(/\/+$/, ''),
    model: process.env.QQBOT_TRANSCRIBE_MODEL ?? DEFAULT_CHAT_MODEL,
    keyRef: process.env.QQBOT_TRANSCRIBE_KEY_REF ?? DEFAULT_CHAT_KEY_REF,
  };
}

/** 结合插件配置与环境变量解析音频 chat 转写端点 */
export function chatEndpointFromConfig(asr?: Partial<AsrConfig>): ChatEndpoint {
  const apiKey = asr?.chatApiKey?.trim();
  return {
    baseUrl: (asr?.chatBaseUrl?.trim() || process.env.QQBOT_TRANSCRIBE_BASE_URL || DEFAULT_CHAT_BASE_URL).replace(/\/+$/, ''),
    model: asr?.chatModel?.trim() || process.env.QQBOT_TRANSCRIBE_MODEL || DEFAULT_CHAT_MODEL,
    keyRef: asr?.chatApiKeyEnv?.trim() || process.env.QQBOT_TRANSCRIBE_KEY_REF || DEFAULT_CHAT_KEY_REF,
    ...(apiKey ? { apiKey } : {}),
    reasoningEffort: asr?.chatReasoningEffort?.trim() || 'none',
  };
}

/**
 * 整段视频理解用的模型。
 *
 * 实测（2026-11-05，20 次/4 个片子）：mimo 20/20 都能看到视频，deepseek-v4.1-flash 有约 1/4 的请求
 * 会静默丢掉 video_url、回一段寒暄（"您可能还没有输入"）或者整段无关内容。宁可慢（12-55s）也不能瞎答。
 */
export const DEFAULT_VIDEO_MODEL = '';

/** 视频端点：网关和凭证同 chatEndpointFromEnv，只把模型换掉 */
export function videoEndpointFromEnv(): ChatEndpoint {
  const chat = chatEndpointFromEnv();
  return { ...chat, model: process.env.QQBOT_VIDEO_MODEL ?? (DEFAULT_VIDEO_MODEL || chat.model) };
}

/** 结合视频配置、ASR chat 配置与环境变量解析视频直传端点 */
export function videoEndpointFromConfig(video?: Partial<VideoConfig>, asr?: Partial<AsrConfig>): ChatEndpoint {
  const chat = chatEndpointFromConfig(asr);
  const directKey = video?.apiKey?.trim() || chat.apiKey;
  return {
    baseUrl: (video?.baseUrl?.trim() || process.env.QQBOT_VIDEO_BASE_URL || chat.baseUrl).replace(/\/+$/, ''),
    model: video?.model?.trim() || process.env.QQBOT_VIDEO_MODEL || asr?.chatModel?.trim() || DEFAULT_VIDEO_MODEL || chat.model,
    keyRef: video?.apiKeyEnv?.trim() || process.env.QQBOT_VIDEO_KEY_REF || chat.keyRef,
    ...(directKey ? { apiKey: directKey } : {}),
    reasoningEffort: video?.reasoningEffort?.trim() || chat.reasoningEffort || 'none',
  };
}

type KeyResolver = (ref: string) => Promise<string | undefined>;
let keyResolver: KeyResolver | undefined;

/**
 * 注入凭证解析器（bootstrap 注册工具时调一次）。
 * asr.ts 是纯模块、拿不到 ctx，所以走这个模块级的口子；没注入时退回同名环境变量。
 */
export function setChatKeyResolver(fn: KeyResolver | undefined): void {
  keyResolver = fn;
}

/** 可选凭证解析：先查 credentials 服务，再查环境变量，均无则返回 undefined */
export async function resolveOptionalKey(ref: string, resolve = keyResolver): Promise<string | undefined> {
  const trimmed = ref.trim();
  if (trimmed === '') return undefined;
  if (resolve !== undefined) {
    const value = await resolve(trimmed);
    if (value !== undefined && value !== '') return value;
  }
  const fromEnv = process.env[trimmed];
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : undefined;
}

export async function resolveChatKey(ref: string): Promise<string> {
  if (ref.trim() === '') {
    throw new Error('未配置多模态网关凭证名（请在 chatApiKeyEnv / video.apiKeyEnv / QQBOT_TRANSCRIBE_KEY_REF 指定环境变量或直填 apiKey）');
  }
  const resolved = await resolveOptionalKey(ref);
  if (resolved !== undefined) return resolved;
  throw new Error(`未配置多模态凭证 ${ref}（credentials 服务和环境变量均未找到）`);
}

export interface ChatCompletionOptions {
  endpoint?: ChatEndpoint;
  timeoutMs?: number;
  maxTokens?: number;
  logger?: Logger;
  signal?: AbortSignal;
}

/**
 * 发一次 chat/completions，返回第一条 message.content。
 * 空正文按错误处理：那几乎总是 reasoning 吃光了额度，不能当成「没有内容」静默吞掉。
 */
export async function chatCompletion(content: unknown[], options: ChatCompletionOptions = {}): Promise<string> {
  options.signal?.throwIfAborted();
  const endpoint = options.endpoint ?? chatEndpointFromEnv();
  if (endpoint.baseUrl.trim() === '' || endpoint.model.trim() === '') {
    throw new Error('未配置多模态 chat 网关地址或模型（请填写 asr.chatBaseUrl / asr.chatModel、video.baseUrl / video.model 或对应环境变量）');
  }
  const key = endpoint.apiKey?.trim() ? endpoint.apiKey.trim() : await resolveChatKey(endpoint.keyRef);
  options.signal?.throwIfAborted();
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 300000);
  const signal = options.signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, options.signal]);

  const effort = (endpoint.reasoningEffort ?? 'none').trim();
  const payload: Record<string, unknown> = {
    model: endpoint.model,
    stream: false,
    max_tokens: options.maxTokens ?? 4096,
    messages: [{ role: 'user', content }],
  };
  if (effort !== '' && effort !== 'omit' && effort !== '-') {
    // 默认关掉思考，免得把额度全花在「逐秒分析」上导致正文回 null；特殊网关可配 omit 跳过该字段
    payload.reasoning_effort = effort;
  }
  const body = JSON.stringify(payload);

  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
    'content-type': 'application/json',
  };
  if (isOpenCodeGatewayUrl(endpoint.baseUrl)) {
    headers['user-agent'] = 'opencode/0.1.0';
    // opencode-go 网关缺了它会 400 MissingSessionID
    headers['x-opencode-session'] = crypto.randomUUID();
  }

  const response = await fetch(`${endpoint.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body,
    signal,
  });
  signal.throwIfAborted();
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    signal.throwIfAborted();
    throw new Error(`chat 网关 HTTP ${response.status} ${detail.slice(0, 200)}`);
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  signal.throwIfAborted();
  const choice = data.choices?.[0];
  if (choice?.finish_reason === 'length') {
    throw new Error('chat 网关输出被截断（finish_reason=length，达到 max_tokens 上限）');
  }
  const text = choice?.message?.content ?? '';
  if (text.trim() === '') throw new Error('chat 网关返回空正文（多半是思考吃掉了额度，检查 reasoning_effort）');
  options.logger?.debug(
    `im-qqbot: chat ${endpoint.model} in=${data.usage?.prompt_tokens ?? '?'} out=${data.usage?.completion_tokens ?? '?'}`,
  );
  return text.trim();
}

export interface ChatTranscribeOptions extends ChatCompletionOptions {
  /** 转写指令；省略时用 DEFAULT_CHAT_PROMPT */
  prompt?: string;
  /** 语言提示，如 "ja"、"中文" */
  language?: string;
  maxBytes?: number;
}

/** 转写一段音频，返回模型给的正文。音频过大时抛错，由调用方决定切片还是不转 */
export async function transcribeViaChat(
  audio: Buffer,
  format: 'wav' | 'mp3',
  options: ChatTranscribeOptions = {},
): Promise<string> {
  const maxBytes = options.maxBytes ?? DEFAULT_CHAT_MAX_BYTES;
  if (audio.length > maxBytes) {
    throw new Error(
      `音频 ${(audio.length / 1e6).toFixed(1)}MB 超过单次上限 ${(maxBytes / 1e6).toFixed(0)}MB，`
      + '长音频请用 qqbot_transcribe（它带 ffmpeg 切片）',
    );
  }

  const base = options.prompt?.trim() ? options.prompt : DEFAULT_CHAT_PROMPT;
  const instruction = options.language === undefined ? base : `${base}\n（音频语言：${options.language}）`;
  return chatCompletion([
    { type: 'input_audio', input_audio: { data: audio.toString('base64'), format } },
    { type: 'text', text: instruction },
  ], options);
}

/**
 * 模型根本没收到视频时的典型话术。
 *
 * 这个网关偶发把 `video_url` 静默丢掉（不报错，模型照样回一段寒暄或完全无关的内容），
 * 比 4xx 更危险：不拦下来的话，调用方会把幻觉当成对视频的描述。命中就按失败处理，让它退回抽帧。
 */
const MISSED_VIDEO_RE = /没有(上传|提供)(任何)?(图片|视频)|您可能还没有(输入|上传)|请问您想咨询|请问有什么(可以|能)(帮|为)|把需要(改写|处理)的内容|no (image|video) (was )?(provided|attached)/i;

/**
 * 把整段视频交给模型看。
 *
 * 只测通过 `video_url` + data URI 这一种：`input_video` 会被网关拒（atlas 还没实现）。
 * 调用方负责先把体积压到上限内。
 */
export async function describeVideoViaChat(
  video: Buffer,
  prompt: string,
  options: ChatCompletionOptions = {},
): Promise<string> {
  const text = await chatCompletion([
    { type: 'video_url', video_url: { url: `data:video/mp4;base64,${video.toString('base64')}` } },
    { type: 'text', text: prompt },
  ], { timeoutMs: 600000, maxTokens: 8192, endpoint: videoEndpointFromEnv(), ...options });
  if (MISSED_VIDEO_RE.test(text)) {
    throw new Error(`视频没有送进模型（回的是寒暄）：${text.slice(0, 80)}`);
  }
  return text;
}
