/**
 * 内置 qqbot_speak 工具 — 统一语音合成与 QQ 语音泡投递壳。
 *
 * 合成优先级链：
 *   1. 外部 Cordis 插件通过 `ctx.qqbot.registerTtsProvider()` 注册的 Provider（默认 priority=100）；
 *   2. 内置通用协议驱动：`mode="openai"`（POST /audio/speech）或 `mode="webhook"`（通用 HTTP tts/v1）；
 *   3. 免费兜底驱动：`edge-tts`（当 mode="edge" 或 fallbackToEdge !== false 时生效）。
 *
 * QQ 语音不支持 caption，后续文字由出站队列留出间隔后独立发送。
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { execFileAsync } from '../shared/exec-file.ts';
import { defaultEnvFiles } from '../shared/paths.ts';
import { SPEAK_DEFAULTS, type ImQQBotConfig, type SpeakConfig } from '../config.ts';
import type { DshAgent, SessionManager } from '../session/index.ts';
import type { QQBotSessionInfo, QQBotTtsProvider, QQBotTtsRequest, QQBotTtsResult } from '../gateway/public-service.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import { resolveOptionalKey } from './chat-gateway.ts';
import { resolveTmpDir } from './tmp-dir.ts';
import { parseTarget, withFreshReplyTarget } from './send-file-tool.ts';
import { VOICE_REPLY_REMINDER, VOICE_REPLY_TOOL_HINT } from './voice-reply.ts';

/** 工具名（qqbot 前缀避免与其他通道的同名工具冲突） */
export const SPEAK_TOOL_NAME = 'qqbot_speak';

const DESCRIPTION =
  'Synthesize speech and send it as a real QQ voice bubble (`qqbot_speak`), automatically using the current persona\'s voice. '
  + 'Call this whenever the user asks you to speak out loud, send a voice message, shout/yell/call out, read/recite text aloud, or voice-act a line '
  + '(e.g. "发语音", "说句话听听", "开麦/出声", "大喊/喊一声/吼一声/叫一声", "喵/汪一声", "念一下/读出来/朗读/背一段", "配音/用你的声音说/讲故事给我听") — '
  + 'do NOT substitute plain-text onomatopoeia or copy-pasted text when the user wants to hear your voice. '
  + 'Do NOT put code, shell commands, URLs, raw error logs, or text meant for copy-pasting inside `text`. '
  + VOICE_REPLY_TOOL_HINT;

/** 常用 edge-tts 音色（只是提示，允许传任意音色名） */
const VOICE_HINTS = [
  'zh-CN-XiaoyiNeural（少女音，默认）',
  'zh-CN-XiaoxiaoNeural（通用女声）',
  'zh-CN-XiaomoNeural（偏温柔）',
  'zh-CN-XiaoshuangNeural（更幼）',
  'zh-CN-YunxiNeural（男声）',
].join('、');

interface VoiceSenderLike {
  sendVoice(target: ReplyTarget, source: { localPath?: string }): Promise<{ upload: { file_uuid: string }; message?: { id?: string } }>;
}

interface ToolsRegistryLike {
  register(definition: unknown): unknown;
}

interface CredentialsLike {
  resolve(ref: string): Promise<{ value: string } | undefined>;
}

export interface RegisterSpeakToolOptions {
  /** 仅测试注入：覆盖默认读取的插件 .env.local / .env 路径，避免单测误读本机环境文件 */
  envFiles?: readonly string[];
  /** 动态读取通过 ctx.qqbot.registerTtsProvider() 挂载的外部 TTS Provider（按优先级降序） */
  getExternalProviders?: () => readonly QQBotTtsProvider[];
  /** 解析当前 agent 对应的 QQ 会话信息（传给外部 Provider 与 Webhook context） */
  resolveSession?: (agent: unknown) => QQBotSessionInfo | undefined;
  /** 语音发出后的回调（用于归档朗读文本或记录引用索引，不影响语音投递） */
  onSent?: (target: ReplyTarget, spoken: string, result: unknown) => void;
}

const MAX_STYLE_CODE_POINTS = 200;
const MAX_QQ_VOICE_BYTES = 20 * 1024 * 1024;
const EXPLICIT_ROLE_RE = /^[A-Za-z0-9_-]{1,64}$/;

interface SpeakArgs {
  text: string;
  voice?: string;
  rate?: string;
  target?: string;
  lang?: string;
  role?: string;
  style?: string;
}

function lookupRoleVoice(roleVoices: Record<string, string> | undefined, key: string | undefined): string | undefined {
  if (roleVoices === undefined || key === undefined) return undefined;
  const needle = key.trim().toLowerCase();
  if (needle === '') return undefined;
  for (const [entryKey, entryVal] of Object.entries(roleVoices)) {
    if (entryKey.trim().toLowerCase() === needle && typeof entryVal === 'string' && entryVal.trim() !== '') {
      return entryVal.trim();
    }
  }
  return undefined;
}

function resolveEnvValueFromFiles(envFiles: readonly string[], keyRef: string): string | undefined {
  for (const file of envFiles) {
    try {
      if (!existsSync(file)) continue;
      const parsed = parseEnv(readFileSync(file, 'utf8'));
      const value = parsed[keyRef]?.trim();
      if (value) return value;
    } catch {
      // 忽略不可读或格式异常的环境文件
    }
  }
  return undefined;
}

async function resolveSpeakApiKey(
  ctx: Context,
  directKey: string | undefined,
  keyRef: string,
  envFiles: readonly string[],
): Promise<string | undefined> {
  const direct = directKey?.trim();
  if (direct) return direct;
  const credentials = ctx.get('credentials') as CredentialsLike | undefined;
  const fromCreds = (await credentials?.resolve(keyRef))?.value?.trim();
  if (fromCreds) return fromCreds;
  const fromEnv = (await resolveOptionalKey(keyRef))?.trim();
  if (fromEnv) return fromEnv;
  return resolveEnvValueFromFiles(envFiles, keyRef);
}

function validateStyle(style: unknown): string | undefined {
  if (style === undefined) return undefined;
  if (typeof style !== 'string' || style.trim() === '') {
    throw new Error('qqbot_speak: `style` 必须是非空的单行语气描述');
  }
  const normalized = style.trim();
  if ([...normalized].length > MAX_STYLE_CODE_POINTS) {
    throw new Error(`qqbot_speak: \`style\` 最多 ${MAX_STYLE_CODE_POINTS} 个字符`);
  }
  if (/[\r\n]/.test(normalized)) {
    throw new Error('qqbot_speak: `style` 不能包含换行符');
  }
  return normalized;
}

/**
 * 把回复文本洗成适合朗读的样子。
 *
 * 代码块整段丢掉（念出来是噪音），链接换成「链接」两个字，
 * markdown 符号和多余换行也一并抹平——这些在耳朵里全是杂音。
 */
export function toSpeechText(raw: string): string {
  let text = raw;
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/`([^`]*)`/g, '$1');
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/https?:\/\/\S+/g, '链接');
  text = text.replace(/[*_~#>|]+/g, ' ');
  text = text.replace(/[ \t]*\n+[ \t]*/g, '，');
  text = text.replace(/[ \t]{2,}/g, ' ');
  return text.trim();
}

/** edge-tts 的候选调用方式：配置优先，否则按 edge-tts → python -m → py -m 依次试探 */
function resolveEdgeAttempts(config: SpeakConfig): { bin: string; prefix: string[] }[] {
  const configured = (config.command ?? '').trim();
  if (configured !== '') return [{ bin: configured, prefix: [] }];
  return [
    { bin: 'edge-tts', prefix: [] },
    { bin: 'python', prefix: ['-m', 'edge_tts'] },
    { bin: 'py', prefix: ['-m', 'edge_tts'] },
  ];
}

/** 用 edge-tts 合成 mp3 */
async function synthesizeEdge(
  config: SpeakConfig,
  text: string,
  voice: string,
  rate: string,
  outPath: string,
  logger: Logger,
  signal?: AbortSignal,
): Promise<void> {
  const attempts = resolveEdgeAttempts(config);
  const errors: string[] = [];

  for (const attempt of attempts) {
    signal?.throwIfAborted();
    const args = [
      ...attempt.prefix,
      '--voice', voice,
      ...(rate.trim() !== '' ? ['--rate', rate.trim()] : []),
      '--text', text,
      '--write-media', outPath,
    ];
    try {
      await execFileAsync(attempt.bin, args, {
        timeout: 240_000,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        ...(signal !== undefined ? { signal } : {}),
      });
      if (!existsSync(outPath)) throw new Error('合成结束但没有产出文件');
      return;
    } catch (err) {
      if (signal?.aborted) throw err;
      const e = err as NodeJS.ErrnoException & { stderr?: string };
      const reason = e.code === 'ENOENT'
        ? '命令不存在'
        : (e.stderr?.trim() || e.message || String(err));
      errors.push(`${attempt.bin}: ${reason}`);
      logger.warn(`im-qqbot: qqbot_speak 尝试 ${attempt.bin} 失败: ${reason}`);
    }
  }

  throw new Error(
    'qqbot_speak: 语音合成失败，没找到可用的 edge-tts。'
    + `已尝试 -> ${errors.join(' | ')}。`
    + '可用 config.speak.command 指定可执行文件，或先 pip install edge-tts。',
  );
}

/** 将 wav/ogg/任意音频文件或字节流经 ffmpeg 转为 QQ 语音使用的 MP3 */
async function convertAudioToMp3(
  source: { audio: Buffer; format: 'wav' | 'ogg' } | { localPath: string },
  outPath: string,
  ffmpegBin: string,
  speed = 1.0,
  signal?: AbortSignal,
): Promise<void> {
  let inputPath: string;
  let tempInput: string | undefined;
  if ('localPath' in source) {
    inputPath = source.localPath;
  } else {
    tempInput = outPath.replace(/\.mp3$/, `.${source.format}`);
    await writeFile(tempInput, source.audio);
    inputPath = tempInput;
  }
  try {
    const tempoArgs = speed !== 1.0 ? ['-af', `atempo=${speed}`] : [];
    await execFileAsync(
      ffmpegBin,
      ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, ...tempoArgs, '-codec:a', 'libmp3lame', '-q:a', '4', outPath],
      { timeout: 240_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...(signal !== undefined ? { signal } : {}) },
    );
  } finally {
    if (tempInput !== undefined) await rm(tempInput, { force: true }).catch(() => {});
  }
  if (!existsSync(outPath)) throw new Error('转 mp3 没有产出文件');
}

function inferAudioFormat(contentType: string, fallback: 'mp3' | 'wav' | 'ogg' = 'mp3'): 'mp3' | 'wav' | 'ogg' {
  const ct = contentType.toLowerCase();
  if (ct.includes('wav') || ct.includes('wave')) return 'wav';
  if (ct.includes('ogg') || ct.includes('opus')) return 'ogg';
  if (ct.includes('mpeg') || ct.includes('mp3')) return 'mp3';
  return fallback;
}

function resolveOpenAiSpeechUrl(endpoint: string): string {
  const base = endpoint.trim().replace(/\/+$/, '');
  if (base === '') throw new Error('speak.endpoint 不能为空（OpenAI TTS 模式）');
  return /\/audio\/speech$/i.test(base) ? base : `${base}/audio/speech`;
}

/** 标准 OpenAI /audio/speech 通用驱动 */
async function synthesizeOpenAiSpeech(
  ctx: Context,
  speak: SpeakConfig,
  req: QQBotTtsRequest,
  resolvedVoice: string,
  envFiles: readonly string[],
): Promise<QQBotTtsResult> {
  req.signal?.throwIfAborted();
  const url = resolveOpenAiSpeechUrl(speak.endpoint);
  const keyRef = speak.apiKeyEnv.trim() || 'OPENAI_API_KEY';
  const apiKey = await resolveSpeakApiKey(ctx, speak.apiKey, keyRef, envFiles);
  const timeoutSignal = AbortSignal.timeout(speak.timeoutMs || SPEAK_DEFAULTS.timeoutMs);
  const reqSignal = req.signal === undefined ? timeoutSignal : AbortSignal.any([req.signal, timeoutSignal]);

  const model = speak.model.trim() || 'tts-1';
  const voice = resolvedVoice || 'alloy';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'audio/mpeg, audio/wav, audio/ogg',
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
  const body: Record<string, unknown> = {
    model,
    input: req.text,
    voice,
    response_format: 'mp3',
    ...(speak.speed !== 1.0 ? { speed: speak.speed } : {}),
  };

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: reqSignal,
  });
  reqSignal.throwIfAborted();
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    reqSignal.throwIfAborted();
    throw new Error(`OpenAI TTS 返回 ${res.status}: ${detail.slice(0, 200)}`);
  }
  const audio = Buffer.from(await res.arrayBuffer());
  reqSignal.throwIfAborted();
  if (audio.length < 256) throw new Error('OpenAI TTS 返回的音频过小');
  const format = inferAudioFormat(res.headers.get('content-type') ?? '', 'mp3');
  return { audio, format, label: `openai:${voice}` };
}

/** 通用 Webhook HTTP tts/v1 驱动（204/404/501 表示跳过并进入回退链） */
async function synthesizeWebhook(
  ctx: Context,
  speak: SpeakConfig,
  req: QQBotTtsRequest,
  resolvedVoice: string | undefined,
  envFiles: readonly string[],
): Promise<QQBotTtsResult | undefined> {
  req.signal?.throwIfAborted();
  const url = speak.endpoint.trim();
  if (url === '') throw new Error('speak.endpoint 不能为空（Webhook TTS 模式）');
  const keyRef = speak.apiKeyEnv.trim() || 'QQBOT_TTS_API_KEY';
  const apiKey = await resolveSpeakApiKey(ctx, speak.apiKey, keyRef, envFiles);
  const timeoutSignal = AbortSignal.timeout(speak.timeoutMs || SPEAK_DEFAULTS.timeoutMs);
  const reqSignal = req.signal === undefined ? timeoutSignal : AbortSignal.any([req.signal, timeoutSignal]);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'audio/mpeg, audio/wav, audio/ogg, application/json',
    'X-QQBot-Protocol': 'tts/v1',
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
  const payload = {
    text: req.text,
    personaId: req.personaId,
    ...(resolvedVoice ? { voice: resolvedVoice } : {}),
    ...(req.role ? { role: req.role } : {}),
    ...(req.lang ? { lang: req.lang } : {}),
    ...(req.style ? { style: req.style } : {}),
    ...(req.rate ? { rate: req.rate } : {}),
    speed: speak.speed,
    ...(req.session ? { context: { scope: req.session.scope, peerId: req.session.peerId } } : {}),
  };

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: reqSignal,
  });
  reqSignal.throwIfAborted();
  if (res.status === 204 || res.status === 404 || res.status === 501) {
    return undefined;
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    reqSignal.throwIfAborted();
    throw new Error(`TTS Webhook 返回 ${res.status}: ${detail.slice(0, 200)}`);
  }
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.toLowerCase().includes('application/json')) {
    throw new Error('TTS Webhook 必须直接返回音频二进制（audio/mpeg / audio/wav / audio/ogg），不支持返回 JSON 路径');
  }
  const audio = Buffer.from(await res.arrayBuffer());
  reqSignal.throwIfAborted();
  if (audio.length < 256) throw new Error('TTS Webhook 返回的音频过小');
  const format = inferAudioFormat(contentType, 'mp3');
  const providerTag = res.headers.get('x-tts-provider')?.trim();
  const label = providerTag || resolvedVoice || req.personaId || 'webhook';
  return { audio, format, label };
}

async function materializeTtsResult(
  result: QQBotTtsResult,
  outPath: string,
  ffmpegBin: string,
  signal?: AbortSignal,
): Promise<{ path: string; owned: boolean }> {
  if ('localPath' in result) {
    const fmt = result.format ?? (result.localPath.toLowerCase().endsWith('.mp3') ? 'mp3' : 'wav');
    if (fmt === 'mp3') {
      if (!existsSync(result.localPath)) throw new Error(`TTS Provider 返回的本地文件不存在: ${result.localPath}`);
      return { path: result.localPath, owned: false };
    }
    await convertAudioToMp3({ localPath: result.localPath }, outPath, ffmpegBin, 1.0, signal);
    return { path: outPath, owned: true };
  }
  if (result.audio.length < 256) throw new Error('TTS Provider 返回的音频过小');
  if (result.format === 'mp3') {
    await writeFile(outPath, result.audio);
    return { path: outPath, owned: true };
  }
  await convertAudioToMp3({ audio: result.audio, format: result.format }, outPath, ffmpegBin, 1.0, signal);
  return { path: outPath, owned: true };
}

/** 注册 qqbot_speak 工具（tools 服务缺失时优雅降级，不阻断插件启动） */
export function registerSpeakTool(
  ctx: Context,
  bot: VoiceSenderLike,
  manager: SessionManager,
  config: ImQQBotConfig,
  logger: Logger,
  options?: RegisterSpeakToolOptions,
): void {
  const tools = ctx.get('tools') as ToolsRegistryLike | undefined;
  if (!tools?.register) {
    logger.warn('im-qqbot: tools 服务不可用，qqbot_speak 工具未注册');
    return;
  }

  const speak: SpeakConfig = { ...SPEAK_DEFAULTS, ...config.speak };
  const envFiles = options?.envFiles ?? (process.env.VITEST ? [] : defaultEnvFiles());
  const outDir = join(resolveTmpDir(config), 'voice');

  const definition = {
    name: SPEAK_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description:
            `Only the exact spoken words/interjections to say out loud (plain text, up to ${speak.maxChars} chars; markdown/code blocks are stripped). `
            + 'Use natural punctuation/elongation for emotion (e.g. "喂——！听见没有！"), and NEVER include bracketed or asterisk stage directions '
            + 'like "（大声喊）", "[大喊]", or "*深吸一口气*" in `text` because TTS will read them literally. Put delivery cues in `style` instead.',
        },
        voice: {
          type: 'string',
          description: `Optional voice ID / edge-tts voice name. Omit to use the active persona voice or default (${VOICE_HINTS}).`,
        },
        rate: {
          type: 'string',
          description: 'Optional speech-rate delta such as "+10%" or "-5%". Defaults to config.speak.rate.',
        },
        lang: {
          type: 'string',
          enum: ['zh', 'ja', 'en'],
          description: 'Optional language hint for external/webhook voice services. Ignored by edge-tts.',
        },
        role: {
          type: 'string',
          description: 'Optional voice role only outside QQ sessions (e.g. Web with an explicit target). '
            + 'In QQ, omit it: the current conversation persona chooses the voice.',
        },
        style: {
          type: 'string',
          description: `Optional one-line delivery direction, e.g. "放开嗓子大声喊出来" or "忍着笑自嘲，句尾收住" (up to ${MAX_STYLE_CODE_POINTS} chars, single line). `
            + 'Keep it separate from text; external/webhook TTS services may use it and edge-tts ignores it safely.',
        },
        target: {
          type: 'string',
          description: 'Optional send target as "c2c:openid" or "group:openid". Omit to speak into the current conversation.',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          voice: { type: 'string' },
          backend: { type: 'string' },
          chars: { type: 'integer' },
          fileSize: { type: 'integer' },
          target: { type: 'string' },
          fileUuid: { type: 'string' },
          messageId: { type: 'string' },
        },
        required: ['voice', 'chars', 'fileSize', 'target', 'fileUuid'],
        additionalProperties: false,
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => {
        const v = value as { voice: string; backend?: string; chars: number; target: string };
        const engine = v.backend && v.backend !== 'edge-tts'
          ? `${v.backend}（${v.voice}）`
          : `edge-tts，${v.voice}`;
        return [{
          type: 'text',
          text: `已发送语音（${v.chars} 字，${engine}）→ ${v.target}。`
            + VOICE_REPLY_REMINDER,
        }];
      },
    },
    async execute(args: unknown, exec: { signal: AbortSignal; agent?: unknown }): Promise<Record<string, unknown>> {
      const { text, voice, rate, target, lang, role, style } = args as SpeakArgs;
      if (typeof text !== 'string' || text.trim().length === 0) {
        throw new Error('qqbot_speak: `text` 不能为空');
      }

      const spoken = toSpeechText(text);
      if (spoken.length === 0) {
        throw new Error('qqbot_speak: 洗掉代码块和链接后没有可朗读的内容');
      }
      if (spoken.length > speak.maxChars) {
        throw new Error(
          `qqbot_speak: 文本 ${spoken.length} 字超过上限 ${speak.maxChars} 字（QQ 语音单条上限 20MB，约 4～5 分钟），请精简后再念`,
        );
      }

      const deliveryStyle = validateStyle(style);
      const caller = exec.agent === undefined ? undefined : manager.findByAgent(exec.agent as DshAgent);
      let normalizedExplicitRole: string | undefined;
      if (role !== undefined) {
        if (typeof role !== 'string' || !EXPLICIT_ROLE_RE.test(role.trim())) {
          throw new Error('qqbot_speak: `role` 必须是非空字母/数字/下划线/短横线标识');
        }
        if (caller !== undefined) {
          throw new Error('qqbot_speak: QQ 会话的音色由当前人设决定，请省略 `role`');
        }
        normalizedExplicitRole = role.trim();
      }

      // 1. 解析发送目标：显式 target > 当前会话
      let replyTarget: ReplyTarget | undefined;
      if (target !== undefined && target !== '') {
        replyTarget = parseTarget(target);
        if (replyTarget === undefined) {
          throw new Error(`qqbot_speak: target 格式错误，需要 c2c:openid 或 group:openid，收到: ${target}`);
        }
      } else {
        replyTarget = caller?.replyTarget;
      }
      if (replyTarget === undefined) {
        throw new Error('qqbot_speak: 无法确定发送目标，请显式传 target 参数');
      }
      replyTarget = withFreshReplyTarget(replyTarget);

      // 2. 组装统一的 QQBotTtsRequest，按优先级遍历：外部 Cordis Provider → openai/webhook → edge-tts
      exec.signal.throwIfAborted();
      const explicitVoice = typeof voice === 'string' && voice.trim() !== '' ? voice.trim() : undefined;
      const edgeVoice = explicitVoice ?? speak.voice;
      const useRate = typeof rate === 'string' ? rate : speak.rate;
      const langHint = typeof lang === 'string' ? lang : undefined;
      const sessionInfo = options?.resolveSession?.(exec.agent);
      const personaId = sessionInfo?.personaId
        ?? (caller === undefined ? undefined : manager.personaStore?.currentId(caller.peerId, caller.scope))
        ?? normalizedExplicitRole
        ?? 'default';
      const personaVoiceId = sessionInfo?.personaVoiceId
        ?? (caller === undefined
          ? undefined
          : (!personaId || personaId === 'default'
            ? manager.personaStore?.defaultPersona?.(caller.scope)?.voiceId
            : manager.personaStore?.current?.(caller.peerId, caller.scope)?.voiceId));

      const lookupKey = caller !== undefined ? personaId : normalizedExplicitRole;
      const mappedVoice = explicitVoice
        ?? lookupRoleVoice(speak.roleVoices, lookupKey)
        ?? personaVoiceId?.trim()
        ?? (speak.defaultVoice.trim() || undefined);

      const ttsReq: QQBotTtsRequest = {
        text: spoken,
        personaId,
        ...(personaVoiceId ? { personaVoiceId } : {}),
        ...(mappedVoice ? { voice: mappedVoice } : {}),
        ...(normalizedExplicitRole ? { role: normalizedExplicitRole } : {}),
        ...(langHint ? { lang: langHint } : {}),
        ...(deliveryStyle ? { style: deliveryStyle } : {}),
        rate: useRate,
        speed: speak.speed,
        ...(sessionInfo ? { session: sessionInfo } : {}),
        signal: exec.signal,
      };

      const ffmpegBin = manager.ffmpegPath || config.video?.ffmpegPath?.trim() || 'ffmpeg';
      await mkdir(outDir, { recursive: true });
      const outPath = join(outDir, `say-${randomUUID()}.mp3`);
      let finalPath = outPath;
      let ownedFinalPath = true;
      let backend = '';
      let voiceLabel = mappedVoice ?? edgeVoice;
      const errors: string[] = [];

      // 2a. 外部 Cordis 注册的 TTS Provider（按 priority 降序）
      const externalProviders = options?.getExternalProviders?.() ?? [];
      for (const provider of externalProviders) {
        exec.signal.throwIfAborted();
        try {
          const produced = await provider.synthesize(ttsReq);
          if (produced === undefined) continue;
          const materialized = await materializeTtsResult(produced, outPath, ffmpegBin, exec.signal);
          finalPath = materialized.path;
          ownedFinalPath = materialized.owned;
          backend = provider.id;
          voiceLabel = produced.label?.trim() || mappedVoice || personaId;
          break;
        } catch (err) {
          if (exec.signal.aborted) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${provider.id}: ${msg}`);
          logger.warn(`im-qqbot: qqbot_speak 外部 TTS Provider "${provider.id}" 失败，尝试回退: ${msg}`);
        }
      }

      // 2b. 内置通用协议驱动（openai / webhook）
      if (backend === '' && (speak.mode === 'openai' || speak.mode === 'webhook')) {
        if (speak.endpoint.trim() !== '') {
          try {
            const produced = speak.mode === 'openai'
              ? await synthesizeOpenAiSpeech(ctx, speak, ttsReq, mappedVoice ?? '', envFiles)
              : await synthesizeWebhook(ctx, speak, ttsReq, mappedVoice, envFiles);
            if (produced !== undefined) {
              const materialized = await materializeTtsResult(produced, outPath, ffmpegBin, exec.signal);
              finalPath = materialized.path;
              ownedFinalPath = materialized.owned;
              backend = speak.mode;
              voiceLabel = produced.label?.trim() || mappedVoice || speak.mode;
            }
          } catch (err) {
            if (exec.signal.aborted) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`${speak.mode}: ${msg}`);
            logger.warn(`im-qqbot: qqbot_speak ${speak.mode} 合成失败，尝试降级: ${msg}`);
          }
        } else {
          const msg = `speak.mode="${speak.mode}" 但未填写 speak.endpoint`;
          errors.push(msg);
          logger.warn(`im-qqbot: qqbot_speak ${msg}`);
        }
      }

      // 2c. 兜底 edge-tts
      if (backend === '') {
        if (speak.mode !== 'edge' && speak.fallbackToEdge === false) {
          throw new Error(
            `qqbot_speak: 所有外部/配置语音后端均未产出音频且已关闭 edge-tts 回退${errors.length > 0 ? `（${errors.join(' | ')}）` : ''}`,
          );
        }
        await synthesizeEdge(speak, spoken, edgeVoice, useRate, outPath, logger, exec.signal);
        finalPath = outPath;
        ownedFinalPath = true;
        backend = 'edge-tts';
        voiceLabel = edgeVoice;
      }

      exec.signal.throwIfAborted();
      const info = await stat(finalPath);
      if (info.size > MAX_QQ_VOICE_BYTES) {
        if (ownedFinalPath) await rm(finalPath, { force: true }).catch(() => {});
        throw new Error(
          `qqbot_speak: 生成的音频体积 ${(info.size / (1024 * 1024)).toFixed(1)}MB 超过 QQ 语音 20MB 上限，请缩短文本后再试`,
        );
      }

      // 3. 发送
      exec.signal.throwIfAborted();
      const result = await bot.sendVoice(replyTarget, { localPath: finalPath });
      logger.info(
        `im-qqbot: qqbot_speak 合成并发送 ${spoken.length} 字（${voiceLabel}/${backend}`
        + `${langHint !== undefined ? `/${langHint}` : ''}，${info.size} bytes）`
        + ` → ${replyTarget.scope}:${replyTarget.targetId}`,
      );
      try {
        options?.onSent?.(replyTarget, spoken, result);
      } catch (err) {
        logger.warn(`im-qqbot: qqbot_speak 发送后回调失败: ${err instanceof Error ? err.message : String(err)}`);
      }

      return {
        voice: voiceLabel,
        backend,
        chars: spoken.length,
        fileSize: info.size,
        target: `${replyTarget.scope}:${replyTarget.targetId}`,
        fileUuid: result.upload.file_uuid,
        ...(result.message?.id !== undefined ? { messageId: result.message.id } : {}),
      };
    },
  };

  tools.register(definition);
  const modeDesc = speak.mode === 'edge'
    ? `edge-tts(${speak.voice})`
    : `${speak.mode}${speak.endpoint ? `(${speak.endpoint})` : '(未填endpoint)'}${speak.fallbackToEdge ? '+edge兜底' : ''}`;
  logger.info(`im-qqbot: qqbot_speak 工具已注册（${modeDesc}，支持 ctx.qqbot 外部 Provider 扩展）`);
}
