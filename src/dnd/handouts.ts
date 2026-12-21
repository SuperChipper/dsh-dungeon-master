/** 玩家讲义是独立白名单：只有模组明确登记的图片/裁剪才能发出，不回退到书图或源文件。 */
import { lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadSharp } from '../shared/sharp.ts';
import { parseBaseImagePrefix, resolveAdventureImagePath } from './adaptation.ts';
import type { Adventure, MapRect } from './adventure.ts';

interface HandoutImage {
  image: string;
  /** 原图像素 [left, top, width, height]，绝不在越界时降级成整图。 */
  crop?: MapRect;
}

export interface Handout extends HandoutImage {
  id: string;
  title: string;
  /** 最多绑定一处。未绑定的讲义只供 DM 手动发放。 */
  room?: string;
  trigger?: string;
  npc?: string;
  auto?: boolean;
  grid?: { rows: number; cols: number };
  /** 按书写顺序取第一个命中的变体。省略 crop 时沿用主图的裁剪范围。 */
  variants?: Array<HandoutImage & { flag: string }>;
}

interface HandoutRefs {
  roomIds: Set<string>;
  triggerIds: Set<string>;
  npcIds: Set<string>;
  flagIds: Set<string>;
}

/** 只检查文件里的原始字段，不拒绝加载器随后挂载的只读底座。 */
export function validateHandoutRoots(data: Partial<Adventure>): void {
  if (data?.handouts !== undefined && (data.dir !== undefined || data.baseDirs !== undefined)) {
    throw new Error('讲义的 dir/baseDirs 只能由模组加载器指定');
  }
}

function validateImage(owner: string, source: HandoutImage): void {
  if (typeof source?.image !== 'string' || !source.image.trim()) throw new Error(`${owner} 缺少 image`);
  const crop = source.crop;
  if (crop !== undefined && (!Array.isArray(crop) || crop.length !== 4
    || !crop.every(Number.isSafeInteger) || crop[0] < 0 || crop[1] < 0 || crop[2] <= 0 || crop[3] <= 0)) {
    throw new Error(`${owner} 的 crop 要写成整数像素 [x, y, 宽, 高]，坐标非负、宽高为正`);
  }
}

export function validateHandouts(adv: Adventure, refs: HandoutRefs): void {
  if (adv.handouts === undefined) return;
  if (!Array.isArray(adv.handouts)) throw new Error(`模组 ${adv.id} 的 handouts 要是数组`);
  const seen = new Set<string>();
  for (const h of adv.handouts) {
    if (typeof h?.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(h.id) || seen.has(h.id)) {
      throw new Error(`模组 ${adv.id}：讲义 id 缺失、无效或重复: ${h?.id}`);
    }
    seen.add(h.id);
    const owner = `讲义 ${h.id}`;
    if (typeof h.title !== 'string' || !h.title.trim()) throw new Error(`${owner} 缺少 title`);
    if (h.auto !== undefined && typeof h.auto !== 'boolean') throw new Error(`${owner} 的 auto 要是布尔值`);
    if ([h.room, h.trigger, h.npc].filter((id) => id !== undefined).length > 1) {
      throw new Error(`${owner} 最多绑定 room、trigger、npc 之一`);
    }
    if (h.room !== undefined && !refs.roomIds.has(h.room)) throw new Error(`${owner} 指向不存在的房间 ${h.room}`);
    if (h.trigger !== undefined && !refs.triggerIds.has(h.trigger)) throw new Error(`${owner} 指向不存在的触发器 ${h.trigger}`);
    if (h.npc !== undefined && !refs.npcIds.has(h.npc)) throw new Error(`${owner} 指向不存在的 NPC ${h.npc}`);
    if (h.grid !== undefined && ![h.grid?.rows, h.grid?.cols].every((n) => Number.isInteger(n) && n >= 1 && n <= 256)) {
      throw new Error(`${owner} 的 grid.rows、grid.cols 必须是 1–256 的整数`);
    }
    validateImage(owner, h);
    if (h.variants !== undefined && !Array.isArray(h.variants)) throw new Error(`${owner} 的 variants 要是数组`);
    const flags = new Set<string>();
    for (const v of h.variants ?? []) {
      if (!refs.flagIds.has(v?.flag)) throw new Error(`${owner} 变体用了没声明的 flag「${v?.flag}」`);
      if (flags.has(v.flag)) throw new Error(`${owner} 变体 flag 重复: ${v.flag}`);
      flags.add(v.flag);
      validateImage(`${owner} 变体 ${v.flag}`, v);
    }
  }
}

// 与普通地图的警告不同，讲义必须拒发 DM 图；文件名含 player 也不能抵消显式 DM 标记。
const DM_MARK = /(?:^|[^a-z0-9])(?:dm|gm)(?:[^a-z0-9]|$)|(?:dm|gm)[-_ ]?map|map[-_ ]?(?:dm|gm)\b|dungeon[-_ ]?master|主持人版|城主版/i;
const RASTER = /\.(?:png|jpe?g|webp|avif|gif|tiff?)$/i;

function resolvePlayerImage(adv: Adventure, image: string): string {
  const prefix = parseBaseImagePrefix(image);
  const subPath = prefix?.subPath ?? image.trim();
  if (prefix && (!adv.baseDirs || !Object.hasOwn(adv.baseDirs, prefix.baseId))) {
    throw new Error(`引用了未挂载底座「${prefix.baseId}」`);
  }
  const root = prefix ? adv.baseDirs?.[prefix.baseId] : adv.dir;
  const file = resolveAdventureImagePath(adv, image);
  if (!root || !file || subPath.includes(':')) throw new Error('图片路径越出模组目录或无效');
  if (!RASTER.test(subPath)) throw new Error('讲义必须是位图');
  if (DM_MARK.test(subPath)) throw new Error('拒绝发送 DM 版地图');
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('图片不存在或不是文件');
  // Windows 的普通 realpathSync 可能保留 junction 别名。禁止越界，也禁止借目录内别名伪装 DM 图。
  const canonical = resolve(realpathSync.native(root), relative(root, file));
  if (relative(canonical, realpathSync.native(file)) !== '') throw new Error('讲义图片不能经过符号链接或越出模组目录');
  const stem = basename(file, extname(file)).toLowerCase();
  const playerNames = ['-', '_', '.', ' '].map((sep) => stem + sep + 'player');
  const sibling = readdirSync(dirname(file)).find((name) => RASTER.test(name)
    && playerNames.includes(basename(name, extname(name)).toLowerCase()));
  if (sibling) throw new Error(`同目录存在玩家版 ${sibling}，拒绝发送疑似 DM 版原图`);
  return file;
}

interface Source extends HandoutImage {
  grid?: Handout['grid'];
}

function sourceOf(h: Handout, variant?: HandoutImage): Source {
  return { image: variant ? variant.image : h.image, crop: variant?.crop ?? h.crop, grid: h.grid };
}

/** 巡检覆盖所有变体而非当前 flag 命中的一张；像素校验只打开已通过路径检查的图片。 */
export function inspectHandoutImages(adv: Adventure, isDir: boolean) {
  const warnings: string[] = [];
  const images: Array<Source & { owner: string; file: string }> = [];
  for (const h of adv.handouts ?? []) {
    for (const variant of [undefined, ...(h.variants ?? [])]) {
      const owner = `讲义 ${h.id}${variant ? ' 变体 ' + variant.flag : ''}`;
      const source = sourceOf(h, variant);
      try {
        if (!isDir) throw new Error('单文件模组用不了讲义图片，要放进目录');
        images.push({ owner, ...source, file: resolvePlayerImage(adv, source.image) });
      } catch (err) {
        warnings.push(`${owner}（${source.image}）：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return { images, warnings };
}

interface ImageMeta { width?: number; height?: number; format?: string }

/** CLI 和发放时共用像素边界，任一边越界 1px 也不裁、不发。 */
export function handoutRegion({ crop, grid }: Source, meta: ImageMeta) {
  if (!meta.width || !meta.height || !meta.format || !['png', 'jpeg', 'webp', 'heif', 'gif', 'tiff'].includes(meta.format)) {
    throw new Error('图片不是可读位图');
  }
  const [left, top, width, height] = crop ?? [0, 0, meta.width, meta.height];
  if (left + width > meta.width || top + height > meta.height) {
    throw new Error(`crop [${crop}] 超出原图 ${meta.width}×${meta.height}`);
  }
  if (grid && (grid.cols > width || grid.rows > height)) throw new Error('grid 行列数超过裁剪后的像素尺寸');
  return { left, top, width, height };
}

interface SharpImage {
  metadata(): Promise<ImageMeta>;
  extract(region: ReturnType<typeof handoutRegion>): SharpImage;
  composite(layers: { input: Buffer }[]): SharpImage;
  png(): SharpImage;
  jpeg(options: { quality: number }): SharpImage;
  toFile(path: string): Promise<unknown>;
}

function columnName(n: number): string {
  let name = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
  return name;
}

/** 按裁剪后的实际宽高等分；黑白双色描边，亮纸面和深色图都能辨认。 */
function gridSvg(width: number, height: number, { rows, cols }: NonNullable<Handout['grid']>): Buffer {
  const dx = width / cols;
  const dy = height / rows;
  const font = Math.max(1, Math.min(42, Math.floor(Math.min(dx, dy) * 0.24)));
  const stroke = Math.max(1, Math.round(font / 15));
  const lines: string[] = [];
  const labels: string[] = [];
  for (let i = 0; i < cols; i++) {
    if (i) lines.push(`M${i * dx},0v${height}`);
    labels.push(`<text x="${(i + 0.5) * dx}" y="${font * 1.2}">${columnName(i + 1)}</text>`);
  }
  for (let i = 0; i < rows; i++) {
    if (i) lines.push(`M0,${i * dy}h${width}`);
    labels.push(`<text x="${font * 1.1}" y="${(i + 0.5) * dy + font * 0.35}">${i + 1}</text>`);
  }
  const path = lines.join(' ');
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <path d="${path}" stroke="black" stroke-opacity=".62" stroke-width="${stroke * 3}"/>
    <path d="${path}" stroke="white" stroke-opacity=".8" stroke-width="${stroke}"/>
    <g font-family="sans-serif" font-size="${font}" font-weight="bold" text-anchor="middle" fill="white">
      <g stroke="black" stroke-width="${stroke * 2}">${labels.join('')}</g>${labels.join('')}
    </g></svg>`);
}

export async function renderHandout(
  adv: Adventure, handout: Handout, flags: readonly string[], outPath: string, grid?: boolean,
): Promise<string> {
  const h = adv.handouts?.find((entry) => entry.id === handout.id);
  if (!h || !isDeepStrictEqual(h, handout)) throw new Error('讲义不在模组白名单中');
  if (!/\.(png|jpe?g)$/i.test(outPath)) throw new Error('讲义输出路径必须为 .png 或 .jpg');
  const source = sourceOf(h, h.variants?.find((v) => flags.includes(v.flag)));
  if (grid && !source.grid) throw new Error('讲义未配置 grid');
  if (grid === false) source.grid = undefined;
  const file = resolvePlayerImage(adv, source.image);
  const target = lstatSync(outPath, { throwIfNoEntry: false });
  if (target && (target.isSymbolicLink() || relative(realpathSync.native(file), realpathSync.native(outPath)) === '')) {
    throw new Error('讲义输出不能覆盖原图或符号链接');
  }
  const sharp = await loadSharp<(input: Buffer) => SharpImage>();
  if (!sharp) throw new Error('发放讲义需要 sharp，未发送原图');
  // 像素校验与实际裁剪读取同一份数据，也避免 libvips 在 Windows 长期锁住模组图片。
  const image = sharp(await readFile(file));
  const region = handoutRegion(source, await image.metadata());
  if (source.crop) image.extract(region);
  if (source.grid) image.composite([{ input: gridSvg(region.width, region.height, source.grid) }]);
  mkdirSync(dirname(outPath), { recursive: true });
  const output = /\.png$/i.test(outPath) ? image.png() : image.jpeg({ quality: 90 });
  await output.toFile(outPath);
  return outPath;
}
