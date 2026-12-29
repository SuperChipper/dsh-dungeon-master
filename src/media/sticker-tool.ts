/**
 * L1 高内聚统一表情工具 — qqbot_sticker。
 *
 * 将原来的 `qqbot_save_sticker`（情绪触发入库）和 `qqbot_match_sticker`
 * （按 SHA-256 查找本地表情库）按 `action` 收口为单工具，复用同一套 StickerStore。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { Logger } from '../types.ts';
import { StickerStore, type SaveStickerResult } from './sticker-store.ts';

export const STICKER_TOOL_NAME = 'qqbot_sticker';

export type StickerIdentityFor = (agent: unknown) => { privateOwner: boolean; stickerPrefix: string };

/** 只认宿主传入的 agent。无绑定时按普通来源、默认人设处理。 */
export function stickerIdentity(agent: unknown, identityFor?: StickerIdentityFor) {
  const identity = agent == null ? undefined : identityFor?.(agent);
  return { privateOwner: identity?.privateOwner === true, stickerPrefix: identity?.stickerPrefix };
}

const DESCRIPTION =
  'Sticker collection: "save" stores a reusable mood image (SHA-256 dedup; never output XML sticker tags in text; call with empty text first if also replying); "match" checks earlier/quoted images against the library.';

interface ToolsRegistryLike {
  register(definition: unknown): unknown;
}

interface StickerArgs {
  action: 'save' | 'match';
  image: string;
  emotion?: string;
  look?: string;
  note?: string;
  file?: string;
}

interface MatchStickerOutput {
  matched: boolean;
  file?: string;
  emotion?: string;
  note?: string;
  bytes?: number;
  total?: number;
  message: string;
}

export function registerStickerTool(
  ctx: Context,
  store: StickerStore,
  logger: Logger,
  identityFor?: StickerIdentityFor,
): void {
  const tools = ctx.get('tools') as ToolsRegistryLike | undefined;
  if (!tools?.register) {
    logger.warn(`im-qqbot: tools 服务不可用，${STICKER_TOOL_NAME} 工具未注册`);
    return;
  }

  tools.register({
    name: STICKER_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['save', 'match'],
        },
        image: {
          type: 'string',
          description: 'Absolute image path (from `- Image:` line).',
        },
        emotion: {
          type: 'string',
          description: 'save(req): short mood label.',
        },
        look: {
          type: 'string',
          description: 'save(req): visual summary (<=40 Chinese chars).',
        },
        note: {
          type: 'string',
          description: 'save: optional 1-sentence note.',
        },
        file: {
          type: 'string',
          description: 'save: optional filename. The current persona prefix is applied automatically.',
        },
      },
      required: ['action', 'image'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: unknown, value: unknown): ContentBlock[] => [
        { type: 'text', text: (value as SaveStickerResult | MatchStickerOutput).message },
      ],
    },
    async execute(args: unknown, exec?: { agent?: unknown }): Promise<SaveStickerResult | MatchStickerOutput> {
      const { action, image, emotion, look, note, file } = (args ?? {}) as Partial<StickerArgs>;
      if (action !== 'save' && action !== 'match') {
        throw new Error('qqbot_sticker: `action` 必须是 "save" 或 "match"');
      }
      if (typeof image !== 'string' || image.trim().length === 0) {
        throw new Error('qqbot_sticker: `image` 必须是图片绝对路径');
      }

      const { privateOwner, stickerPrefix } = stickerIdentity(exec?.agent, identityFor);
      if (action === 'match') {
        const match = store.match(image.trim(), privateOwner);
        if (match === undefined) {
          return {
            matched: false,
            message: '表情库里没有完全相同的图片。先自己看图读出文字和模板（看不到原图或文字太小时再用 qqbot_describe_image），再用 web_search 查梗。',
          };
        }
        const extraNote = match.note !== undefined ? `；备注：${match.note}` : '';
        return {
          matched: true,
          file: match.file,
          emotion: match.emotion,
          ...(match.note !== undefined ? { note: match.note } : {}),
          bytes: match.bytes,
          total: match.total,
          message: `表情库命中「${match.emotion}」→ ${match.file}（${match.bytes} bytes，共 ${match.total} 条${extraNote}）。可用 qqbot_send_file 发出，或直接用这个情绪回应。`,
        };
      }

      if (typeof emotion !== 'string' || emotion.trim().length === 0) {
        throw new Error('qqbot_sticker: action="save" 时 `emotion` 必须是你此刻的情绪标签');
      }
      if (typeof look !== 'string' || look.trim().length === 0) {
        throw new Error('qqbot_sticker: action="save" 时 `look` 必须写清图里实际画的是什么');
      }
      return store.save({
        source: image.trim(),
        emotion,
        look,
        stickerPrefix,
        ...(typeof note === 'string' ? { note } : {}),
        ...(typeof file === 'string' ? { file } : {}),
      }, privateOwner);
    },
  });

  logger.info(`im-qqbot: ${STICKER_TOOL_NAME} 工具已注册`);
}
