/** 区域占地、覆盖和视线查询。条件判定不依赖伤害与豁免结算。 */
import type { BattleCell, Campaign } from './campaign.ts';
import { type GridKind, type GridPoint, type GridPoint3D, cellDistanceFeet, gridOf } from './grid.ts';
import type { Ability } from './rules.ts';
import { footprintCells } from './size.ts';

export function roomGrid(c: Campaign | undefined, room: string): GridKind {
  return gridOf(c?.battlemaps?.[room]);
}

export type ZoneTheme = 'darkness' | 'poison' | 'fire' | 'radiant' | 'frost' | 'fog' | 'nature';
export type ZoneTrigger = 'enter' | 'turn_start' | 'turn_end';

export interface BattleZone {
  id: string;
  name: string;
  room: string;
  shape: 'sphere' | 'rect';
  /** sphere：球心格坐标；rect：西北角格坐标 */
  x: number;
  y: number;
  /** sphere 半径（尺，5 的倍数） */
  radius?: number;
  /** rect 宽高（格数） */
  w?: number;
  h?: number;
  /** 区域垂直高度（尺，默认球体取 radius、矩形取 20；离地高度 z 超过 height 的飞行单位不受影响） */
  height?: number;
  /** 施法者或来源名称 */
  source?: string;
  /** 是否依赖 source 专注维持 */
  concentration?: boolean;
  /** 剩余持续轮数；到 0 自动移除 */
  roundsLeft?: number;
  expires?: 'start_of_source_turn' | 'end_of_source_turn';
  /** 视线遮蔽：light=轻度遮蔽，heavy=重度遮蔽（云雾术），darkness=魔法黑暗（黑暗术） */
  obscured?: 'light' | 'heavy' | 'darkness';
  /** 是否视为难行地形（双倍移动消耗） */
  difficult?: boolean;
  /** 触发伤害骰表达式，如 "2d6"、"4d4" */
  damage?: string;
  damageType?: string;
  saveAbility?: Ability;
  saveDc?: number;
  onSave?: 'half' | 'none';
  onFailConditions?: string[];
  /** 触发时机（带伤害或失败状态时默认 ['enter', 'turn_start']） */
  triggers?: ZoneTrigger[];
  /** 是否每在区域内移动 5 尺就触发一次伤害（如荆棘丛生 2d4/5尺） */
  perStep?: boolean;
  /** 仅影响敌方/友方/全体（默认 'all'；法术区通常无差别生效） */
  targetSide?: 'all' | 'enemies' | 'allies';
  theme?: ZoneTheme;
}

export function zoneCoversCell(
  zone: BattleZone,
  cell: GridPoint3D & { room?: string },
  grid: GridKind = 'square',
): boolean {
  return zoneCoversFootprint(zone, cell, 1, grid);
}

/** 边长为 span 的多格占地只要任一格落入区域即算覆盖（按生物去重，不会重复吃多次伤害） */
export function zoneCoversFootprint(
  zone: BattleZone,
  anchor: GridPoint3D & { room?: string },
  span = 1,
  grid: GridKind = 'square',
): boolean {
  if (anchor.room !== undefined && anchor.room !== zone.room) return false;
  if ((anchor.z ?? 0) > (zone.height ?? zone.radius ?? 20)) return false;
  function covers({ x, y }: GridPoint): boolean {
    if (zone.shape === 'sphere') return cellDistanceFeet({ x, y }, zone, grid) <= (zone.radius ?? 15);
    return x >= zone.x && x < zone.x + (zone.w ?? 1) && y >= zone.y && y < zone.y + (zone.h ?? 1);
  }
  return span <= 1 ? covers(anchor) : footprintCells(anchor, span, grid).some(covers);
}

export function zonesInRoom(c: Campaign | undefined, room: string): BattleZone[] {
  return (c?.initiative?.zones ?? []).filter((z) => z.room === room);
}

export function zonesAtCell(c: Campaign | undefined, room: string, cell: GridPoint3D): BattleZone[] {
  return zonesAtFootprint(c, room, cell);
}

export function zonesAtFootprint(
  c: Campaign | undefined,
  room: string,
  anchor: GridPoint3D,
  span = 1,
): BattleZone[] {
  const grid = roomGrid(c, room);
  const cell = { ...anchor, room };
  return zonesInRoom(c, room).filter((z) => zoneCoversFootprint(z, cell, span, grid));
}

export function isCellHeavilyObscured(c: Campaign | undefined, cell: BattleCell | undefined): BattleZone | undefined {
  return isFootprintHeavilyObscured(c, cell);
}

export function isFootprintHeavilyObscured(c: Campaign | undefined, cell: BattleCell | undefined, span = 1): BattleZone | undefined {
  if (c === undefined || cell === undefined) return undefined;
  return zonesAtFootprint(c, cell.room, cell, span).find((z) => z.obscured === 'darkness' || z.obscured === 'heavy');
}
