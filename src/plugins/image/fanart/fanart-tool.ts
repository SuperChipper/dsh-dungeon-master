/**
 * qqbot_fanart — 候选挑图（pick）与按 tag 单抽（booru）。
 *
 * 模型看对比图挑一张，再用 qqbot_send_file 发出；发送成功后由 send-file 的回调
 * 把那张记为已发（markSentCandidate），没选中的候选下次还能抽到。
 */
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock, ImageBlock } from '@deepseek-ai/dsh-llm';
import type { VisionConfig } from '../../../config.ts';
import { loadNativeImageBlock, type AttachmentStoreLike } from '../../../media/native-image.ts';
import type { Logger } from '../../../types.ts';
import { getToolRegistrar } from '../../../shared/tool-registrar.ts';
import type { HttpGet } from './http.ts';
import { fetchBooruImage, sanitizeTags, type BooruFetchMode, type BooruFetchResult } from './booru-post.ts';
import { loadPool, pickFanart, type PickedCandidate, type PickResult, type PickSourceMode } from './pick.ts';
import type { FanartSeenStore } from './seen.ts';
import type { BooruPoolEntry, PixivPoolEntry } from './types.ts';

export const FANART_TOOL_NAME = 'qqbot_fanart';

const MAX_COUNT = 6;
const DEFAULT_COUNT = 3;
/** 对比图 / 单图进上下文的大小上限 */
const SHEET_MAX_BYTES = 5 * 1024 * 1024;
const MIN_EDGE_DEFAULT = 800;

interface FanartToolArgs {
  action?: 'pick' | 'booru';
  count?: number;
  cp?: string;
  source?: string;
  cp_only?: boolean;
  tags?: string;
  mode?: string;
  min_edge?: number;
}

type FanartResult =
  | ({ action: 'pick'; sheetImage?: ImageBlock } & PickResult)
  | ({ action: 'booru'; image?: ImageBlock } & BooruFetchResult);

export interface FanartToolDeps {
  get: HttpGet;
  seen: FanartSeenStore;
  /** pixiv-tags.json / fanart-tags.json 所在目录 */
  poolDir: string;
  candidatesDir: string;
}

function describeCandidate(c: PickedCandidate): string {
  const parts = [
    `#${c.index}`,
    c.source,
    c.cp ? `「${c.cp}」` : '随机百合',
    c.author ? `画师 ${c.author}` : undefined,
    c.bookmarks !== undefined ? `收藏 ${c.bookmarks}` : '收藏未知',
    `${c.width}x${c.height}`,
  ].filter(Boolean);
  return `${parts.join(' · ')}\n   path: ${c.path}\n   出处: ${c.pageUrl}`;
}

export function renderPickText(v: PickResult, sheetAttached: boolean): string {
  if (v.candidates.length === 0) {
    return `这次没抽到可用的候选。${v.failures.length ? `\n原因：${v.failures.join('；')}` : ''}`;
  }
  const lines = [`抽到 ${v.candidates.length} 张候选：`, ...v.candidates.map(describeCandidate)];
  if (v.sheetPath) {
    lines.push(sheetAttached
      ? `对比图（编号对应上面）已附在下面：${v.sheetPath}`
      : `对比图（编号对应上面）：${v.sheetPath}，先看这张再挑。`);
  }
  lines.push('挑一张用 qqbot_send_file 发（caption 带出处链接）；只有发出去的那张会记为已发。');
  if (v.failures.length) lines.push(`部分查询失败：${v.failures.join('；')}`);
  return lines.join('\n');
}

function renderBooruFetchText(result: BooruFetchResult, imageAttached: boolean): string {
  if (!result.ok) return `没取到可发的图：${result.reason}。这一轮不要发任何消息。`;
  const lines = [
    `取到 post ${result.id}（${result.width}x${result.height}，${Math.round(result.bytes / 1024)}KB）`,
    `path: ${result.path}`,
    `出处: ${result.pageUrl}`,
  ];
  if (result.sourceUrl !== undefined) lines.push(`原帖: ${result.sourceUrl}`);
  if (result.author !== undefined) lines.push(`画师: ${result.author}`);
  if (result.tags.length > 0) lines.push(`tags: ${result.tags.slice(0, 24).join(' ')}`);
  lines.push(imageAttached ? '图见下方，直接拿 path 调 qqbot_send_file，caption 一两句中文。' : '拿 path 调 qqbot_send_file，caption 一两句中文。');
  return lines.join('\n');
}

const DESCRIPTION =
  'Fan-art finder returning local path(s) for `qqbot_send_file` (auto-marked seen): "pick" fetches couple candidates + contact sheet; "booru" downloads 1 unseen safebooru image by `tags`.';

export function registerFanartTool(
  ctx: Context,
  config: { vision: Pick<VisionConfig, 'native'> },
  deps: FanartToolDeps,
  logger: Logger,
): void {
  const tools = getToolRegistrar(ctx, logger, FANART_TOOL_NAME);
  if (!tools) return;
  const attachments = ctx.get('attachments') as AttachmentStoreLike | undefined;

  tools.register({
    name: FANART_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['pick', 'booru'],
        },
        count: { type: 'integer', description: `pick: 1-${MAX_COUNT} (default ${DEFAULT_COUNT}).` },
        cp: { type: 'string', description: 'pick: couple name from pool (omit to mix).' },
        source: { type: 'string', enum: ['mix', 'pixiv', 'booru'], description: 'pick: default mix.' },
        cp_only: { type: 'boolean', description: 'pick: booru couple pool only (default false).' },
        tags: { type: 'string', description: 'booru: required safebooru tag query.' },
        mode: { type: 'string', enum: ['latest', 'random'], description: 'booru: default random.' },
        min_edge: { type: 'integer', description: `booru: min shorter side px (default ${MIN_EDGE_DEFAULT}).` },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: unknown, result: FanartResult): ContentBlock[] => {
        const image = result.action === 'booru' ? result.image : result.sheetImage;
        const text = result.action === 'booru'
          ? renderBooruFetchText(result, image !== undefined)
          : renderPickText(result, image !== undefined);
        return image === undefined ? [{ type: 'text', text }] : [{ type: 'text', text }, image];
      },
    },
    async execute(args: unknown): Promise<FanartResult> {
      const input = (args ?? {}) as FanartToolArgs;
      if (input.action === 'booru') {
        const tags = sanitizeTags(input.tags);
        if (tags === undefined) {
          return { action: 'booru', ok: false, reason: 'tags 为空或过长' };
        }
        const mode: BooruFetchMode = input.mode === 'latest' ? 'latest' : 'random';
        const minEdge = typeof input.min_edge === 'number' && Number.isFinite(input.min_edge)
          ? Math.min(2000, Math.max(400, Math.floor(input.min_edge)))
          : MIN_EDGE_DEFAULT;
        const started = Date.now();
        const result = await fetchBooruImage({ tags, mode }, {
          get: deps.get,
          candidatesDir: deps.candidatesDir,
          seen: deps.seen.load('booru'),
          minEdge,
        });
        let image: ImageBlock | undefined;
        if (result.ok && config.vision.native && attachments?.saveImage) {
          image = await loadNativeImageBlock(attachments, result.path, SHEET_MAX_BYTES).catch(() => undefined);
        }
        logger.info(
          `im-qqbot: qqbot_fanart(booru) ${mode} ${tags} → ${result.ok ? result.id : result.reason}（${Date.now() - started}ms）`,
        );
        return { action: 'booru', ...result, ...(image === undefined ? {} : { image }) };
      }

      if (input.action !== 'pick') {
        throw new Error(`qqbot_fanart: 不支持的 action="${String(input.action)}"`);
      }

      const n = typeof input.count === 'number' && Number.isFinite(input.count)
        ? Math.min(MAX_COUNT, Math.max(1, Math.floor(input.count)))
        : DEFAULT_COUNT;
      const mode: PickSourceMode = input.source === 'pixiv' || input.source === 'booru' ? input.source : 'mix';
      const started = Date.now();
      const result = await pickFanart(
        { count: n, ...(typeof input.cp === 'string' && input.cp.trim() ? { cp: input.cp.trim() } : {}), source: mode, cpOnly: input.cp_only === true },
        {
          get: deps.get,
          seen: deps.seen,
          pixivPool: loadPool<PixivPoolEntry>(join(deps.poolDir, 'pixiv-tags.json'), (e) => !!e.name && !!e.words),
          booruPool: loadPool<BooruPoolEntry>(join(deps.poolDir, 'fanart-tags.json'), (e) => !!e.name && !!e.tags),
          candidatesDir: deps.candidatesDir,
        },
      );
      let sheetImage: ImageBlock | undefined;
      if (config.vision.native && attachments?.saveImage && result.sheetPath) {
        sheetImage = await loadNativeImageBlock(attachments, result.sheetPath, SHEET_MAX_BYTES).catch(() => undefined);
      }
      logger.info(
        `im-qqbot: qqbot_fanart(pick) ${result.candidates.length}/${n} 张，用时 ${Date.now() - started}ms`
        + (result.failures.length ? `，失败: ${result.failures.join('；')}` : ''),
      );
      return { action: 'pick', ...result, ...(sheetImage !== undefined ? { sheetImage } : {}) };
    },
  });
  logger.info(`im-qqbot: ${FANART_TOOL_NAME} 工具已注册`);
}
