/**
 * D&D 5e 生物体型与多格占地几何（Footprint）模块。
 *
 * 设计约定：
 * - 兼容现有单格锚点 `BattleCell { x, y, z?, room }`，不改变存档坐标格式；
 * - 对大型及以上生物，`(x, y)` 为其占地矩形的西北角（左上角），占地 `span × span` 格（水平）与 `span × 5` 尺（垂直高度）；
 * - 支持动态体型覆写（如变形术变成巨型霸王龙 `overrideSize='huge'`、变巨术 +1 档、缩小术 -1 档），状态解除或断专注时自动还原原体型。
 */
import type { BattleCell, Character } from './campaign.ts';
import {
  type GridKind,
  hexDistanceCells,
  hexFootprintCells,
  hexFootprintCount,
} from './grid.ts';

export const CREATURE_SIZES = ['tiny', 'small', 'medium', 'large', 'huge', 'gargantuan'] as const;
export type CreatureSize = typeof CREATURE_SIZES[number];

export const SIZE_NAMES: Readonly<Record<CreatureSize, string>> = {
  tiny: '微型',
  small: '小型',
  medium: '中型',
  large: '大型',
  huge: '巨型',
  gargantuan: '超巨型',
};

export const SIZE_RANK: Readonly<Record<CreatureSize, number>> = {
  tiny: 0,
  small: 1,
  medium: 2,
  large: 3,
  huge: 4,
  gargantuan: 5,
};

const SIZE_ALIASES: Readonly<Record<string, CreatureSize>> = {
  tiny: 'tiny',
  t: 'tiny',
  微型: 'tiny',
  微: 'tiny',
  small: 'small',
  s: 'small',
  小型: 'small',
  小: 'small',
  medium: 'medium',
  m: 'medium',
  中型: 'medium',
  中: 'medium',
  large: 'large',
  l: 'large',
  大型: 'large',
  大: 'large',
  huge: 'huge',
  h: 'huge',
  巨型: 'huge',
  巨: 'huge',
  gargantuan: 'gargantuan',
  g: 'gargantuan',
  超巨型: 'gargantuan',
  超巨: 'gargantuan',
};

export function parseCreatureSize(raw: unknown): CreatureSize | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toLowerCase();
  return key.length === 0 ? undefined : SIZE_ALIASES[key];
}

export function defaultSpanForSize(size: CreatureSize): number {
  switch (size) {
    case 'large': return 2;
    case 'huge': return 3;
    case 'gargantuan': return 4;
    default: return 1;
  }
}

export function shiftCreatureSize(base: CreatureSize, delta: number): CreatureSize {
  const idx = Math.min(CREATURE_SIZES.length - 1, Math.max(0, SIZE_RANK[base] + Math.trunc(delta)));
  return CREATURE_SIZES[idx]!;
}

export function sizeLabel(size: CreatureSize, span?: number, grid: GridKind = 'square'): string {
  const name = SIZE_NAMES[size];
  const s = span ?? defaultSpanForSize(size);
  if (s <= 1) return name;
  return grid === 'hex' ? `${name}${hexFootprintCount(s)}格` : `${name}${s}×${s}`;
}

type SizeSubject = Pick<Character, 'size' | 'footprint' | 'conditions' | 'activeStates'>;

/** 推导生物当前生效的体型（依次考虑 overrideSize → sizeDelta → 变巨术/缩小术状态） */
export function effectiveSizeOf(ch: SizeSubject): CreatureSize {
  const base: CreatureSize = ch.size ?? 'medium';
  let override: CreatureSize | undefined;
  let delta = 0;
  let sawEnlargeState = false;
  let sawReduceState = false;

  for (const s of ch.activeStates ?? []) {
    if (s.overrideSize !== undefined) {
      override = s.overrideSize;
    } else if (s.sizeDelta !== undefined && s.sizeDelta !== 0) {
      delta += s.sizeDelta;
      if (s.name === '变巨术') sawEnlargeState = true;
      if (s.name === '缩小术') sawReduceState = true;
    } else if (s.name === '变巨术') {
      delta += 1;
      sawEnlargeState = true;
    } else if (s.name === '缩小术') {
      delta -= 1;
      sawReduceState = true;
    }
  }

  if (override !== undefined) return override;

  if (!sawEnlargeState && ch.conditions.some((cond) => /^(?:变巨术|变巨|enlarge|成长药水)$/i.test(cond.trim()))) {
    delta += 1;
  }
  if (!sawReduceState && ch.conditions.some((cond) => /^(?:缩小术|缩小|reduce)$/i.test(cond.trim()))) {
    delta -= 1;
  }
  return delta === 0 ? base : shiftCreatureSize(base, delta);
}

/** 推导生物当前水平占地边长（格数，1–8；默认微型/小/中=1、大=2、巨=3、超巨=4） */
export function effectiveSpanOf(ch: SizeSubject): number {
  let overrideSpan: number | undefined;
  let overrideSize: CreatureSize | undefined;
  for (const s of ch.activeStates ?? []) {
    if (s.overrideSize !== undefined) {
      overrideSize = s.overrideSize;
      overrideSpan = s.overrideFootprint;
    } else if (s.overrideFootprint !== undefined) {
      overrideSpan = s.overrideFootprint;
    }
  }
  if (overrideSpan !== undefined && Number.isInteger(overrideSpan) && overrideSpan >= 1) {
    return Math.min(8, overrideSpan);
  }
  if (overrideSize !== undefined) {
    return defaultSpanForSize(overrideSize);
  }
  const base: CreatureSize = ch.size ?? 'medium';
  const eff = effectiveSizeOf(ch);
  if (eff === base && ch.footprint !== undefined && Number.isInteger(ch.footprint) && ch.footprint >= 1) {
    return Math.min(8, ch.footprint);
  }
  return defaultSpanForSize(eff);
}

/** 列出锚点对应的全部占地格（方格为西北角起的 span×span 矩形；六边形为 DMG 1/3/7/12 格簇） */
export function footprintCells(
  anchor: { x: number; y: number },
  span: number,
  grid: GridKind = 'square',
): Array<{ x: number; y: number }> {
  const s = Math.max(1, Math.trunc(span));
  if (s === 1) return [{ x: anchor.x, y: anchor.y }];
  if (grid === 'hex') return hexFootprintCells(anchor, s);
  const cells: Array<{ x: number; y: number }> = [];
  for (let dy = 0; dy < s; dy++) {
    for (let dx = 0; dx < s; dx++) {
      cells.push({ x: anchor.x + dx, y: anchor.y + dy });
    }
  }
  return cells;
}

/** 两个占地在水平平面是否相交 */
export function footprintsOverlap2D(
  a: { x: number; y: number },
  spanA: number,
  b: { x: number; y: number },
  spanB: number,
  grid: GridKind = 'square',
): boolean {
  const sa = Math.max(1, Math.trunc(spanA));
  const sb = Math.max(1, Math.trunc(spanB));
  if (grid === 'hex') {
    if (sa === 1 && sb === 1) return a.x === b.x && a.y === b.y;
    const cellsA = hexFootprintCells(a, sa);
    const cellsB = hexFootprintCells(b, sb);
    return cellsA.some((ca) => cellsB.some((cb) => ca.x === cb.x && ca.y === cb.y));
  }
  return a.x < b.x + sb && b.x < a.x + sa && a.y < b.y + sb && b.y < a.y + sa;
}

/** 两个生物立方空间在 3D（含 2.5D 高度 z）是否相交 */
export function footprintsOverlap3D(
  a: { x: number; y: number; z?: number },
  spanA: number,
  b: { x: number; y: number; z?: number },
  spanB: number,
  grid: GridKind = 'square',
): boolean {
  if (!footprintsOverlap2D(a, spanA, b, spanB, grid)) return false;
  const az = a.z ?? 0;
  const bz = b.z ?? 0;
  const ha = Math.max(1, Math.trunc(spanA)) * 5;
  const hb = Math.max(1, Math.trunc(spanB)) * 5;
  return az < bz + hb && bz < az + ha;
}

/**
 * 两个生物占地边缘之间的最小距离（尺，一格 5 尺）。
 * - 方格模式：3D 切比雪夫边缘距离；
 * - 六边形模式：6 向等距六角格最小边缘距离 + 垂直高度。
 */
export function footprintDistanceFeet(
  a: { x: number; y: number; z?: number },
  spanA: number,
  b: { x: number; y: number; z?: number },
  spanB: number,
  grid: GridKind = 'square',
): number {
  const sa = Math.max(1, Math.trunc(spanA));
  const sb = Math.max(1, Math.trunc(spanB));
  const az = a.z ?? 0;
  const bz = b.z ?? 0;
  const zTopA = az + (sa - 1) * 5;
  const zTopB = bz + (sb - 1) * 5;
  const dz = Math.max(0, az - zTopB, bz - zTopA);
  if (grid === 'hex') {
    if (sa === 1 && sb === 1) return Math.max(hexDistanceCells(a, b) * 5, dz);
    const cellsA = hexFootprintCells(a, sa);
    const cellsB = hexFootprintCells(b, sb);
    let minSteps = Infinity;
    for (const ca of cellsA) {
      for (const cb of cellsB) {
        const d = hexDistanceCells(ca, cb);
        if (d < minSteps) minSteps = d;
        if (minSteps === 0) break;
      }
      if (minSteps === 0) break;
    }
    return Math.max(minSteps * 5, dz);
  }
  const dx = Math.max(0, a.x - (b.x + sb - 1), b.x - (a.x + sa - 1));
  const dy = Math.max(0, a.y - (b.y + sb - 1), b.y - (a.y + sa - 1));
  return Math.max(dx * 5, dy * 5, dz);
}

/** 两个角色当前占地之间的最小距离（尺） */
export function actorDistanceFeet(
  aCell: Pick<BattleCell, 'x' | 'y' | 'z'>,
  aCh: SizeSubject,
  bCell: Pick<BattleCell, 'x' | 'y' | 'z'>,
  bCh: SizeSubject,
  grid: GridKind = 'square',
): number {
  return footprintDistanceFeet(aCell, effectiveSpanOf(aCh), bCell, effectiveSpanOf(bCh), grid);
}

/** 5e PHB p.191：体型相差 ≥ 2 档时可以穿过敌方生物空间（视为难行地形，但不能停在里面） */
export function canPassThroughHostile(moverSize: CreatureSize, blockerSize: CreatureSize): boolean {
  return Math.abs(SIZE_RANK[moverSize] - SIZE_RANK[blockerSize]) >= 2;
}

/** 5e 擒抱/推撞体型上限：目标体型至多比自己大 1 档 */
export function canGrappleTarget(grapplerSize: CreatureSize, targetSize: CreatureSize): boolean {
  return SIZE_RANK[targetSize] <= SIZE_RANK[grapplerSize] + 1;
}

/** 5e 拖带移动：目标比自己小 ≥ 2 档时拖带不减半移动力 */
export function dragNoSpeedPenalty(draggerSize: CreatureSize, draggedSize: CreatureSize): boolean {
  return SIZE_RANK[draggerSize] >= SIZE_RANK[draggedSize] + 2;
}

/** 格式化单格或多格坐标：1×1 维持 `(x,y)` 不变；方格多格 `(x1-x2,y1-y2)[巨型]`；六边形多格 `(x,y)[巨型7格]` */
export function formatFootprintCoord(
  cell: { x: number; y: number; z?: number },
  span = 1,
  size?: CreatureSize,
  grid: GridKind = 'square',
): string {
  const s = Math.max(1, Math.trunc(span));
  const zPart = (cell.z ?? 0) > 0 ? `,↑${cell.z}尺` : '';
  if (s <= 1) {
    return `(${cell.x},${cell.y}${zPart})`;
  }
  if (grid === 'hex') {
    const tag = size !== undefined ? `[${sizeLabel(size, s, 'hex')}]` : `[${hexFootprintCount(s)}格]`;
    return `(${cell.x},${cell.y}${zPart})${tag}`;
  }
  const tag = size !== undefined ? `[${SIZE_NAMES[size]}]` : `[${s}×${s}]`;
  return `(${cell.x}-${cell.x + s - 1},${cell.y}-${cell.y + s - 1}${zPart})${tag}`;
}
