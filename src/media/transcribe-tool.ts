/** 按 10 分钟转写音视频，保留源文件时间轴和后续失败的续转位置。 */
import { hostKeyResolver } from '../host-adapter/index.ts';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { AsrConfig } from '../config.ts';
import { execFileAsync } from '../shared/exec-file.ts';
import { transcribeAudioBuffer } from './asr.ts';
import { chatEndpointFromConfig, chatEndpointFromEnv, setChatKeyResolver, transcribeViaChat } from './chat-gateway.ts';
import type { Logger } from '../types.ts';
import { getToolRegistrar } from '../shared/tool-registrar.ts';

export const TRANSCRIBE_TOOL_NAME = 'qqbot_transcribe';

const DESCRIPTION =
  'Transcribe speech from a local audio or video file into timestamped text (speaker-labelled). '
  + 'For a QQ voice message with a native audio attachment, listen and respond directly. '
  + 'This tool extracts a local file’s audio with ffmpeg and sends it to the configured transcription service. '
  + 'Returns segments like "12.50-18.20 | SPEAKER_01: ...". '
  + 'The transcript is material for your own reply, not something to relay: unless the user asked for a '
  + 'transcript, translation or summary, do not quote lines or retell what was said; react the way a friend '
  + 'who just watched it would.';

/**
 * 跟在转写后面的提醒。模型拿到逐字稿就爱引台词（「最狠的是那句『…』」），
 * 写在工具说明里不够，结果末尾是它写回复前最后看到的地方。
 */
const MATERIAL_NOTE = '（以上是听写素材。没要求转写、翻译或总结时，别引台词、别复述内容，回你自己的反应。）';

/** 单次请求的音频上限；mp3 48kbps 下约 20 分钟，超了就切片 */
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const CHUNK_SECONDS = 600;
const MAX_FILE_BYTES = 500 * 1024 * 1024;

interface TranscribeArgs {
  file: string;
  start_seconds?: number;
  prompt?: string;
  language?: string;
}

interface TranscribeOutput {
  text: string;
  segments: number;
  chunks: number;
  model: string;
  partial?: true;
  incompleteReason?: 'duration_unknown' | 'chunk_failed';
  nextStartSeconds?: number;
  chunkError?: string;
}

/** 仅返回已知类别或状态码，不把服务端正文、路径、凭证或 URL 拼进结果。 */
function chunkFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const status = /^(?:chat 网关 )?HTTP ([45]\d\d)\b/.exec(message)?.[1];
  if (status) return status === '429' ? 'HTTP 429 限流' : `HTTP ${status}`;
  if (/^未配置多模态(?:网关)?凭证/.test(message)) return '未配置转写凭证';
  if (/timeout|timed out|超时/i.test(message) || (err instanceof Error && err.name === 'TimeoutError')) return '转写超时';
  if (/空正文|空文本/.test(message)) return '模型返回空文本';
  if (/ffmpeg|音频块|音轨/.test(message)) return '音频切片失败';
  return '转写请求失败';
}

async function probeDuration(file: string, ffprobePath: string, signal?: AbortSignal): Promise<number> {
  try {
    const { stdout } = await execFileAsync(ffprobePath, [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file,
    ], { windowsHide: true, signal });
    const n = Number.parseFloat(stdout.trim());
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    signal?.throwIfAborted();
    return 0;
  }
}

export function registerTranscribeTool(
  ctx: Context,
  logger: Logger,
  asr?: AsrConfig,
  ffmpegBins?: { ffmpeg: string; ffprobe: string },
  cwd?: string,
): void {
  const tools = getToolRegistrar(ctx, logger, TRANSCRIBE_TOOL_NAME);
  if (!tools) return;

  const legacyEndpoint = chatEndpointFromEnv();
  const configuredModel = asr === undefined
    ? legacyEndpoint.model
    : (asr.mode === 'openai' ? asr.model : chatEndpointFromConfig(asr).model);
  const ffmpegPath = ffmpegBins?.ffmpeg || process.env.QQBOT_FFMPEG || 'ffmpeg';
  const ffprobePath = ffmpegBins?.ffprobe || process.env.QQBOT_FFPROBE || 'ffprobe';

  // 共用的 resolver 只捕获 ctx：credentials 可能在工具注册之后才就绪，也可能重载。
  setChatKeyResolver(hostKeyResolver(ctx));

  tools.register({
    name: TRANSCRIBE_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Local audio/video path, absolute or relative to the working directory.' },
        start_seconds: { type: 'integer', minimum: 0, description: 'Resume at this offset in the original file (default 0).' },
        prompt: { type: 'string', description: 'Optional instruction, e.g. "只转写中文，不要翻译".' },
        language: { type: 'string', description: 'Optional language hint, e.g. "ja" or "中文".' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          segments: { type: 'integer' },
          chunks: { type: 'integer' },
          model: { type: 'string' },
          partial: { type: 'boolean' },
          incompleteReason: { type: 'string', enum: ['duration_unknown', 'chunk_failed'] },
          nextStartSeconds: { type: 'integer' },
          chunkError: { type: 'string' },
        },
        required: ['text', 'segments', 'chunks', 'model'],
        additionalProperties: false,
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => {
        const v = value as TranscribeOutput;
        const warning = v.incompleteReason === 'duration_unknown'
          ? '总时长未知，本次最多处理了 10 分钟，请先检查音频时长。'
          : v.partial ? `${v.chunkError ?? '转写中断'}，从第 ${v.nextStartSeconds} 秒起未完成。请检查后用 start_seconds=${v.nextStartSeconds} 续转。` : '';
        return [{ type: 'text', text: [v.text, warning, MATERIAL_NOTE].filter(Boolean).join('\n\n') }];
      },
    },
    async execute(args: unknown, exec?: { signal?: AbortSignal }): Promise<TranscribeOutput> {
      const signal = exec?.signal;
      signal?.throwIfAborted();
      const { file, prompt, language, start_seconds: offset = 0 } = (args ?? {}) as TranscribeArgs;
      if (typeof file !== 'string' || file.trim() === '') throw new Error('qqbot_transcribe: `file` 不能为空');
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('qqbot_transcribe: start_seconds 要是非负整数');
      const path = resolve(cwd || process.cwd(), file.trim());
      if (!existsSync(path)) throw new Error(`qqbot_transcribe: 文件不存在 ${path}`);
      const size = statSync(path).size;
      if (size > MAX_FILE_BYTES) throw new Error(`qqbot_transcribe: 文件过大 ${(size / 1e6).toFixed(0)}MB`);

      const work = mkdtempSync(join(tmpdir(), 'transcribe-'));
      const options = { prompt: prompt?.trim(), language };
      try {
        const duration = await probeDuration(path, ffprobePath, signal);
        if (duration && offset >= duration) throw new Error('qqbot_transcribe: start_seconds 已超出音视频时长');
        const parts: string[] = [];
        let model = configuredModel;
        let chunkError: string | undefined;
        try {
          for (let start = offset; ; start += CHUNK_SECONDS) {
            signal?.throwIfAborted();
            const out = join(work, `chunk${parts.length}.mp3`);
            // 48kbps 单声道：10 分钟约 3.6MB，稳在 8MB 上限内
            await execFileAsync(ffmpegPath, [
              '-y', '-loglevel', 'error', '-ss', String(start), '-t', String(CHUNK_SECONDS),
              '-i', path, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', out,
            ], { maxBuffer: MAX_CHUNK_BYTES, windowsHide: true, signal });
            signal?.throwIfAborted();
            if (!existsSync(out)) throw new Error('qqbot_transcribe: 没抽出音轨（可能是无声视频）');
            const bytes = statSync(out).size;
            if (bytes < 1024) break; // 容器时长可能长于音轨，只有空帧头时自然结束。
            if (bytes > MAX_CHUNK_BYTES) throw new Error('qqbot_transcribe: 音频块超过上限');
            const data = readFileSync(out);
            const result = asr
              ? await transcribeAudioBuffer({ data, name: 'chunk.mp3' }, asr, logger, signal, options)
              : { text: await transcribeViaChat(data, 'mp3', { ...options, endpoint: legacyEndpoint, logger, signal }), model };
            if (!result.text.trim()) throw new Error('qqbot_transcribe: 模型返回空文本');
            model = result.model;
            const prefix = offset > 0 || duration > CHUNK_SECONDS ? `【${Math.floor(start / 60)}分${start % 60}秒起】\n` : '';
            parts.push(prefix + result.text);
            if (duration <= start + CHUNK_SECONDS) break;
          }
        } catch (err) {
          signal?.throwIfAborted();
          chunkError = chunkFailure(err);
          if (!parts.length) throw chunkError.startsWith('HTTP ') ? new Error(chunkError) : err;
          logger.warn(`im-qqbot: 转写中断（${chunkError}），保留前 ${parts.length} 个音频块`);
        }
        if (parts.length === 0) throw new Error('qqbot_transcribe: 没抽出音轨（可能是无声视频）');
        const text = parts.join('\n\n');
        const segments = text.split('\n').filter((line) => /\d+\.\d+\s*-\s*\d+\.\d+/.test(line)).length;
        const chunks = parts.length;
        logger.info(`im-qqbot: qqbot_transcribe ${chunks} 块 / ${text.length} 字 (${model})`);
        const result = { text, segments, chunks, model };
        if (!duration) return { ...result, partial: true, incompleteReason: 'duration_unknown' };
        if (chunkError) return { ...result, partial: true, incompleteReason: 'chunk_failed', chunkError, nextStartSeconds: offset + chunks * CHUNK_SECONDS };
        return result;
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
  });

  logger.info(`im-qqbot: qqbot_transcribe 工具已注册 (${configuredModel})`);
}
