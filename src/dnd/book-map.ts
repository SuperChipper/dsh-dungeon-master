/**
 * 用模组书里的地图（玩家版）给玩家看，替代方框示意图。
 *
 * 示意图只有按估计坐标摆的方框和连线，没有墙、走廊形状和比例，玩家常看不明白。书里的玩家版地图
 * 去掉了编号和暗门标记，但整层的布局都在上面，直接整张发就等于没有迷雾。所以 fog 图只露出
 * 去过的房间（房间矩形由模组作者在原图上标出），其余涂黑，再裁到露出来的那一片——裁剪也防止
 * 画布尺寸泄露这一层还有多大。城镇、区域这种玩家本来就能拿到的图标成 full，整张发。
 *
 * 局部图只用当前已揭示房间的矩形并集，即使底图为 full 也不能退回整图。两种图的定位用同一套原图坐标。
 */
import { mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { resolveAdventureImagePath } from './adaptation.ts';
import type { Campaign } from './campaign.ts';
import { partyPositions } from './campaign.ts';
import { type Adventure, type MapRect, type SiteMap, adventureImageWarnings, mapRects, siteOfRoom } from './adventure.ts';
import { esc } from './map-render.ts';
import { loadSharp } from '../shared/sharp.ts';
import { boardFrame, pinSvg, type BoardPin } from './board-art.ts';
import { visibleObjects } from './devices.ts';
import { sharedCampaign } from './split-view.ts';

/** 发到群里的图最长边；原图 2750 宽，QQ 里看缩略图也够用 */
const MAX_SIDE = 1800;

interface Pixel { x: number; y: number }
interface Box { left: number; top: number; width: number; height: number }

export interface FogPlan {
  map: SiteMap;
  /** 图片的绝对路径 */
  image: string;
  roomOnly: boolean;
  /** 要露出来的矩形；仅 full 大图可为空，表示整张都露 */
  shown: MapRect[];
  /** 未到房间与已到区域重叠的部分仍然遮住 */
  hidden: MapRect[];
  /** 精确地标或单矩形中心；分队时 count 为人数 */
  markers: (Pixel & { count: number })[];
  /** 没有明确点位的多矩形房间只描边 */
  outlines: MapRect[];
  labels: (Pixel & { label: string })[];
  pins?: BoardPin[];
}

/** 选当前房间所在的那张图；当前房间没标在任何图上时，用场景里的 full 图（城镇里没标的小地方） */
export function pickSiteMap(c: Campaign, adv: Adventure): SiteMap | undefined {
  const site = siteOfRoom(adv, c.currentRoom);
  const maps = site?.maps ?? [];
  return maps.find((m) => Object.hasOwn(m.rooms, c.currentRoom)) ?? maps.find((m) => m.reveal === 'full');
}

/** 原图像素，左上含、右下不含。不能用外接框判断：中间的空洞可能是另一间屋。 */
export function pointInRoom({ x, y }: Pixel, rects: readonly MapRect[]): boolean {
  return Number.isFinite(x) && Number.isFinite(y)
    && rects.some(([left, top, w, h]) => x >= left && y >= top && x < left + w && y < top + h);
}

export function planFog(c: Campaign, adv: Adventure, roomOnly = false): FogPlan | undefined {
  c = sharedCampaign(c);
  const map = pickSiteMap(c, adv);
  if (map === undefined) return undefined;
  const image = resolveAdventureImagePath(adv, map.image);
  if (image === undefined) return undefined;
  const fog = roomOnly || map.reveal !== 'full' || c.exploration?.privateRooms?.some(id => Object.hasOwn(map.rooms, id)) === true;
  const revealed = new Set(c.revealed);
  const rooms = Object.entries(map.rooms);
  const visible = rooms.filter(([id]) => revealed.has(id) && (!roomOnly || id === c.currentRoom));
  const shown = fog ? visible.flatMap(([, rects]) => mapRects(rects)) : [];
  if (fog && shown.length === 0) return undefined;

  const hidden = fog ? rooms.filter(([id]) => !revealed.has(id)).flatMap(([, rects]) => mapRects(rects))
    .filter(([x, y, w, h]) => shown.some(([l, t, rw, rh]) => x < l + rw && l < x + w && y < t + rh && t < y + h)) : [];
  const plan: FogPlan = { map, image, roomOnly, shown, hidden, markers: [], outlines: [], labels: [] };
  const { focus, markers } = c.exploration ?? {};
  const positions = partyPositions(c);
  const site = siteOfRoom(adv, c.currentRoom)!;
  for (const [id, value] of visible) {
    const rects = mapRects(value);
    const target = id === c.currentRoom && focus?.room === id ? focus.point : undefined;
    const published = markers?.[id];
    let at: Pixel | undefined;
    const room = site.rooms.find((r) => r.id === id);
    if (room?.board) {
      for (const pin of visibleObjects(c, room)) {
        if (!pointInRoom(pin, rects) || pointInRoom(pin, hidden)) continue;
        if (roomOnly || pin.phase === 'done') (plan.pins ??= []).push(pin);
      }
    }
    for (const point of room?.points ?? []) {
      if (!pointInRoom(point, rects) || pointInRoom(point, hidden)) continue;
      const { x, y } = point;
      if (point.id === target) at = { x, y };
      // 定位不等于公开名称。只有已触发的公开标志可以直接取模组 label，且优先于手工标注。
      const text = point.markerFlag && c.flags.includes(point.markerFlag) ? point.label : published?.[point.id];
      if (typeof text === 'string' && text.trim() && !plan.labels.some(p => p.x === x && p.y === y && p.label === text.trim())) {
        plan.labels.push({ x, y, label: text.trim() });
      }
    }
    const count = positions.size > 1 ? positions.get(id)?.length
      : id === c.currentRoom && (!positions.size || positions.has(id)) ? 0 : undefined;
    if (count === undefined) continue;
    if (at === undefined && rects.length === 1 && !room?.board) {
      const [x, y, w, h] = rects[0]!;
      at = { x: x + w / 2, y: y + h / 2 };
    }
    if (at && !pointInRoom(at, hidden)) plan.markers.push({ ...at, count });
    else plan.outlines.push(...rects);
  }
  return plan;
}

/** 裁剪框：露出来的矩形外扩一圈，夹在图内；full 图不裁 */
export function cropBox(plan: FogPlan, width: number, height: number): Box {
  if (plan.shown.length === 0) return { left: 0, top: 0, width, height };
  const margin = plan.roomOnly ? 0 : Math.round(Math.max(80, Math.min(width, height) * 0.05));
  const left = Math.max(0, Math.min(...plan.shown.map((r) => r[0])) - margin);
  const top = Math.max(0, Math.min(...plan.shown.map((r) => r[1])) - margin);
  const right = Math.min(width, Math.max(...plan.shown.map((r) => r[0] + r[2])) + margin);
  const bottom = Math.min(height, Math.max(...plan.shown.map((r) => r[1] + r[3])) + margin);
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

/** 探索参照网格，按裁剪尺寸自适应。与战斗格/尺数无关，不增大画布。 */
function gridSvg({ left, top, width, height }: Box): string {
  const cell = Math.max(40, Math.max(width, height) / 12);
  const font = Math.max(14, Math.round(cell / 4));
  const cols = Math.max(1, Math.round(width / cell));
  const rows = Math.max(1, Math.round(height / cell));
  const parts = [`<g transform="translate(${left} ${top})" text-anchor="middle" font-family="sans-serif" font-size="${font}" font-weight="bold" fill="white" stroke="#14171c" stroke-width="0.45">`];
  for (let i = 0; i < cols; i++) {
    const x = i * width / cols;
    if (i > 0) parts.push(`<path d="M${x} 0v${height}" stroke="white" stroke-opacity="0.45"/>`);
    parts.push(`<text x="${x + width / cols / 2}" y="${font + 2}">${String.fromCharCode(65 + i)}</text>`);
  }
  for (let i = 0; i < rows; i++) {
    const y = i * height / rows;
    if (i > 0) parts.push(`<path d="M0 ${y}h${width}" stroke="white" stroke-opacity="0.45"/>`);
    parts.push(`<text x="${font}" y="${y + height / rows / 2 + font * 0.35}">${i + 1}</text>`);
  }
  return parts.join('') + '</g>';
}

/** SVG 与原图共用坐标系。裁剪只移动 viewBox，不换算各类点位。硬边遮罩避免羽化透出邻室。 */
export function buildFogSvg(plan: FogPlan, width: number, height: number, view?: Box, grid = false): string {
  const box = view ?? { left: 0, top: 0, width, height };
  const { left, top, width: w, height: h } = box;
  const bounds = `x="${left}" y="${top}" width="${w}" height="${h}"`;
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${left} ${top} ${w} ${h}">`];
  if (plan.shown.length > 0) {
    parts.push(`<defs><mask id="fog" maskUnits="userSpaceOnUse" ${bounds}><rect ${bounds} fill="white"/>`);
    for (const [x, y, rw, rh] of plan.shown) parts.push(`<rect x="${x}" y="${y}" width="${rw}" height="${rh}" fill="black"/>`);
    for (const [x, y, rw, rh] of plan.hidden) parts.push(`<rect x="${x}" y="${y}" width="${rw}" height="${rh}" fill="white"/>`);
    parts.push(`</mask></defs><rect ${bounds} fill="#121316" mask="url(#fog)"/>`);
  }
  if (grid) parts.push(gridSvg(box));
  const r = plan.roomOnly ? Math.max(4, Math.round(Math.min(w, h) * 0.018)) : Math.max(14, Math.round(Math.min(width, height) * 0.013));
  for (const [x, y, rw, rh] of plan.outlines) {
    const s = Math.min(Math.max(2, Math.round(r / 4)), rw / 2, rh / 2);
    parts.push(`<rect x="${x + s / 2}" y="${y + s / 2}" width="${rw - s}" height="${rh - s}" fill="none" stroke="#e96e44" stroke-width="${s}"/>`);
  }
  for (const { x, y, label } of plan.labels) {
    const chars = [...label].slice(0, 16);
    const font = Math.min(Math.max(12, Math.round(r * 1.4)), w / (chars.length + 1));
    const bw = (chars.length + 0.7) * font;
    const bx = Math.max(left, Math.min(x - bw / 2, left + w - bw));
    const above = y - r - 4 - font * 1.4;
    const by = above >= top ? above : Math.min(top + h - font * 1.4, y + r + 4);
    parts.push(`<circle cx="${x}" cy="${y}" r="${font / 4}" fill="#ffda85" stroke="#17191d"/>`);
    parts.push(`<rect x="${bx}" y="${by}" width="${bw}" height="${font * 1.4}" rx="3" fill="#17191d" fill-opacity="0.9"/>`);
    parts.push(`<text x="${bx + bw / 2}" y="${by + font * 1.05}" text-anchor="middle" font-family="${FONT}" font-size="${font}" fill="#ffda85">${esc(chars.join(''))}</text>`);
  }
  for (const m of plan.markers) {
    parts.push(`<circle cx="${m.x}" cy="${m.y}" r="${r}" fill="#d4552f" stroke="#ffffff" stroke-width="${Math.max(3, Math.round(r / 5))}"/>`);
    if (m.count > 0) {
      parts.push(`<text x="${m.x}" y="${m.y + r * 0.4}" font-family="sans-serif" font-size="${Math.round(r * 1.1)}" font-weight="bold" fill="#ffffff" text-anchor="middle">${m.count}</text>`);
    }
  }
  for (const pin of plan.pins ?? []) {
    const radius = plan.roomOnly ? Math.min(22, Math.max(9, Math.min(w, h) / 21)) : 17;
    const focused = plan.markers.some(m => m.x === pin.x && m.y === pin.y);
    if (focused) parts.push(`<circle cx="${pin.x}" cy="${pin.y}" r="${radius * 1.64}" fill="#ef683e" stroke="white" stroke-width="2"/>`);
    parts.push(pinSvg(pin, radius));
  }
  parts.push('</svg>');
  return parts.join('');
}

interface SharpImage {
  metadata(): Promise<{ width?: number; height?: number; format?: string }>;
  composite(layers: { input: Buffer; left?: number; top?: number }[]): SharpImage;
  extract(region: Box): SharpImage;
  resize(options: { width: number; height?: number; fit?: 'inside'; withoutEnlargement?: boolean }): SharpImage;
  png(): SharpImage;
  jpeg(options: { quality: number }): SharpImage;
  toBuffer(options?: { resolveWithObject: true }): Promise<Buffer>;
  toFile(path: string): Promise<unknown>;
}
type SharpFactory = (input: string | Buffer | { create: { width: number; height: number; channels: 3; background: string } }) => SharpImage;

const FONT = "'Microsoft YaHei','PingFang SC','Noto Sans CJK SC','Source Han Sans SC',sans-serif";

/**
 * 标题条（和战斗图一样，地点、进度写在图上，消息里不用再附文字）。
 * 字号跟着图宽走：1800 宽的图在手机上会被缩小三四倍，固定 20 像素的字就看不清了。
 */
function titleSize(width: number): { font: number; height: number } {
  const font = Math.max(20, Math.round(width / 42));
  return { font, height: Math.round(font * 2.2) };
}

function titleSvg(width: number, title: string): string {
  const text = esc(title);
  const { font, height } = titleSize(width);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="#1b1d22"/>`
    + `<text x="${Math.round(font * 0.7)}" y="${Math.round(font * 1.45)}" font-family="${FONT}" font-size="${font}" font-weight="bold" fill="#e8dcc0">${text}</text></svg>`;
}

/** 先裁再叠加遮罩，合成后才能缩放。损坏、越界或疑似 DM 版的底图都不输出。 */
async function coveredMap(c: Campaign, adv: Adventure, roomOnly: boolean, grid = false) {
  c = sharedCampaign(c);
  const plan = planFog(c, adv, roomOnly);
  if (plan === undefined) return undefined;
  // 只检查选中的玩家图；不让其他场景或战斗图的告警阻止本图渲染。
  const site = siteOfRoom(adv, c.currentRoom)!;
  const selected = { ...adv, handouts: [], sites: [{ ...site, rooms: [], maps: [plan.map] }] };
  if (adventureImageWarnings(selected, true).length > 0) return undefined;
  const sharp = await loadSharp<SharpFactory>();
  if (sharp === undefined) return undefined;
  const source = sharp(plan.image);
  const meta = await source.metadata().catch(() => undefined);
  if (!meta?.width || !meta.height || meta.format === 'svg') return undefined;
  const { width, height } = meta;
  // 遮罩只接受完整像素，拒绝错配的原图。空矩形数组绝不能被误当成 full。
  if ([...plan.shown, ...plan.hidden].some(rect => {
    const [x, y, w, h] = rect;
    return !rect.every(Number.isInteger) || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > width || y + h > height;
  })) return undefined;
  const box = cropBox(plan, width, height);
  const overlay = Buffer.from(buildFogSvg(plan, width, height, box, grid));
  const pixels = await source.extract(box).composite([{ input: overlay }]).png().toBuffer().catch(() => undefined);
  return pixels === undefined ? undefined : { sharp, pixels, box };
}

/** 当前已探索房间的原分辨率局部图，输出无损 PNG；没有玩家图或房间矩形则不发图。 */
export async function renderRoomMap(c: Campaign, adv: Adventure, outPath: string, grid = false): Promise<string | undefined> {
  const projected = sharedCampaign(c);
  if (projected.currentRoom !== c.currentRoom) return undefined;
  c = projected;
  const result = await coveredMap(c, adv, true, grid);
  if (result === undefined) return undefined;
  const out = outPath.replace(/\.[a-z]+$/i, '') + '.png';
  mkdirSync(dirname(out), { recursive: true });
  const room = siteOfRoom(adv, c.currentRoom)?.rooms.find(r => r.id === c.currentRoom);
  if (room?.board) {
    const { sharp, pixels, box } = result;
    const { frame, display, left, top } = boardFrame(c, adv, room, box.width, box.height);
    const input = display === box.width ? pixels : await sharp(pixels).resize({ width: display }).png().toBuffer();
    await sharp(frame).composite([{ input, left, top }]).png().toFile(out);
  } else await writeFile(out, result.pixels);
  return out;
}

/**
 * 画书里的地图，输出 JPEG（outPath 的扩展名会被换成 .jpg）。
 * 场景没有可用地图、或者 sharp 不可用时返回 undefined，调用方退回示意图。
 */
export async function renderBookMap(c: Campaign, adv: Adventure, outPath: string, title?: string): Promise<string | undefined> {
  const result = await coveredMap(c, adv, false);
  if (result === undefined) return undefined;
  const { sharp, pixels } = result;
  const out = outPath.replace(/\.[a-z]+$/i, '') + '.jpg';
  mkdirSync(dirname(out), { recursive: true });
  const cropped = sharp(pixels).resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true });
  if (title === undefined) {
    await cropped.jpeg({ quality: 85 }).toFile(out);
    return out;
  }
  const body = await cropped.png().toBuffer();
  const size = await sharp(body).metadata();
  const h = size.height ?? MAX_SIDE;
  // 只露出一小间屋时图很窄，标题会被截掉：画布按标题加宽（中文一个字约 20 像素），图靠左
  const w = Math.max(size.width ?? MAX_SIDE, 28 + [...title].length * 20);
  const strip = titleSize(w).height;
  await sharp({ create: { width: w, height: h + strip, channels: 3, background: '#1b1d22' } })
    .composite([{ input: Buffer.from(titleSvg(w, title)), left: 0, top: 0 }, { input: body, left: 0, top: strip }])
    .jpeg({ quality: 85 })
    .toFile(out);
  return out;
}
