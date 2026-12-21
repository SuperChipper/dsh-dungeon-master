/**
 * 战斗内站位：Character.room 只管在哪个房间，同一房间里谁离谁多远以前只活在模型的叙述里，
 * 上下文一压缩就走样，借机、贴身这类裁定跟着判错。这里把坐标存进 InitiativeState，
 * 团况每次都带，距离和借机由代码算，不靠模型回忆。
 *
 * 一格 5 尺，x 向东、y 向南；斜走也算 5 尺（5e 默认规则；2026-11-07 本桌定了不改 DMG 的 5-10-5 变体）。
 * 只提醒不拦截的地方是故意的：冲刺、触及武器、特性都可能让「超速」「够不到」其实合法，那是 DM 的裁量。
 */
import { FORMATION_EXPANSION_BUDGET, solveFormation, type FormationCandidate } from '../features/formation-solver.ts';
import type { BattleCell, Campaign, Character, InitiativeState, Weapon } from './campaign.ts';
import { checkAirborneCrash, clearMountLinks } from './combat-effects.ts';
import {
  findCharacter, isAbsent, isOut, isRangedWeapon, inInitiative, pushLog, requireCharacter,
  requireInitiative, roomOf, canReact, cellOf,
} from './combat-state.ts';
import {
  assertTurnActionAllowed, breakConcentration, concentratingSpellNames, ensureTurnState, hasCondition,
  isInvisibleState, movementSpeedInfo, normalizeCondition, syncConcentrationAfterRemoval,
} from './conditions.ts';
import type { CustomEffectDef } from './custom-effects.ts';
import { cryptoRoller, type Roller } from './dice.ts';
import {
  type BattleZone, type BattleZoneInput, createBattleZoneInput, extraCellCostMultiplier,
  formatZonePlayerLegend, formatZoneSummary, hasActiveDomainsInRoom, stepHazardNamesAt, zonesAtCell,
  zonesAtFootprint, zonesInRoom,
} from './zones.ts';
import {
  DRAFT_PLACEMENT_HINT, type BattleMap, type Cell, type Reach, areaAt, areaCells, areaName, blocksMove, cellKey,
  footprintBlocksMove, nearestFree, parseBattleMap, parseKey, terrainLine, walk, wallBetweenFootprints,
} from './terrain.ts';
import {
  type GridKind, gridOf, hexDistanceCells, hexFootprintCount, hexNeighbors, hexRayCells, hexRing,
} from './grid.ts';
import {
  SIZE_NAMES, SIZE_RANK, actorDistanceFeet, canPassThroughHostile, effectiveSizeOf, effectiveSpanOf,
  footprintCells, footprintDistanceFeet, footprintsOverlap2D, footprintsOverlap3D, formatFootprintCoord,
  sizeLabel,
} from './size.ts';
import {
  CELL_FEET, DEFAULT_SPEED, MELEE_REACH_FEET, MAX_COORD, distanceFeet, gridOfRoom, fmtCoord,
  fmtActorCoord, isHostile, placedIn, mountOf, ridersOf, effectiveFootprintOf, combatDistanceFeet,
  syncMountedRiders, occupant, requireCoord, requireAltitude, mapOf, spotCells, unknownSpot, terrainHere,
  adjacentFoes, weaponReach, characterReaches, fitsGrid,
} from './grid-position.ts';
import type { MoveResult } from './grid-route.ts';

export { canReact, cellOf } from './combat-state.ts';
export {
  CELL_FEET, DEFAULT_SPEED, distanceFeet, mountOf, ridersOf, isMountedRelated,
  combatDistanceFeet, ensureBattleMap, mapOf, weaponReach, characterReaches,
} from './grid-position.ts';
export { moveOnGrid } from './grid-move.ts';
export type { MoveGridOptions, MoveRequest, MoveResult } from './grid-route.ts';

/** 房间字段不能成为绕过战场路线、借机和出口位置的捷径。 */
export function assertCombatExit(c: Campaign, ch: Character, targetRoom: string): void {
  if (!inInitiative(c, ch.name) || roomOf(c, ch) === targetRoom) return;
  const at = cellOf(c, ch);
  const map = at === undefined ? undefined : mapOf(c, at.room);
  const onExit = at !== undefined && map !== undefined && footprintCells(at, effectiveSpanOf(ch), gridOf(map)).some((fc) => {
    const area = areaAt(map, fc);
    return area !== undefined && ['door', 'outside'].includes(area.kind) && area.to === targetRoom;
  });
  if (!onExit) {
    throw new Error(`${ch.name} 还没走到通往 ${targetRoom} 的出口。战斗中先 dnd_position move 到门口/门外并处理借机，再换 room；没有出口格就先 terrain 标出 door/outside 和 to。不能用改卡代替逃跑路线。`);
  }
}

export type FormationRank = 'front' | 'mid' | 'back';

export function parseFormationRank(raw: unknown): FormationRank | undefined {
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const s = String(raw).trim().toLowerCase();
  if (s === 'front' || s === 'frontline' || s === '前排' || s === '前' || s === '1') return 'front';
  if (s === 'mid' || s === 'middle' || s === 'midline' || s === '中排' || s === '中' || s === '2') return 'mid';
  if (s === 'back' || s === 'rear' || s === 'backline' || s === '后排' || s === '后' || s === '3') return 'back';
  return undefined;
}

/** 按职业与武器习惯推断默认排位（供 formation.autoRest 补齐漏写的参战队友） */
export function inferDefaultRank(ch: Character): FormationRank {
  const cls = ch.className ?? '';
  const weapons = ch.weapons ?? [];
  const hasMelee = weapons.some((w) => !isRangedWeapon(w));
  const hasRanged = weapons.some((w) => isRangedWeapon(w));
  if (/法师|术士|邪术师|wizard|sorcerer|warlock/i.test(cls) && !/咒剑|hexblade/i.test(`${cls} ${ch.notes ?? ''}`)) {
    return 'back';
  }
  if (/野蛮人|战士|圣武士|武僧|barbarian|fighter|paladin|monk/i.test(cls)) {
    return !hasMelee && hasRanged ? 'back' : 'front';
  }
  if (!hasMelee && hasRanged) return 'back';
  return 'mid';
}

export interface SideFormationSpec {
  /** 入场基准点（门名、地标名或角色名）；省略时自动取本房间队伍进入的门或与对手保持战术间距的一侧 */
  entry?: string;
  /** 或直接指定基准点坐标 */
  x?: number;
  y?: number;
  /** 前排角色名列表（顶在最靠近对手的一线） */
  front?: string[];
  /** 中排角色名列表（紧随前排之后策应） */
  mid?: string[];
  /** 后排角色名列表（处于最远离对手的安全后侧） */
  back?: string[];
  /** 自动摆位的同侧目标间距：紧凑 5 尺、常规 10 尺、疏开 15 尺。 */
  spacing?: 'compact' | 'normal' | 'spread';
}

export interface FormationInput extends SideFormationSpec {
  /** 若为 true，自动将当前房间先攻表内其余未列出的我方参战者按职业默认排位一并摆好 */
  autoRest?: boolean;
  /** 可选：敌方阵型（也可直接用 placements 传敌方坐标或 near） */
  enemies?: SideFormationSpec;
}

export interface Placement {
  name: string;
  x?: number;
  y?: number;
  /** 离地高度（尺，5 的非负整数倍；缺省为 0 地面） */
  z?: number;
  /** 不给坐标时：摆在这个人/地标/地形（门）旁边最近的空格，按 placements 的顺序一个个占 */
  near?: string;
  /** 阵型排位优先级：front（前排）/ mid（中排）/ back（后排），自动按与敌群距离分层摆位 */
  rank?: FormationRank;
  /** 开战/摆位时直接骑乘该坐骑（省略 x/y 时自动同步到坐骑位置并绑定骑乘） */
  mount?: string;
  /** 不是角色卡上的东西：门、柱子、没建卡的俘虏 */
  mark?: boolean;
}

function sameSize(a: BattleMap, b: BattleMap): boolean {
  return a.width === b.width && a.height === b.height;
}

function assertAutoPlacement(map: BattleMap | undefined, room: string): void {
  if (map?.review === 'draft') throw new Error(`房间「${room}」的${DRAFT_PLACEMENT_HINT}`);
}

function assertPlacement(map: BattleMap | undefined, ch: Character, at: Cell, z: number): void {
  const grid = gridOf(map);
  const span = effectiveSpanOf(ch);
  if (!fitsGrid(at, span, grid)) {
    throw new Error(`${ch.name}（${sizeLabel(effectiveSizeOf(ch), span, grid)}）在 (${at.x},${at.y}) 超出坐标范围 0-${MAX_COORD}`);
  }
  if (map && footprintBlocksMove(map, at, span, z >= 15)) {
    const hit = footprintCells(at, span, grid).find(fc => blocksMove(map, fc, z >= 15))!;
    const hint = map.review === 'draft' ? DRAFT_PLACEMENT_HINT : '换一格，或用 near / formation';
    throw new Error(`${fmtActorCoord(ch, at, grid)} 的 (${hit.x},${hit.y}) 是${terrainHere(map, hit)}，${ch.name} 站不上去；${hint}`);
  }
}

/** 画/重画一个房间的场地图；返回站在墙里、障碍里的人，让 DM 挪出来 */
export function setBattleMap(c: Campaign, room: string, input: unknown): { map: BattleMap; misplaced: string[] } {
  const map = parseBattleMap(input);
  const grid = gridOf(map);
  // DM 在模组底图上补门、补障碍时只会重画 areas；尺寸没变且未切换为六边形时保留同一张底图
  const previous = mapOf(c, room);
  if (map.art === undefined && grid !== 'hex' && previous?.art && sameSize(previous, map)) {
    map.art = previous.art;
    map.handDrawn = true;
  }
  for (const area of map.areas) {
    if (area.to !== undefined && area.to === room) throw new Error(`${areaName(area)} 的 to 是这个房间自己（${room}），应该填门通往的房间`);
  }
  (c.battlemaps ??= {})[room] = map;
  const misplaced = c.initiative === undefined
    ? []
    : placedIn(c, room).filter(({ ch, cell }) => footprintBlocksMove(map, cell, effectiveSpanOf(ch), (cell.z ?? 0) >= 15))
      .map(({ ch, cell }) => `${ch.name}${fmtActorCoord(ch, cell, grid)}`);
  return { map, misplaced };
}

/** 清除房间中临时手绘的场地图：模组自带底图则恢复模组版，否则清空 */
export function clearBattleMap(c: Campaign, room: string, authored?: BattleMap): BattleMap | undefined {
  if (authored !== undefined) {
    const restored = structuredClone(authored);
    (c.battlemaps ??= {})[room] = restored;
    return restored;
  }
  if (c.battlemaps !== undefined) {
    delete c.battlemaps[room];
    if (Object.keys(c.battlemaps).length === 0) delete c.battlemaps;
  }
  return undefined;
}

const minFeet = (cells: readonly Cell[], at: Cell, grid: GridKind = 'square'): number => Math.min(...cells.map((c) => distanceFeet(c, at, grid)));
const FORMATION_STEPS: readonly Cell[] = [
  { x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: 1 }, { x: 0, y: -1 },
  { x: 1, y: 1 }, { x: 1, y: -1 }, { x: -1, y: 1 }, { x: -1, y: -1 },
];

/** 多源最短步数距离（每格 5 尺；方格 8 向防穿墙角，六边形 6 向等距） */
function gridFeetFromSeeds(
  map: BattleMap | undefined,
  seeds: readonly Cell[],
  bounds: { x0: number; y0: number; x1: number; y1: number },
): Map<string, number> {
  const grid = gridOf(map);
  const dist = new Map<string, number>();
  const queue: Cell[] = [];
  const inWin = (at: Cell): boolean =>
    at.x >= bounds.x0 && at.x <= bounds.x1 && at.y >= bounds.y0 && at.y <= bounds.y1;
  const passable = (at: Cell): boolean => inWin(at) && !blocksMove(map, at);
  const neighborsOf = (at: Cell): Cell[] =>
    grid === 'hex' ? hexNeighbors(at) : FORMATION_STEPS.map((st) => ({ x: at.x + st.x, y: at.y + st.y }));

  for (const s of seeds) {
    const k = cellKey(s);
    if (!passable(s) || dist.has(k)) continue;
    dist.set(k, 0);
    queue.push({ x: s.x, y: s.y });
  }
  for (const s of seeds) {
    if (passable(s)) continue;
    // 种子本身是阻挡格（如以「石棺/祭坛」或站着怪物的格子为参照）时，从其相邻可通行格起算 5 尺
    for (const nb of neighborsOf(s)) {
      if (!passable(nb)) continue;
      const k = cellKey(nb);
      if (!dist.has(k)) {
        dist.set(k, CELL_FEET);
        queue.push(nb);
      }
    }
  }

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++]!;
    const curFeet = dist.get(cellKey(cur))!;
    for (const next of neighborsOf(cur)) {
      if (!passable(next)) continue;
      if (
        grid === 'square' && next.x !== cur.x && next.y !== cur.y && map !== undefined
        && blocksMove(map, { x: next.x, y: cur.y })
        && blocksMove(map, { x: cur.x, y: next.y })
      ) continue;
      const nk = cellKey(next);
      if (dist.has(nk)) continue;
      dist.set(nk, curFeet + CELL_FEET);
      queue.push(next);
    }
  }
  return dist;
}

function resolveSideAnchorCells(
  c: Campaign,
  room: string,
  spec: SideFormationSpec | undefined,
  fallbackNear: string | undefined,
  isMonsterSide: boolean,
  opponentCells: readonly Cell[],
): Cell[] {
  if (spec?.x !== undefined || spec?.y !== undefined) {
    return [{
      x: requireCoord(spec.x ?? 0, isMonsterSide ? 'enemies.x' : 'formation.x'),
      y: requireCoord(spec.y ?? 0, isMonsterSide ? 'enemies.y' : 'formation.y'),
    }];
  }
  const entryName = spec?.entry ?? fallbackNear;
  if (entryName !== undefined) {
    const spot = spotCells(c, room, entryName);
    if (spot === undefined) throw unknownSpot(c, room, entryName);
    return spot.cells;
  }
  const map = mapOf(c, room);
  if (!isMonsterSide && map !== undefined) {
    const enteredFrom = c.enteredFrom?.[room];
    if (enteredFrom !== undefined) {
      const door = map.areas.find((a) => a.kind === 'door' && a.to === enteredFrom)
        ?? map.areas.find((a) => a.kind === 'outside' && a.to === enteredFrom);
      if (door !== undefined) {
        const dc = areaCells(map, door);
        if (dc.length > 0) return dc;
      }
    }
    const doors = map.areas.filter((a) => a.kind === 'door');
    if (doors.length === 1) {
      const dc = areaCells(map, doors[0]!);
      if (dc.length > 0) return dc;
    }
    if (doors.length > 1 && opponentCells.length > 0) {
      // 多扇门且未记 enteredFrom 时，选离敌群较远的那扇门作入场门
      const bestDoor = doors
        .map((d) => ({ cells: areaCells(map, d) }))
        .filter((d) => d.cells.length > 0)
        .sort((a, b) => minFeet(opponentCells, b.cells[0]!) - minFeet(opponentCells, a.cells[0]!))[0];
      if (bestDoor !== undefined) return bestDoor.cells;
    }
  }
  if (map !== undefined) {
    const bounds = { x0: 0, y0: 0, x1: map.width - 1, y1: map.height - 1 };
    const walkable: Cell[] = [];
    for (let y = 0; y < map.height; y++) {
      for (let x = 0; x < map.width; x++) {
        if (!blocksMove(map, { x, y }) && areaAt(map, { x, y })?.kind !== 'outside') walkable.push({ x, y });
      }
    }
    if (walkable.length > 0) {
      if (opponentCells.length > 0) {
        const oppDist = gridFeetFromSeeds(map, opponentCells, bounds);
        const oppAvgY = opponentCells.reduce((s, p) => s + p.y, 0) / opponentCells.length;
        // 自动在与对手相距约 20 尺（房间偏小时取最大可用间距）的室内一侧落锚
        const maxD = Math.max(0, ...walkable.map((w) => oppDist.get(cellKey(w)) ?? 0));
        const targetD = Math.min(20, Math.max(10, maxD - 5));
        walkable.sort((a, b) => {
          const da = oppDist.get(cellKey(a)) ?? 20;
          const db = oppDist.get(cellKey(b)) ?? 20;
          return Math.abs(da - targetD) - Math.abs(db - targetD)
            || Math.abs(a.y - oppAvgY) - Math.abs(b.y - oppAvgY)
            || (isMonsterSide ? b.x - a.x : a.x - b.x);
        });
        return [walkable[0]!];
      }
      const cy = Math.floor(map.height / 2);
      walkable.sort((a, b) =>
        (isMonsterSide ? b.x - a.x : a.x - b.x) || Math.abs(a.y - cy) - Math.abs(b.y - cy),
      );
      return [walkable[0]!];
    }
  }
  // 无场地图空地：根据对手位置拉开约 20 尺（4 格）对峙阵线
  if (opponentCells.length > 0) {
    const minX = Math.min(...opponentCells.map((p) => p.x));
    const maxX = Math.max(...opponentCells.map((p) => p.x));
    const avgY = Math.round(opponentCells.reduce((s, p) => s + p.y, 0) / opponentCells.length);
    if (isMonsterSide) {
      return [{ x: Math.min(MAX_COORD - 2, maxX + 4), y: Math.max(1, Math.min(MAX_COORD - 1, avgY)) }];
    }
    const westX = minX - 4;
    return [{
      x: westX >= 1 ? westX : Math.min(MAX_COORD - 2, maxX + 4),
      y: Math.max(1, Math.min(MAX_COORD - 1, avgY)),
    }];
  }
  return [isMonsterSide ? { x: 6, y: 2 } : { x: 1, y: 2 }];
}

/** 交错挑取中、左、右和三档纵深，让截取的候选能覆盖侧翼与相邻排。 */
function orderFormationCandidates(
  candidates: readonly FormationCandidate[], targetDepth: number, lateral: (at: Cell) => number,
): FormationCandidate[] {
  const bands: FormationCandidate[][] = Array.from({ length: 9 }, () => []);
  for (const candidate of candidates) {
    const across = lateral(candidate);
    const lane = across < -0.75 ? 1 : across > 0.75 ? 2 : 0;
    const band = Math.min(2, Math.floor(Math.abs(candidate.depth - targetDepth) / CELL_FEET));
    bands[band * 3 + lane]!.push(candidate);
  }
  for (const band of bands) band.sort((a, b) => Number(a.hazardous) - Number(b.hazardous)
    || a.rankDeviation - b.rankDeviation || a.anchorDistance - b.anchorDistance || a.y - b.y || a.x - b.x);
  const ordered: FormationCandidate[] = [];
  const length = Math.max(...bands.map((band) => band.length));
  for (let index = 0; index < length; index++) {
    for (const band of bands) {
      const candidate = band[index];
      if (candidate !== undefined) ordered.push(candidate);
    }
  }
  return ordered;
}

function placeSideByRanks(
  c: Campaign,
  room: string,
  entries: ReadonlyArray<{ ch: Character; rank: FormationRank; z: number }>,
  spec: SideFormationSpec | undefined,
  isMonsterSide: boolean,
  maxExpansions: number,
  fallbackOpponentHints: readonly Cell[] = [],
): { note?: string; examined: number } {
  if (entries.length === 0) return { examined: 0 };
  const state = requireInitiative(c);
  const map = mapOf(c, room);
  const grid = gridOf(map);
  const entryNames = new Set(entries.map((e) => e.ch.name));
  const fixed = placedIn(c, room).filter(({ ch }) => !entryNames.has(ch.name));
  const existingOpponents = fixed
    .filter(({ ch }) => (ch.kind === 'monster') !== isMonsterSide)
    .flatMap(({ ch, cell }) => footprintCells(cell, effectiveSpanOf(ch), grid));
  const refOpponents = existingOpponents.length > 0 ? existingOpponents : [...fallbackOpponentHints];

  const anchorCells = resolveSideAnchorCells(c, room, spec, undefined, isMonsterSide, refOpponents);
  const anchorAvgX = anchorCells.reduce((s, p) => s + p.x, 0) / anchorCells.length;
  const anchorAvgY = anchorCells.reduce((s, p) => s + p.y, 0) / anchorCells.length;

  // 若对侧尚未摆位，优先采用对侧入场锚点提示，否则在房间另一侧（或东侧 +5 格）建立虚拟威胁参考点
  const opponentSeeds: Cell[] = refOpponents.length > 0
    ? refOpponents
    : [map !== undefined
      ? {
          x: anchorAvgX < map.width / 2 ? Math.max(0, map.width - 2) : 1,
          y: Math.max(0, Math.min(map.height - 1, Math.round(anchorAvgY))),
        }
      : {
          x: Math.max(0, Math.min(MAX_COORD, Math.round(anchorAvgX) + (isMonsterSide ? -5 : 5))),
          y: Math.max(0, Math.min(MAX_COORD, Math.round(anchorAvgY))),
        }];

  const allRef = [...anchorCells, ...opponentSeeds];
  const bounds = map !== undefined
    ? { x0: 0, y0: 0, x1: map.width - 1, y1: map.height - 1 }
    : {
        x0: Math.max(0, Math.min(...allRef.map((p) => p.x)) - 6),
        y0: Math.max(0, Math.min(...allRef.map((p) => p.y)) - 6),
        x1: Math.min(MAX_COORD, Math.max(...allRef.map((p) => p.x)) + 6),
        y1: Math.min(MAX_COORD, Math.max(...allRef.map((p) => p.y)) + 6),
      };

  const dAnchorMap = gridFeetFromSeeds(map, anchorCells, bounds);
  const dOppMap = gridFeetFromSeeds(map, opponentSeeds, bounds);

  const isCellSafe = (at: Cell): boolean =>
    !zonesAtCell(c, room, { ...at, z: 0 }).some((z) => z.damage !== undefined || (z.onFailConditions?.length ?? 0) > 0);
  const isCellOutside = (at: Cell): boolean => map !== undefined && areaAt(map, at)?.kind === 'outside';

  const blocked = new Set(fixed.flatMap(({ ch, cell }) => footprintCells(cell, effectiveSpanOf(ch), grid).map(cellKey)));
  const baseCandidates: Cell[] = [];
  for (let y = bounds.y0; y <= bounds.y1; y++) {
    for (let x = bounds.x0; x <= bounds.x1; x++) {
      const at = { x, y };
      // 与占格一起硬排除，贪心回退和求解器都会检查多格生物的每一格。
      if (map && areaAt(map, at)?.surface) blocked.add(cellKey(at));
      if (!dAnchorMap.has(cellKey(at)) || blocked.has(cellKey(at))) continue;
      baseCandidates.push(at);
    }
  }
  const neededCells = entries.reduce((sum, e) => {
    const sp = effectiveSpanOf(e.ch);
    return sum + (grid === 'hex' ? hexFootprintCount(sp) : sp ** 2);
  }, 0);
  if (baseCandidates.length < neededCells) {
    throw new Error(`房间「${room}」从入场点可达的空格不足（需 ${neededCells} 格，仅剩 ${baseCandidates.length} 格）。可改入口或明确指定已有站位。`);
  }

  const unsafe = new Set(baseCandidates.filter((at) => !isCellSafe(at)).map(cellKey));
  const safeCandidates = baseCandidates.filter((at) => !unsafe.has(cellKey(at)));
  const cleanPool = safeCandidates.length >= entries.length ? safeCandidates : baseCandidates;

  // 若并未显式把锚点钉在敌人脸上，开战阵型默认与真敌群保留 >=10 尺缓冲，避免还没开打就把全队塞进怪堆贴脸
  const explicitAnchor = spec?.x !== undefined || spec?.y !== undefined || spec?.entry !== undefined;
  const explicitCloseAnchor = explicitAnchor && existingOpponents.length > 0
    && anchorCells.some((at) => minFeet(existingOpponents, at, grid) <= MELEE_REACH_FEET);
  const buffered = !explicitCloseAnchor && existingOpponents.length > 0
    ? cleanPool.filter((at) => (dOppMap.get(cellKey(at)) ?? distanceFeet(at, existingOpponents[0]!, grid)) >= 10)
    : cleanPool;
  const workingSet = safeCandidates.length >= entries.length && buffered.length >= entries.length ? buffered : cleanPool;

  const frontGroup = entries.filter((e) => e.rank === 'front');
  const midGroup = entries.filter((e) => e.rank === 'mid');
  const backGroup = entries.filter((e) => e.rank === 'back');
  const activeTierCount = [frontGroup, midGroup, backGroup].filter((g) => g.length > 0).length;

  // 从入场锚点向外扩张，给所选间距和排数留出空间。
  const gap = spec?.spacing === 'compact' ? CELL_FEET : spec?.spacing === 'spread' ? 15 : 10;
  const dAnc = (at: Cell): number => dAnchorMap.get(cellKey(at))!;
  const dOpp = (at: Cell): number => dOppMap.get(cellKey(at)) ?? minFeet(opponentSeeds, at, grid);
  let maxRadius = gap;
  let squadPool = workingSet.filter((at) => dAnc(at) <= maxRadius);
  const distinctOppDepths = (pts: readonly Cell[]): number => new Set(pts.map(dOpp)).size;
  const desiredPoolSize = Math.min(workingSet.length, Math.max(entries.length * (gap / CELL_FEET) ** 2 + 2, activeTierCount * 2));
  const desiredDepths = Math.min(activeTierCount, distinctOppDepths(workingSet));
  while ((squadPool.length < desiredPoolSize || distinctOppDepths(squadPool) < desiredDepths) && maxRadius < 200) {
    maxRadius += CELL_FEET;
    squadPool = workingSet.filter((at) => dAnc(at) <= maxRadius);
  }
  if (squadPool.length < entries.length) squadPool = [...workingSet];

  const takenKeys = new Set<string>();
  const squadPlaced: Array<{ cell: Cell; span: number }> = [];
  const fallback = new Map<string, Cell>();
  const fixedAllies = fixed.filter(({ ch }) => (ch.kind === 'monster') === isMonsterSide)
    .map(({ ch, cell }) => ({ x: cell.x, y: cell.y, ...(cell.z !== undefined ? { z: cell.z } : {}), span: effectiveSpanOf(ch) }));
  const fixedAllyPoints = fixedAllies.map(({ x, y }) => ({ x, y }));
  const spacingPenalty = (at: Cell, span = 1): number => {
    if (gap === CELL_FEET) return 0;
    const allyDists = [
      ...fixedAllies.map((fa) => footprintDistanceFeet(at, span, fa, fa.span, grid)),
      ...squadPlaced.map((sp) => footprintDistanceFeet(at, span, sp.cell, sp.span, grid)),
    ];
    if (allyDists.length === 0) return 0;
    return Math.max(0, gap - Math.min(...allyDists));
  };
  const lateralBias = (at: Cell): number => Math.abs(at.y - anchorAvgY) + Math.abs(at.x - anchorAvgX) * 0.25;
  const squadCohesion = (at: Cell, span = 1): number => {
    if (squadPlaced.length === 0) return 0;
    const mf = Math.min(...squadPlaced.map((sp) => footprintDistanceFeet(at, span, sp.cell, sp.span, grid)));
    return mf <= 10 ? 0 : mf;
  };
  const fitsSpan = (at: Cell, span: number, poolKeys?: ReadonlySet<string>): boolean => {
    if (span <= 1) return !takenKeys.has(cellKey(at));
    if (footprintBlocksMove(map, at, span)) return false;
    for (const fc of footprintCells(at, span, grid)) {
      const k = cellKey(fc);
      if (blocked.has(k) || takenKeys.has(k) || !dAnchorMap.has(k)) return false;
      if (poolKeys !== undefined && !poolKeys.has(k)) return false;
    }
    return true;
  };
  const squadPoolKeys = new Set(squadPool.map(cellKey));
  const workingKeys = new Set(workingSet.map(cellKey));

  const takeBest = (
    group: ReadonlyArray<{ ch: Character; rank: FormationRank; z: number }>,
    cmp: (a: Cell, b: Cell, span: number) => number,
  ): number | undefined => {
    let tierMaxDOpp: number | undefined;
    // 大体型成员优先选位，避免先被单格单位割碎空地
    const orderedGroup = [...group].sort((a, b) => effectiveSpanOf(b.ch) - effectiveSpanOf(a.ch));
    for (const item of orderedGroup) {
      const span = effectiveSpanOf(item.ch);
      let avail = squadPool.filter((at) => fitsSpan(at, span, span > 1 ? squadPoolKeys : undefined));
      if (avail.length === 0) avail = workingSet.filter((at) => fitsSpan(at, span, span > 1 ? workingKeys : undefined));
      if (avail.length === 0 && span > 1) avail = baseCandidates.filter((at) => fitsSpan(at, span));
      if (avail.length === 0) {
        throw new Error(`房间「${room}」没有足够宽阔的空地容纳 ${item.ch.name}（${sizeLabel(effectiveSizeOf(item.ch), span, grid)}）。请手动指定坐标或改入口。`);
      }
      avail.sort((a, b) => cmp(a, b, span));
      const chosen = avail[0]!;
      for (const fc of footprintCells(chosen, span, grid)) takenKeys.add(cellKey(fc));
      squadPlaced.push({ cell: chosen, span });
      const chosenDOpp = span <= 1 ? dOpp(chosen) : Math.min(...footprintCells(chosen, span, grid).map(dOpp));
      tierMaxDOpp = tierMaxDOpp === undefined ? chosenDOpp : Math.max(tierMaxDOpp, chosenDOpp);
      fallback.set(item.ch.name, chosen);
    }
    return tierMaxDOpp;
  };
  void fixedAllyPoints;

  // 1. 前排（front）：优先踏入室内（非门外走廊）、离对手最近、紧靠入场阵线居中并肩排开
  const frontLimit = Math.min(...anchorCells.map(dOpp)) - CELL_FEET;
  const aheadOfEntry = (at: Cell): number => gap > CELL_FEET && dOpp(at) < frontLimit ? 1 : 0;
  const frontMaxDOpp = takeBest(frontGroup, (a, b, span) => {
    const outA = isCellOutside(a) ? 1 : 0;
    const outB = isCellOutside(b) ? 1 : 0;
    return outA - outB
      || aheadOfEntry(a) - aheadOfEntry(b)
      || spacingPenalty(a, span) - spacingPenalty(b, span)
      || dOpp(a) - dOpp(b)
      || squadCohesion(a, span) - squadCohesion(b, span)
      || dAnc(a) - dAnc(b)
      || lateralBias(a) - lateralBias(b);
  });

  // 2. 中排（mid）：排在前排身后一排（dOpp >= frontMaxDOpp + 5），若无前排则取驻区中段
  const poolSortedOpp = [...squadPool].map(dOpp).sort((a, b) => a - b);
  const medianDOpp = poolSortedOpp[Math.floor(poolSortedOpp.length / 2)] ?? 15;
  const targetMidDOpp = frontMaxDOpp !== undefined ? frontMaxDOpp + CELL_FEET : medianDOpp;
  const midMaxDOpp = takeBest(midGroup, (a, b, span) => {
    const rankBucket = (p: Cell): number => {
      if (frontMaxDOpp === undefined) return 0;
      const d = dOpp(p);
      return d >= targetMidDOpp ? 0 : (d >= frontMaxDOpp ? 1 : 2);
    };
    return rankBucket(a) - rankBucket(b)
      || Math.abs(dOpp(a) - targetMidDOpp) - Math.abs(dOpp(b) - targetMidDOpp)
      || spacingPenalty(a, span) - spacingPenalty(b, span)
      || squadCohesion(a, span) - squadCohesion(b, span)
      || (isCellOutside(a) ? 1 : 0) - (isCellOutside(b) ? 1 : 0)
      || dAnc(a) - dAnc(b)
      || lateralBias(a) - lateralBias(b);
  });

  // 3. 后排（back）：排在中排/前排更后侧（dOpp >= prevTierMaxDOpp + 5），可自然退守门廊/门口后排掩护位
  const prevTierDOpp = midMaxDOpp ?? frontMaxDOpp;
  const targetBackDOpp = prevTierDOpp !== undefined ? prevTierDOpp + CELL_FEET : (poolSortedOpp.at(-1) ?? 20);
  takeBest(backGroup, (a, b, span) => {
    const rankBucket = (p: Cell): number => {
      if (prevTierDOpp === undefined) return 0;
      const d = dOpp(p);
      return d >= targetBackDOpp ? 0 : (d >= prevTierDOpp ? 1 : 2);
    };
    return rankBucket(a) - rankBucket(b)
      || (prevTierDOpp !== undefined
        ? Math.abs(dOpp(a) - targetBackDOpp) - Math.abs(dOpp(b) - targetBackDOpp)
        : dOpp(b) - dOpp(a))
      || spacingPenalty(a, span) - spacingPenalty(b, span)
      || squadCohesion(a, span) - squadCohesion(b, span)
      || dAnc(a) - dAnc(b)
      || lateralBias(a) - lateralBias(b);
  });
  const targetFrontDOpp = frontGroup.length === 0 ? medianDOpp
    : Math.min(...frontGroup.map(({ ch }) => dOpp(fallback.get(ch.name)!)));
  const rankTargets = { front: targetFrontDOpp, mid: targetMidDOpp, back: targetBackDOpp };
  const bearingX = opponentSeeds.reduce((sum, at) => sum + at.x - anchorAvgX, 0);
  const bearingY = opponentSeeds.reduce((sum, at) => sum + at.y - anchorAvgY, 0);
  const bearingLength = Math.hypot(bearingX, bearingY);
  const lateral = (at: Cell): number => bearingLength === 0 ? at.y - anchorAvgY
    : (bearingX * (at.y - anchorAvgY) - bearingY * (at.x - anchorAvgX)) / bearingLength;
  const candidatesByRankSpan = new Map<string, readonly FormationCandidate[]>();
  const buildCandidates = (rank: FormationRank, span: number): readonly FormationCandidate[] => {
    const key = `${rank}:${span}`;
    const cached = candidatesByRankSpan.get(key);
    if (cached !== undefined) return cached;
    const target = rankTargets[rank];
    const sourceCells = span <= 1
      ? workingSet
      : baseCandidates.filter((at) => !footprintBlocksMove(map, at, span)
        && footprintCells(at, span, grid).every((fc) => dAnchorMap.has(cellKey(fc)) && !blocked.has(cellKey(fc))));
    const candidates = sourceCells.map((at): FormationCandidate => {
      const cells = span <= 1 ? [at] : footprintCells(at, span, grid);
      const depth = Math.min(...cells.map(dOpp));
      const anchorDistance = Math.min(...cells.map(dAnc));
      const hazardous = cells.some((fc) => unsafe.has(cellKey(fc)));
      return {
        ...at, ...(span > 1 ? { span } : {}), depth, anchorDistance, hazardous,
        rankDeviation: Math.abs(depth - target) + (rank === 'front' ? CELL_FEET * (Number(isCellOutside(at)) + aheadOfEntry(at)) : 0),
      };
    });
    const ordered = orderFormationCandidates(candidates, target, lateral);
    candidatesByRankSpan.set(key, ordered);
    return ordered;
  };

  const rankOrder = { front: 0, mid: 1, back: 2 };
  const solution = solveFormation({
    members: entries.map((entry) => {
      const span = effectiveSpanOf(entry.ch);
      const cands = buildCandidates(entry.rank, span);
      return {
        name: entry.ch.name,
        rank: rankOrder[entry.rank],
        ...(span > 1 ? { span } : {}),
        candidates: entry.z === 0 ? cands : cands.map((at) => ({ ...at, z: entry.z })),
      };
    }),
    occupied: fixed.map(({ ch, cell }) => ({ ...cell, span: effectiveSpanOf(ch) })),
    fixedAllies, cellFeet: CELL_FEET, targetGap: gap, fallback,
    ...(grid === 'hex' ? {
      overlaps: (a, sa, b, sb) => footprintsOverlap2D(a, sa, b, sb, 'hex'),
      gapFeet: (a, sa, b, sb) => footprintDistanceFeet(a, sa, b, sb, 'hex'),
    } : {}),
  }, maxExpansions);
  if (solution === undefined) throw new Error(`房间「${room}」没有可用的完整阵型`);
  for (const [name, at] of solution.positions) {
    (state.positions ??= {})[name] = { x: at.x, y: at.y, ...(at.z !== undefined ? { z: at.z } : {}), room };
  }
  const note = solution.closePairs > 0
    ? `【站位】房间「${room}」${isMonsterSide ? '敌方' : '我方'}部分站位低于目标间距 ${gap} 尺（${solution.closePairs} 对合计少 ${solution.spacingDeficit} 尺）。`
    : undefined;
  return { note, examined: solution.examined };
}

/** 摆位/修正：不算移动力、不触发借机。支持直接坐标、near 锚点、mount 骑乘绑定，以及按前排/中排/后排（formation / rank）全自动排阵 */
export function setPositions(
  c: Campaign,
  placements: readonly Placement[],
  formation?: FormationInput,
): string[] {
  if (!c.initiative && mapOf(c, c.currentRoom)?.review === 'draft') {
    throw new Error(`当前不在战斗中，先用 dnd_initiative start。${DRAFT_PLACEMENT_HINT}`);
  }
  const state = requireInitiative(c);
  const { positions, marks, mounts } = state;
  if (positions !== undefined) state.positions = { ...positions };
  if (marks !== undefined) state.marks = { ...marks };
  if (mounts !== undefined) state.mounts = { ...mounts };
  try {
    return placeFormation(c, state, placements, formation);
  } catch (error) {
    if (positions === undefined) delete state.positions;
    else state.positions = positions;
    if (marks === undefined) delete state.marks;
    else state.marks = marks;
    if (mounts === undefined) delete state.mounts;
    else state.mounts = mounts;
    throw error;
  }
}

function placeFormation(
  c: Campaign,
  state: InitiativeState,
  placements: readonly Placement[],
  formation?: FormationInput,
): string[] {
  if (placements.length === 0 && formation === undefined) {
    throw new Error('set 要给 placements 或 formation（前排/中排/后排自动阵型）');
  }
  const notes: string[] = [];
  const touchedNames: string[] = [];
  const directNames = new Set<string>();
  const prePositions = new Map<string, BattleCell>(
    Object.entries(state.positions ?? {}).map(([k, v]) => [k, { ...v }]),
  );

  const mountedPlacements = placements.filter((p) => p.mark !== true && p.mount !== undefined);
  for (const p of mountedPlacements) {
    directNames.add(requireCharacter(c, p.name).name);
  }
  const directPlacements = placements.filter(
    (p) => p.mount === undefined && (p.mark === true || p.x !== undefined || p.y !== undefined || (p.near !== undefined && p.rank === undefined)),
  );
  const rankedFromPlacements = placements.filter(
    (p) => p.mark !== true && p.mount === undefined && p.x === undefined && p.y === undefined && p.rank !== undefined,
  );

  // 第一阶段：先放置所有地标与显式 x/y、near 单位（如直接给出的敌方站位），供后续阵型自动朝敌排布
  for (const p of directPlacements) {
    if (p.mark === true) {
      const x = requireCoord(p.x, `${p.name} 的 x`);
      const y = requireCoord(p.y, `${p.name} 的 y`);
      const room = markRoom(c, state);
      (state.marks ??= {})[p.name] = { x, y, room };
      continue;
    }
    const ch = requireCharacter(c, p.name);
    if (isAbsent(ch)) throw new Error(`${ch.name} 已暂时移出队伍，不能摆位；等本人点「签到」归队或 dnd_character update absent=false`);
    const room = roomOf(c, ch);
    if (room === undefined) throw new Error(`${ch.name} 没有所在房间，先 dnd_character update room`);
    const map = mapOf(c, room);
    const grid = gridOf(map);
    const z = requireAltitude(p.z, `${p.name} 的 z`, map?.ceiling);
    const span = effectiveSpanOf(ch);
    let at: Cell;
    if (p.x === undefined && p.y === undefined && p.near !== undefined) {
      assertAutoPlacement(map, room);
      const spot = spotCells(c, room, p.near);
      if (spot === undefined) throw unknownSpot(c, room, p.near);
      const taken = (cell: Cell): boolean =>
        occupant(c, room, { ...cell, z }, ch.name, span) !== undefined
        || footprintCells(cell, span, grid).some((fc) => (map && areaAt(map, fc)?.surface !== undefined)
          || (spot.blocking && z < 15 && spot.cells.some((s) => s.x === fc.x && s.y === fc.y)));
      const free = nearestFree(map, spot.cells, taken, span);
      if (free === undefined) throw new Error(`${spot.label} 附近没有足够容纳 ${ch.name}${span > 1 ? `（${sizeLabel(effectiveSizeOf(ch), span, grid)}）` : ''} 的空格了`);
      at = free;
    } else {
      at = { x: requireCoord(p.x, `${p.name} 的 x`), y: requireCoord(p.y, `${p.name} 的 y`) };
      assertPlacement(map, ch, at, z);
    }
    (state.positions ??= {})[ch.name] = { x: at.x, y: at.y, ...(z > 0 ? { z } : {}), room };
    directNames.add(ch.name);
    touchedNames.push(ch.name);
    if (z > 0 && (ch.flySpeed ?? 0) <= 0 && ch.hover !== true && !hasCondition(ch, '飞行术') && mountOf(c, ch.name) === undefined) {
      notes.push(`【DM】${ch.name} 置于高空 ↑${z}尺，但角色卡未记录 fly_speed 且未挂「飞行术」；若天生会飞请用 dnd_character update fly_speed=60 补齐（若为骑乘请勿抬高 z，改用 dnd_position action="mount" 绑定坐骑）。`);
    }
  }

  // 收集按排位（front / mid / back）放置的角色（支持敌方阵型 + 我方阵型）
  type RankedEntry = { ch: Character; room: string; rank: FormationRank; z: number; near?: string };
  const monsterRanked = new Map<string, RankedEntry>();
  const allyRanked = new Map<string, RankedEntry>();

  const registerRanked = (rawName: string, rank: FormationRank, rawZ?: number, near?: string, expectMonster?: boolean): void => {
    const ch = requireCharacter(c, rawName);
    if (directNames.has(ch.name)) return;
    if (isAbsent(ch)) throw new Error(`${ch.name} 已暂时移出队伍，不能摆位；等本人点「签到」归队或 dnd_character update absent=false`);
    if (expectMonster === true && ch.kind !== 'monster') {
      throw new Error(`${ch.name} 不是敌方怪物，不能放进 formation.enemies；请放进 formation.front/mid/back`);
    }
    if (expectMonster === false && ch.kind === 'monster') {
      throw new Error(`${ch.name} 是敌方怪物，不能放进我方 formation.front/mid/back；请用 placements 或 formation.enemies 给出敌方站位`);
    }
    const room = roomOf(c, ch);
    if (room === undefined) throw new Error(`${ch.name} 没有所在房间，先 dnd_character update room`);
    const bucket = ch.kind === 'monster' ? monsterRanked : allyRanked;
    if (expectMonster !== undefined && bucket.has(ch.name)) return;
    const map = mapOf(c, room);
    assertAutoPlacement(map, room);
    const z = requireAltitude(rawZ, `${ch.name} 的 z`, map?.ceiling);
    bucket.set(ch.name, { ch, room, rank, z, ...(near !== undefined ? { near } : {}) });
  };

  for (const p of rankedFromPlacements) {
    registerRanked(p.name, p.rank!, p.z, p.near);
  }
  if (formation?.enemies !== undefined) {
    for (const n of formation.enemies.front ?? []) registerRanked(n, 'front', undefined, undefined, true);
    for (const n of formation.enemies.mid ?? []) registerRanked(n, 'mid', undefined, undefined, true);
    for (const n of formation.enemies.back ?? []) registerRanked(n, 'back', undefined, undefined, true);
  }
  if (formation !== undefined) {
    for (const n of formation.front ?? []) registerRanked(n, 'front', undefined, undefined, false);
    for (const n of formation.mid ?? []) registerRanked(n, 'mid', undefined, undefined, false);
    for (const n of formation.back ?? []) registerRanked(n, 'back', undefined, undefined, false);
    if (formation.autoRest === true) {
      const targetRoom = [...allyRanked.values()][0]?.room ?? markRoom(c, state);
      assertAutoPlacement(mapOf(c, targetRoom), targetRoom);
      for (const orderItem of state.order) {
        const ch = findCharacter(c, orderItem.name);
        if (ch === undefined || ch.kind === 'monster' || isOut(ch) || isAbsent(ch)) continue;
        if (roomOf(c, ch) !== targetRoom) continue;
        if (directNames.has(ch.name) || allyRanked.has(ch.name) || cellOf(c, ch) !== undefined) continue;
        registerRanked(ch.name, inferDefaultRank(ch), undefined, undefined, false);
      }
    }
  }

  // 先清除即将重排阵型的单位旧坐标，避免自己旧位置占格干扰新阵型选点
  for (const e of [...monsterRanked.values(), ...allyRanked.values()]) {
    delete state.positions?.[e.ch.name];
  }

  // 独立入口各成一组。已有坐标始终作为固定点，随后让我方朝已落位的敌人排阵。
  const byEntrance = (items: Iterable<RankedEntry>, isMonsterSide: boolean) => {
    const groups = new Map<string, { room: string; near?: string; isMonsterSide: boolean; entries: RankedEntry[] }>();
    for (const item of items) {
      const key = JSON.stringify([item.room, item.near]);
      const group = groups.get(key);
      if (group === undefined) groups.set(key, { room: item.room, near: item.near, isMonsterSide, entries: [item] });
      else group.entries.push(item);
    }
    return [...groups.values()];
  };
  const groups = [...byEntrance(monsterRanked.values(), true), ...byEntrance(allyRanked.values(), false)];
  let budget = FORMATION_EXPANSION_BUDGET;
  for (const [index, { room, near, isMonsterSide, entries }] of groups.entries()) {
    const side = isMonsterSide ? formation?.enemies : formation;
    const spec = near === undefined ? side : { entry: near, spacing: side?.spacing };
    const allyHintNear = [...allyRanked.values()].find((item) => item.room === room && item.near !== undefined)?.near;
    const partyHintCells = isMonsterSide && (formation !== undefined || allyHintNear !== undefined)
      ? resolveSideAnchorCells(c, room, formation, allyHintNear, false, []) : [];
    const result = placeSideByRanks(c, room, entries, spec, isMonsterSide, Math.floor(budget / (groups.length - index)), partyHintCells);
    budget -= result.examined;
    if (result.note !== undefined) notes.push(result.note);
    for (const item of entries) {
      touchedNames.push(item.ch.name);
      if (item.z > 0 && (item.ch.flySpeed ?? 0) <= 0 && item.ch.hover !== true && !hasCondition(item.ch, '飞行术') && mountOf(c, item.ch.name) === undefined) {
        notes.push(`【DM】${item.ch.name} 置于高空 ↑${item.z}尺，但角色卡未记录 fly_speed 且未挂「飞行术」；若天生会飞请用 dnd_character update fly_speed=60 补齐（若为骑乘请勿抬高 z，改用 dnd_position action="mount" 绑定坐骑）。`);
      }
    }
  }

  // 第二点五阶段：结算显式 mount 骑乘摆位，并同步已被重摆的坐骑所载骑手
  const touchedSet = new Set(touchedNames);
  for (const p of mountedPlacements) {
    const rider = requireCharacter(c, p.name);
    if (isAbsent(rider)) throw new Error(`${rider.name} 已暂时移出队伍，不能摆位；等本人点「签到」归队或 dnd_character update absent=false`);
    const mount = requireCharacter(c, p.mount!);
    if (rider.name === mount.name) throw new Error(`${rider.name} 不能骑乘自己`);
    if (isAbsent(mount) || isOut(mount) || mount.hp <= 0) throw new Error(`坐骑 ${mount.name} 不在场或已倒下，无法骑乘`);
    if (isHostile(rider, mount)) throw new Error(`${mount.name} 是敌对单位，不能直接绑定骑乘`);
    const riderRoom = roomOf(c, rider);
    const mountCell = cellOf(c, mount);
    if (mountCell === undefined) throw new Error(`坐骑 ${mount.name} 还没摆位，请在同一批 placements / formation 中先给出坐骑站位`);
    if (riderRoom !== mountCell.room) throw new Error(`${rider.name} 与坐骑 ${mount.name} 不在同一个房间，不能绑定骑乘`);
    if (state.mounts?.[mount.name] !== undefined) throw new Error(`${mount.name} 正骑在 ${state.mounts[mount.name]} 身上，不能叠罗汉`);
    if (ridersOf(c, rider.name).length > 0) throw new Error(`${rider.name} 身上还有骑手，不能同时骑乘其他生物`);
    const map = mapOf(c, mountCell.room);
    const grid = gridOf(map);
    const mountSpan = effectiveSpanOf(mount);
    const riderSpan = effectiveSpanOf(rider);
    const z = p.z !== undefined ? requireAltitude(p.z, `${rider.name} 的 z`, map?.ceiling) : (mountCell.z ?? 0);
    let at: Cell = { x: mountCell.x, y: mountCell.y };
    if (p.x !== undefined || p.y !== undefined) {
      at = { x: requireCoord(p.x ?? mountCell.x, `${rider.name} 的 x`), y: requireCoord(p.y ?? mountCell.y, `${rider.name} 的 y`) };
      if (!footprintsOverlap2D(at, riderSpan, mountCell, mountSpan, grid)) {
        throw new Error(`${rider.name} 指定坐标 (${at.x},${at.y}) 不在坐骑 ${mount.name}${fmtActorCoord(mount, mountCell, grid)} 的占格范围内`);
      }
    }
    (state.positions ??= {})[rider.name] = { x: at.x, y: at.y, ...(z > 0 ? { z } : {}), room: mountCell.room };
    (state.mounts ??= {})[rider.name] = mount.name;
    touchedSet.add(rider.name);
    touchedNames.push(rider.name);
    if (SIZE_RANK[effectiveSizeOf(mount)] <= SIZE_RANK[effectiveSizeOf(rider)]) {
      notes.push(`【DM】按 5e 规则坐骑体型通常须比骑手至少大 1 档（当前 ${mount.name} 为${SIZE_NAMES[effectiveSizeOf(mount)]}、${rider.name} 为${SIZE_NAMES[effectiveSizeOf(rider)]}），请确认本桌裁定。`);
    }
  }

  // 若坐骑在本次 set 中被挪位且其骑手未被单独改位，自动携带骑手同步；若骑手被单独移出坐骑范围则自动解绑
  for (const name of [...touchedSet]) {
    const ch = findCharacter(c, name);
    const newCell = state.positions?.[name];
    if (ch === undefined || newCell === undefined) continue;
    const oldCell = prePositions.get(name);
    if (oldCell !== undefined && (oldCell.x !== newCell.x || oldCell.y !== newCell.y || (oldCell.z ?? 0) !== (newCell.z ?? 0))) {
      const movedRiders = syncMountedRiders(c, ch, oldCell, newCell, gridOfRoom(c, newCell.room), touchedSet);
      for (const r of movedRiders) touchedNames.push(r.name);
    }
    const existingMountName = state.mounts?.[name];
    if (existingMountName !== undefined && !mountedPlacements.some((p) => requireCharacter(c, p.name).name === name)) {
      const mCh = findCharacter(c, existingMountName);
      const mCell = mCh === undefined ? undefined : cellOf(c, mCh);
      if (mCh === undefined || mCell === undefined || mCell.room !== newCell.room
        || !footprintsOverlap3D(newCell, effectiveSpanOf(ch), mCell, effectiveSpanOf(mCh), gridOfRoom(c, newCell.room))) {
        delete state.mounts![name];
        if (Object.keys(state.mounts!).length === 0) delete state.mounts;
      }
    }
  }

  // 骑乘只豁免重叠，仍须检查自动布阵、绑定和同步后的完整占地。
  for (const name of [...new Set(touchedNames)]) {
    const ch = requireCharacter(c, name);
    const cell = state.positions?.[ch.name];
    if (cell === undefined) continue;
    assertPlacement(mapOf(c, cell.room), ch, cell, cell.z ?? 0);
    const span = effectiveSpanOf(ch);
    const other = occupant(c, cell.room, cell, ch.name, span);
    if (other !== undefined && !notes.some((n) => n.includes(ch.name) && (n.includes('同一格') || n.includes('占格重叠')))) {
      const otherSpan = effectiveSpanOf(other);
      const otherCell = state.positions?.[other.name];
      const cellGrid = gridOfRoom(c, cell.room);
      const mountTip = !isHostile(ch, other)
        ? `（若为骑乘请用 dnd_position action="mount" name="${ch.name}" mount="${other.name}" 绑定，双方合法共享占格并同步移动，无需抬高 z）`
        : '';
      if (span === 1 && otherSpan === 1) {
        notes.push(`【DM】${ch.name} 和 ${other.name} 在同一格 ${fmtCoord(cell)}，不是故意的话改一下${mountTip}。`);
      } else {
        notes.push(`【DM】${ch.name}${fmtActorCoord(ch, cell, cellGrid)} 和 ${other.name}${otherCell ? fmtActorCoord(other, otherCell, cellGrid) : ''} 占格重叠，不是故意的话改一下${mountTip}。`);
      }
    }
  }
  return notes;
}

/**
 * 战斗中体型变化（如施放变形术变成巨型霸王龙、变巨术增大一档、或修改 size）后自动校验并微调占格锚点：
 * 若原位置展开会撞墙或重叠，优先寻找包含/紧邻原格子的最近合法展开位。
 */
export function adjustAnchorOnResize(c: Campaign, ch: Character): string | undefined {
  if (c.initiative?.positions === undefined) return undefined;
  const cell = cellOf(c, ch);
  if (cell === undefined) return undefined;
  const size = effectiveSizeOf(ch);
  const span = effectiveSpanOf(ch);
  if (span <= 1) return undefined;
  const map = mapOf(c, cell.room);
  const grid = gridOf(map);
  const z = cell.z ?? 0;
  const highAlt = z >= 15;
  const fitsWalls = (at: Cell): boolean =>
    fitsGrid(at, span, grid)
    && !footprintBlocksMove(map, at, span, highAlt);
  const fitsAll = (at: Cell): boolean =>
    fitsWalls(at) && occupant(c, cell.room, { ...at, z }, ch.name, span) === undefined;

  if (fitsAll(cell)) {
    return `${ch.name} 当前体型为${sizeLabel(size, span, grid)}，占格 ${fmtActorCoord(ch, cell, grid)}`;
  }

  const candidates: Array<{ x: number; y: number; dist: number }> = [];
  if (grid === 'hex') {
    for (const r of [0, 1, 2]) {
      for (const pt of hexRing(cell, r)) {
        candidates.push({ x: pt.x, y: pt.y, dist: hexDistanceCells(pt, cell) });
      }
    }
  } else {
    for (let dy = 0; dy < span; dy++) {
      for (let dx = 0; dx < span; dx++) {
        candidates.push({ x: cell.x - dx, y: cell.y - dy, dist: dx + dy });
      }
    }
  }
  candidates.sort((a, b) => a.dist - b.dist || a.y - b.y || a.x - b.x);

  const clean = candidates.find((cand) => fitsAll(cand));
  if (clean !== undefined) {
    const nextCell: BattleCell = { x: clean.x, y: clean.y, ...(z > 0 ? { z } : {}), room: cell.room };
    c.initiative.positions[ch.name] = nextCell;
    return `${ch.name} 体型变为${sizeLabel(size, span, grid)}，已自动微调占格为 ${fmtActorCoord(ch, nextCell, grid)} 以避开墙壁/其他生物`;
  }
  const wallOnly = candidates.find((cand) => fitsWalls(cand));
  if (wallOnly !== undefined) {
    const nextCell: BattleCell = { x: wallOnly.x, y: wallOnly.y, ...(z > 0 ? { z } : {}), room: cell.room };
    c.initiative.positions[ch.name] = nextCell;
    const clash = occupant(c, cell.room, nextCell, ch.name, span);
    return `【DM】${ch.name} 体型变为${sizeLabel(size, span, grid)}，已微调占格为 ${fmtActorCoord(ch, nextCell, grid)}，但仍与 ${clash?.name ?? '其他生物'} 占格重叠，请按规则将邻近单位挪开或用 dnd_position set 调整`;
  }
  return `【DM】${ch.name} 体型变为${sizeLabel(size, span, grid)}，但当前所处空间不足以完整展开（可判定空间受限、用 dnd_position set 移至空旷处，或用 squeeze=true 挤压通行）`;
}

/** 标记跟着当前行动者的房间走；战斗跨房间时它才是 DM 正在描述的那一间 */
function markRoom(c: Campaign, state: InitiativeState): string {
  const current = state.order[state.turn];
  const ch = current === undefined ? undefined : findCharacter(c, current.name);
  return (ch === undefined ? undefined : roomOf(c, ch)) ?? c.currentRoom;
}

export function removePosition(c: Campaign, name: string): string {
  const state = requireInitiative(c);
  if (state.marks?.[name] !== undefined) {
    delete state.marks[name];
    return `已移除标记 ${name}`;
  }
  const ch = requireCharacter(c, name);
  delete state.positions?.[ch.name];
  clearMountLinks(state, ch.name);
  return `${ch.name} 已从站位上拿掉`;
}

export interface MountOptions {
  x?: number;
  y?: number;
  dash?: boolean;
  reaction?: boolean;
  ignoreStateMods?: boolean;
}

/** 骑上坐骑（5e：需位于 5 尺内，消耗一半移动力；绑定后双方合法共享占格，移动坐骑自动携带骑手同步移动） */
export function mountOnGrid(c: Campaign, riderName: string, mountName: string, options: MountOptions = {}): string {
  const state = requireInitiative(c);
  const rider = requireCharacter(c, riderName);
  const mount = requireCharacter(c, mountName);
  if (rider.name === mount.name) throw new Error('不能骑乘自己');
  if (isAbsent(rider) || isOut(rider) || rider.hp <= 0) throw new Error(`${rider.name} 不在场或已倒下，无法骑乘`);
  if (isAbsent(mount) || isOut(mount) || mount.hp <= 0) throw new Error(`坐骑 ${mount.name} 不在场或已倒下，无法骑乘`);
  if (isHostile(rider, mount) && options.ignoreStateMods !== true) {
    throw new Error(`${mount.name} 是敌对单位，不能直接骑乘（5e 仅允许骑乘自愿生物；特殊裁定传 ignore_state_mods=true）`);
  }
  const riderCell = cellOf(c, rider);
  const mountCell = cellOf(c, mount);
  if (riderCell === undefined) throw new Error(`${rider.name} 还没摆位，先 dnd_position set`);
  if (mountCell === undefined) throw new Error(`坐骑 ${mount.name} 还没摆位，先 dnd_position set`);
  if (riderCell.room !== mountCell.room) throw new Error(`${rider.name} 与 ${mount.name} 不在同一个房间，无法骑乘`);
  if (state.mounts?.[mount.name] !== undefined) {
    throw new Error(`${mount.name} 正骑在 ${state.mounts[mount.name]} 身上，不能叠罗汉`);
  }
  const existingRiders = ridersOf(c, rider.name);
  if (existingRiders.length > 0) {
    throw new Error(`${rider.name} 身上还有骑手（${existingRiders.map((r) => r.name).join('、')}），不能同时骑乘其他生物`);
  }
  const map = mapOf(c, mountCell.room);
  const grid = gridOf(map);
  const riderSpan = effectiveSpanOf(rider);
  const mountSpan = effectiveSpanOf(mount);

  const targetCoord: Cell = options.x !== undefined || options.y !== undefined
    ? { x: requireCoord(options.x ?? mountCell.x, 'x'), y: requireCoord(options.y ?? mountCell.y, 'y') }
    : { x: mountCell.x, y: mountCell.y };
  if (!footprintsOverlap2D(targetCoord, riderSpan, mountCell, mountSpan, grid)) {
    throw new Error(`指定的 (${targetCoord.x},${targetCoord.y}) 不在坐骑 ${mount.name}${fmtActorCoord(mount, mountCell, grid)} 的占格范围内`);
  }
  assertPlacement(map, rider, targetCoord, mountCell.z ?? 0);
  const nextCell: BattleCell = {
    x: targetCoord.x,
    y: targetCoord.y,
    ...(mountCell.z !== undefined && mountCell.z > 0 ? { z: mountCell.z } : {}),
    room: mountCell.room,
  };

  if (state.mounts?.[rider.name] === mount.name) {
    (state.positions ??= {})[rider.name] = nextCell;
    return `${rider.name} 已骑在 ${mount.name} 身上（${fmtActorCoord(rider, nextCell, grid)}）。`;
  }

  const dist = actorDistanceFeet(riderCell, rider, mountCell, mount, grid);
  if (dist > MELEE_REACH_FEET) {
    throw new Error(`${rider.name} 离 ${mount.name} 还有 ${dist} 尺，先 dnd_position move to="${mount.name}" 贴近到 5 尺内再上马`);
  }
  if (!footprintsOverlap3D(riderCell, riderSpan, mountCell, mountSpan, grid)
    && wallBetweenFootprints(map, riderCell, riderSpan, mountCell, mountSpan) !== undefined) {
    throw new Error(`${rider.name} 与 ${mount.name} 之间隔着墙或障碍，无法直接上马`);
  }

  const reaction = options.reaction === true;
  let cost = 0;
  let totalFeet = state.moved?.[rider.name] ?? 0;
  let speed = rider.speed ?? DEFAULT_SPEED;
  if (!reaction && options.ignoreStateMods !== true) {
    const moveInfo = movementSpeedInfo(rider, rider.speed ?? DEFAULT_SPEED);
    if (moveInfo.zeroSpeed) {
      throw new Error(`${rider.name} 当前移动速度为 0（${moveInfo.zeroReasons.join('、')}），无法上马`);
    }
    const alreadyDashed = state.dashed?.includes(rider.name) === true;
    const wantsDash = options.dash === true && !alreadyDashed;
    if (wantsDash) assertTurnActionAllowed(ensureTurnState(c), rider, 'action');
    const dashed = alreadyDashed || wantsDash;
    speed = moveInfo.baseSpeed * (dashed ? 2 : 1);
    cost = Math.floor(moveInfo.baseSpeed / 2);
    if (totalFeet + cost > speed) {
      throw new Error(`${rider.name} 上马需消耗一半移动力（${cost} 尺），本回合剩余 ${Math.max(0, speed - totalFeet)}/${speed} 尺不足${dashed ? '' : '（若冲刺请传 dash=true）'}`);
    }
    if (wantsDash) {
      state.dashed = [...(state.dashed ?? []), rider.name];
      const ts = ensureTurnState(c);
      if (ts?.actor === rider.name) ts.actionUsed ??= '冲刺';
    }
    totalFeet += cost;
    (state.moved ??= {})[rider.name] = totalFeet;
  }

  (state.positions ??= {})[rider.name] = nextCell;
  (state.mounts ??= {})[rider.name] = mount.name;
  pushLog(c, `${rider.name} 骑上 ${mount.name}（${fmtCoord(nextCell)}）`);

  const lines = [
    `${rider.name}${cost > 0 ? ` 花费 ${cost} 尺移动力（半速）` : ' '}骑上 ${mount.name}，同步至 ${fmtActorCoord(rider, nextCell, grid)}${cost > 0 ? `（本回合累计 ${totalFeet}/${speed} 尺）` : ''}。`,
    `此后移动坐骑 ${mount.name} 会自动携带 ${rider.name} 同步移动，双方合法共享占格不判重叠；下马用 dnd_position action="dismount" name="${rider.name}"。`,
  ];
  const rSize = effectiveSizeOf(rider);
  const mSize = effectiveSizeOf(mount);
  if (SIZE_RANK[mSize] <= SIZE_RANK[rSize]) {
    lines.push(`【DM】按 5e 规则坐骑体型通常须比骑手至少大 1 档（当前 ${mount.name} 为${SIZE_NAMES[mSize]}、${rider.name} 为${SIZE_NAMES[rSize]}），请确认本桌裁定。`);
  }
  return lines.join('\n');
}

export interface DismountOptions {
  x?: number;
  y?: number;
  z?: number;
  dash?: boolean;
  reaction?: boolean;
  ignoreStateMods?: boolean;
  roller?: Roller;
  globalEffects?: Record<string, CustomEffectDef>;
}

/** 下马（5e：消耗一半移动力，落到坐骑 5 尺内不重叠的相邻空格；高空下马自动判定坠落） */
export function dismountOnGrid(c: Campaign, riderName: string, options: DismountOptions = {}): string {
  const state = requireInitiative(c);
  const rider = requireCharacter(c, riderName);
  const mountName = state.mounts?.[rider.name];
  if (mountName === undefined) throw new Error(`${rider.name} 当前没有处于骑乘状态`);
  const mount = findCharacter(c, mountName);
  const mountCell = mount === undefined ? undefined : cellOf(c, mount);
  if (mount === undefined || mountCell === undefined || isOut(mount) || mount.hp <= 0 || mountCell.room !== roomOf(c, rider)) {
    delete state.mounts![rider.name];
    if (Object.keys(state.mounts!).length === 0) delete state.mounts;
    return `${rider.name} 已解除骑乘状态。`;
  }

  const map = mapOf(c, mountCell.room);
  const grid = gridOf(map);
  const riderSpan = effectiveSpanOf(rider);
  const mountSpan = effectiveSpanOf(mount);
  const landingZ = options.z !== undefined ? requireAltitude(options.z, 'z', map?.ceiling) : (mountCell.z ?? 0);
  const occupiedByAnyOther = (at: { x: number; y: number; z?: number }): Character | undefined =>
    placedIn(c, mountCell.room).find(
      ({ ch, cell }) => ch.name !== rider.name && footprintsOverlap3D(at, riderSpan, cell, effectiveSpanOf(ch), grid),
    )?.ch;

  let dest: Cell;
  if (options.x !== undefined || options.y !== undefined) {
    dest = { x: requireCoord(options.x ?? mountCell.x, 'x'), y: requireCoord(options.y ?? mountCell.y, 'y') };
    if (!fitsGrid(dest, riderSpan, grid)) throw new Error(`${rider.name} 下马落点 (${dest.x},${dest.y}) 超出坐标范围 0-${MAX_COORD}`);
    if (footprintBlocksMove(map, dest, riderSpan, landingZ >= 15)) {
      const blockedCell = footprintCells(dest, riderSpan, grid).find((fc) => blocksMove(map, fc, landingZ >= 15)) ?? dest;
      throw new Error(`(${blockedCell.x},${blockedCell.y}) 是${terrainHere(map!, blockedCell)}，无法下马落脚`);
    }
    const cand3d = { ...dest, z: landingZ };
    if (footprintsOverlap3D(cand3d, riderSpan, mountCell, mountSpan, grid)) {
      throw new Error(`下马落点 ${fmtCoord(cand3d)} 仍在坐骑 ${mount.name} 的占格内，请选坐骑周围 5 尺的空格`);
    }
    if (footprintDistanceFeet(cand3d, riderSpan, mountCell, mountSpan, grid) > MELEE_REACH_FEET) {
      throw new Error(`下马落点 ${fmtCoord(cand3d)} 离坐骑 ${mount.name} 超过 5 尺，请选相邻空格`);
    }
    if (wallBetweenFootprints(map, dest, riderSpan, mountCell, mountSpan) !== undefined) {
      throw new Error(`下马落点 (${dest.x},${dest.y}) 与坐骑 ${mount.name} 之间隔着墙或障碍`);
    }
    const clash = occupiedByAnyOther(cand3d);
    if (clash !== undefined) throw new Error(`${fmtCoord(cand3d)} 已经站着 ${clash.name}，换一格下马`);
  } else {
    const taken = (cand: Cell): boolean => {
      const cand3d = { ...cand, z: landingZ };
      return footprintsOverlap3D(cand3d, riderSpan, mountCell, mountSpan, grid)
        || footprintDistanceFeet(cand3d, riderSpan, mountCell, mountSpan, grid) > MELEE_REACH_FEET
        || wallBetweenFootprints(map, cand, riderSpan, mountCell, mountSpan) !== undefined
        || occupiedByAnyOther(cand3d) !== undefined;
    };
    const free = nearestFree(map, footprintCells(mountCell, mountSpan, grid), taken, riderSpan);
    if (free === undefined || footprintDistanceFeet({ ...free, z: landingZ }, riderSpan, mountCell, mountSpan, grid) > MELEE_REACH_FEET) {
      throw new Error(`坐骑 ${mount.name} 周围 5 尺没有可落脚的空格，无法下马`);
    }
    dest = free;
  }

  const reaction = options.reaction === true;
  let cost = 0;
  let totalFeet = state.moved?.[rider.name] ?? 0;
  let speed = rider.speed ?? DEFAULT_SPEED;
  if (!reaction && options.ignoreStateMods !== true) {
    const moveInfo = movementSpeedInfo(rider, rider.speed ?? DEFAULT_SPEED);
    if (moveInfo.zeroSpeed) {
      throw new Error(`${rider.name} 当前移动速度为 0（${moveInfo.zeroReasons.join('、')}），无法主动下马`);
    }
    const alreadyDashed = state.dashed?.includes(rider.name) === true;
    const wantsDash = options.dash === true && !alreadyDashed;
    if (wantsDash) assertTurnActionAllowed(ensureTurnState(c), rider, 'action');
    const dashed = alreadyDashed || wantsDash;
    speed = moveInfo.baseSpeed * (dashed ? 2 : 1);
    cost = Math.floor(moveInfo.baseSpeed / 2);
    if (totalFeet + cost > speed) {
      throw new Error(`${rider.name} 下马需消耗一半移动力（${cost} 尺），本回合剩余 ${Math.max(0, speed - totalFeet)}/${speed} 尺不足${dashed ? '' : '（若冲刺请传 dash=true）'}`);
    }
    if (wantsDash) {
      state.dashed = [...(state.dashed ?? []), rider.name];
      const ts = ensureTurnState(c);
      if (ts?.actor === rider.name) ts.actionUsed ??= '冲刺';
    }
    totalFeet += cost;
    (state.moved ??= {})[rider.name] = totalFeet;
  }

  const landingCell: BattleCell = { x: dest.x, y: dest.y, ...(landingZ > 0 ? { z: landingZ } : {}), room: mountCell.room };
  (state.positions ??= {})[rider.name] = landingCell;
  delete state.mounts![rider.name];
  if (Object.keys(state.mounts!).length === 0) delete state.mounts;
  pushLog(c, `${rider.name} 从 ${mount.name} 下马至 ${fmtCoord(landingCell)}`);

  const crashLines = landingZ > 0 ? checkAirborneCrash(c, rider, options.roller ?? cryptoRoller, options.globalEffects) : [];
  const finalCell = state.positions[rider.name] ?? landingCell;
  const lines = [
    `${rider.name}${cost > 0 ? ` 花费 ${cost} 尺移动力（半速）` : ' '}从 ${mount.name} 下马，落位 ${fmtActorCoord(rider, finalCell, grid)}${cost > 0 ? `（本回合累计 ${totalFeet}/${speed} 尺）` : ''}。`,
    ...crashLines.map((l) => `【DM】${l}`),
  ];
  return lines.join('\n');
}

/** 放置或更新战场持续区域效果（黑暗术、毒雾、蛛网术、荆棘丛生、月华之光等） */
export function upsertBattleZone(
  c: Campaign,
  raw: BattleZoneInput,
): { zone: BattleZone; broken: string[]; affected: string[] } {
  const state = requireInitiative(c);
  const caster = raw.source !== undefined ? requireCharacter(c, raw.source) : undefined;
  const room = raw.room ?? (caster !== undefined ? roomOf(c, caster) : undefined) ?? markRoom(c, state);
  const x = requireCoord(raw.x, '区域 x');
  const y = requireCoord(raw.y, '区域 y');
  const seqHint = (state.zones?.length ?? 0) + 1;
  const prevSameZone = caster !== undefined
    ? (state.zones ?? []).find((z) => z.concentration === true && z.source === caster.name && normalizeCondition(z.name) === normalizeCondition(raw.name))
    : undefined;
  const zone = createBattleZoneInput({
    ...raw,
    room,
    x,
    y,
    ...(caster !== undefined ? { source: caster.name } : {}),
    ...(raw.rounds === undefined && prevSameZone?.roundsLeft !== undefined ? { rounds: prevSameZone.roundsLeft } : {}),
    ...(raw.saveDc === undefined && prevSameZone?.saveDc !== undefined ? { saveDc: prevSameZone.saveDc } : {}),
  }, seqHint);

  const broken: string[] = [];
  if (zone.concentration === true && zone.source !== undefined) {
    const prevSpells = concentratingSpellNames(c, zone.source).filter((sName) => normalizeCondition(sName) !== normalizeCondition(zone.name));
    if (prevSpells.length > 0) {
      broken.push(...breakConcentration(c, zone.source, `改换专注为「${zone.name}」`));
      for (const line of broken) pushLog(c, line);
    }
  }

  const existing = (state.zones ?? []).filter((z) => {
    if (z.id === zone.id) return false;
    // 同一施法者重放/挪动同名专注区域（如移动月华之光）时原地更新，不留残影
    if (zone.concentration === true && zone.source !== undefined && z.source === zone.source && normalizeCondition(z.name) === normalizeCondition(zone.name)) return false;
    return true;
  });
  existing.push(zone);
  state.zones = existing;
  if (zone.concentration === true && caster !== undefined) {
    caster.concentrationState = {
      name: normalizeCondition(zone.name),
      ...(zone.roundsLeft !== undefined ? { roundsLeft: zone.roundsLeft } : {}),
    };
  }
  pushLog(c, `放置战场区域：${formatZoneSummary(zone, c)}`);

  const affected = placedIn(c, room)
    .filter(({ ch, cell }) => zonesAtFootprint(c, room, cell, effectiveSpanOf(ch)).some((z) => z.id === zone.id))
    .map(({ ch }) => ch.name);
  return { zone, broken, affected };
}

/** 手动移除战场持续区域（按区域 id 或名称） */
export function removeBattleZone(c: Campaign, idOrName: string, room?: string): BattleZone[] {
  const state = requireInitiative(c);
  const q = idOrName.trim();
  if (!q) throw new Error('remove_zone 要给 name（区域名称或 id）');
  const list = state.zones ?? [];
  const removed = list.filter((z) => (room === undefined || z.room === room) && (z.id === q || z.name === q || z.name.includes(q)));
  if (removed.length === 0) {
    const existing = list.map((z) => `${z.name}(${z.id})`).join('、') || '无';
    throw new Error(`找不到持续区域「${q}」。当前场上区域：${existing}`);
  }
  const rest = list.filter((z) => !removed.includes(z));
  if (rest.length === 0) delete state.zones;
  else state.zones = rest;
  for (const r of removed) {
    pushLog(c, `移除战场区域「${r.name}」`);
    if (r.concentration === true && r.source !== undefined) {
      const caster = findCharacter(c, r.source);
      if (caster !== undefined) syncConcentrationAfterRemoval(c, caster, [r.name]);
    }
  }
  return removed;
}

export function moveResultText(r: MoveResult): string {
  const how = [
    r.swapped !== undefined ? `与 ${r.swapped.name} 交换站位` : '',
    r.detour ? '绕开挡路的' : '',
    r.dragged !== undefined ? `拖着 ${r.dragged.name}` : '',
  ].filter(Boolean).join('，');
  const fromStr = (r.span ?? 1) > 1 ? formatFootprintCoord(r.from, r.span, r.size, r.grid) : fmtCoord(r.from);
  const toStr = (r.span ?? 1) > 1 ? formatFootprintCoord(r.to, r.span, r.size, r.grid) : fmtCoord(r.to);
  const lines = r.teleported === true
    ? [`${r.name} 瞬移 ${fromStr}→${toStr}（直线 ${r.feet} 尺，不触发借机、不消耗步行移动力；本回合已走 ${r.totalFeet}/${r.speed} 尺）`]
    : [`${r.name} ${fromStr}→${toStr}，走 ${r.feet} 尺${how ? `（${how}）` : ''}，本回合累计 ${r.totalFeet}/${r.speed} 尺${r.dashed ? '（冲刺）' : ''}`];
  const now = [
    (r.to.z ?? 0) > 0 ? `离地 ${r.to.z} 尺` : '',
    r.where !== undefined ? `站在${r.where}` : '',
    r.adjacent.length > 0 ? `贴身：${r.adjacent.join('、')}` : '没贴着敌人',
  ].filter(Boolean);
  const partnerSuffix = [
    r.dragged !== undefined ? `；${r.dragged.name} 在 ${fmtCoord(r.dragged.to)}` : '',
    r.carriedRiders !== undefined && r.carriedRiders.length > 0
      ? `；携骑手 ${r.carriedRiders.map((cr) => `${cr.name}→${fmtCoord(cr.to)}`).join('、')}`
      : '',
    r.swapped !== undefined ? `；${r.swapped.name} 换至 ${fmtCoord(r.swapped.to)}` : '',
  ].join('');
  lines.push(`现在：${now.join('；')}${partnerSuffix}`);
  if (r.short !== undefined) lines.push(`【DM】${r.short}。`);
  if (r.totalFeet > r.speed) lines.push(`【DM】超过速度 ${r.speed}：${r.dashed ? '冲刺也不够' : '没冲刺的话要传 dash=true'}，不合法就 dnd_undo。`);
  if (r.disengaged) lines.push('撤离：这次移动不触发借机。');
  if (r.stayedIn.length > 0) lines.push(`贴着 ${r.stayedIn.join('、')} 挪位，全程没离开触及，不触发借机。`);
  if (r.provokes.length > 0) {
    lines.push(`【DM】离开了 ${r.provokes.join('、')} 的触及范围：他们可以借机，消耗反应，到各自下回合开始恢复。`);
  }
  if (r.enters.length > 0) {
    lines.push(`【DM】进入 ${r.enters.map((e) => `${e.name} 的 ${e.reach} 尺触及（${e.reaction}）`).join('、')}：可以借机，用 dnd_check ... reaction=true 结算。`);
  }
  lines.push(...r.notes.map((n) => `【DM】${n}`));
  if (r.opportunity !== undefined) {
    const oppNames = r.opportunity.reactors.map((o) => `${o.character}·${o.reaction}${o.dmManaged === true ? '[DM托管]' : ''}`).join('、');
    const allDmOrNpc = r.opportunity.reactors.every((o) => o.npc === true || o.dmManaged === true);
    lines.push(allDmOrNpc
      ? `【移动待结算】在触发处停下：${oppNames}（均由 DM 托管/控制，无需等玩家按钮，也不能提前 next 或走完剩余路程）。可直接调用 dnd_check type=attack reaction=true target=${r.name}（免传 authorization）代为借机，或传 dnd_apply target=${r.name} decline=[角色名] + settle=true 继续移动。`
      : `【移动待结算】在触发处停下：${oppNames}。先问玩家，不能提前 next、攻击或走完剩余路程。借机用 dnd_check type=attack reaction=true target=${r.name}；不用传 dnd_apply target=${r.name} decline=[角色名]；全部处理后 settle=true 继续移动。`);
  }
  if (r.swapConsent !== undefined) {
    lines.push(`【换位待确认】${r.name} 已就位 ${fmtCoord(r.to)}，请求与 ${r.swapConsent.ally} ${fmtCoord(r.swapConsent.allyCell)} 交换站位（不消耗反应）。请先询问 ${r.swapConsent.ally} 的玩家本人点击下方「同意换位 / 不同意」按钮或打字回复，在此之前停下，不能提前 next 或攻击。本人同意后调用 dnd_apply target="${r.name}" settle=true 完成换位；若不同意或跳过则传 dnd_apply target="${r.name}" decline=["${r.swapConsent.ally}"] settle=true 停在原位。`);
  }
  return lines.join('\n');
}

/** 先攻表里还没摆位的人（换了房间的也算） */
export function unplaced(c: Campaign): string[] {
  return (c.initiative?.order ?? []).flatMap((e) => {
    const ch = findCharacter(c, e.name);
    return ch !== undefined && !isOut(ch) && cellOf(c, ch) === undefined ? [ch.name] : [];
  });
}

/**
 * 计算某角色在当前剩余移动力下，可拆分移动近战触及的远端敌方目标（含是否自动绕开危险领域）。
 * - 默认仅在房间存在持续区域/光环时返回，避免空旷普通战斗刷屏；
 * - 传入 `{ always: true }` 时（如连击中途击倒当前目标、仍有剩余攻击与移动力），始终计算可转火可达性。
 */
export function combatReachabilityHint(
  c: Campaign,
  ch: Character,
  globalEffects?: Record<string, CustomEffectDef>,
  options: { always?: boolean } = {},
): string | undefined {
  if (c.initiative === undefined || isOut(ch) || ch.hp <= 0) return undefined;
  const from = cellOf(c, ch);
  if (from === undefined) return undefined;
  if (options.always !== true && !hasActiveDomainsInRoom(c, from.room, globalEffects)) return undefined;
  const state = c.initiative;
  const dashed = state.dashed?.includes(ch.name) === true;
  const fromZ = from.z ?? 0;
  const rawSpeed = fromZ > 0
    ? (ch.flySpeed ?? (hasCondition(ch, '飞行术') ? 60 : (ch.speed ?? DEFAULT_SPEED)))
    : (ch.speed ?? DEFAULT_SPEED);
  const mInfo = movementSpeedInfo(ch, rawSpeed);
  if (mInfo.zeroSpeed) return undefined;
  const standCost = hasCondition(ch, '倒地') && state.turnState?.stoodUp !== true ? Math.floor(mInfo.baseSpeed / 2) : 0;
  const totalAvail = mInfo.baseSpeed * (dashed ? 2 : 1);
  const used = (state.moved?.[ch.name] ?? 0) + standCost;
  const remFeet = totalAvail - used;
  if (remFeet < CELL_FEET) return undefined;

  const map = mapOf(c, from.room);
  const grid = gridOf(map);
  const others = placedIn(c, from.room).filter(({ ch: o }) => o.name !== ch.name);
  const foes = others.filter(({ ch: o }) => isHostile(ch, o) && !(ch.kind !== 'monster' && hiddenFromPlayers(o)));
  if (foes.length === 0) return undefined;

  const chSize = effectiveSizeOf(ch);
  const chSpan = effectiveSpanOf(ch);
  const meleeReach = Math.max(...characterReaches(ch));
  const highAlt = fromZ >= 15;
  const blocked = (at: Cell): boolean =>
    others.some(({ ch: o, cell }) => isHostile(ch, o) && footprintsOverlap3D({ ...at, z: fromZ }, chSpan, cell, effectiveSpanOf(o), grid) && !canPassThroughHostile(chSize, effectiveSizeOf(o)));
  const taken = (at: Cell): boolean =>
    others.some(({ ch: o, cell }) => footprintsOverlap3D({ ...at, z: fromZ }, chSpan, cell, effectiveSpanOf(o), grid));
  const cellCostMult = (at: Cell): number => extraCellCostMultiplier(c, ch, { ...at, z: fromZ }, from.room, globalEffects, chSpan);
  const entersHazard = (a: Cell, b: Cell): boolean =>
    stepHazardNamesAt(c, ch, { ...a, z: fromZ }, { ...b, z: fromZ }, from.room, globalEffects, chSpan).length > 0;

  const safeReached = walk(map, from, {
    blocked,
    costFactor: 1,
    highAltitude: highAlt,
    cellCostMultiplier: cellCostMult,
    span: chSpan,
    avoid: entersHazard,
    maxFeet: remFeet,
  });
  const anyReached = walk(map, from, {
    blocked,
    costFactor: 1,
    highAltitude: highAlt,
    cellCostMultiplier: cellCostMult,
    span: chSpan,
    maxFeet: remFeet,
  });

  const minFeetToFoe = (reachedMap: Map<string, Reach>, foeCell: BattleCell, foeSpan: number): number | undefined => {
    let best: number | undefined;
    for (const [k, r] of reachedMap) {
      const at = parseKey(k);
      if (taken(at) && !(at.x === from.x && at.y === from.y)) continue;
      if (footprintDistanceFeet({ ...at, z: fromZ }, chSpan, foeCell, foeSpan, grid) > meleeReach) continue;
      if (wallBetweenFootprints(map, at, chSpan, foeCell, foeSpan) !== undefined) continue;
      if (best === undefined || r.feet < best) best = r.feet;
    }
    return best;
  };

  const myFp = effectiveFootprintOf(c, ch, from);
  const reachable: string[] = [];
  for (const foe of foes) {
    const foeSpan = effectiveSpanOf(foe.ch);
    const foeFp = effectiveFootprintOf(c, foe.ch, foe.cell);
    if (footprintDistanceFeet(myFp.cell, myFp.span, foeFp.cell, foeFp.span, grid) <= meleeReach
      && wallBetweenFootprints(map, myFp.cell, myFp.span, foeFp.cell, foeFp.span) === undefined) continue;
    const safeFeet = minFeetToFoe(safeReached, foe.cell, foeSpan);
    const anyFeet = minFeetToFoe(anyReached, foe.cell, foeSpan);
    if (safeFeet !== undefined) {
      const detouredAroundHazard = anyFeet !== undefined && safeFeet > anyFeet;
      reachable.push(`${foe.ch.name}(${safeFeet}尺${detouredAroundHazard ? '无伤绕开区域可达' : '可达'})`);
    } else if (anyFeet !== undefined) {
      reachable.push(`${foe.ch.name}(${anyFeet}尺需穿行领域)`);
    }
  }

  if (reachable.length > 0) {
    return `本回合剩余移动 ${remFeet}/${totalAvail} 尺，可拆分移动近战触及：${reachable.join('、')}（直接调用 dnd_position action="move" to="目标名"，寻路会自动绕开危险区域；5e 允许在多次攻击或动作前后拆分移动）`;
  }
  if (options.always === true) {
    return `本回合还剩 ${remFeet}/${totalAvail} 尺移动力（当前速度内暂无其他近战可达目标；5e 允许先 dnd_position move 调整站位或改用远程/投掷武器继续剩余攻击）`;
  }
  return undefined;
}

/** 轮到某人时随回合提示给的一句：他在哪、贴着谁、最近的敌人多远，省得模型再算 */
export function turnPositionNote(c: Campaign, name: string, globalEffects?: Record<string, CustomEffectDef>): string {
  const missing = unplaced(c);
  const hint = missing.length > 0 ? `【站位】还没摆位：${missing.join('、')}。先 dnd_position set 再裁定距离。` : '';
  const ch = findCharacter(c, name);
  const cell = ch === undefined ? undefined : cellOf(c, ch);
  if (ch === undefined || cell === undefined) return hint;
  const foes = placedIn(c, cell.room).filter(({ ch: other }) => isHostile(ch, other));
  const adjacent = adjacentFoes(c, ch, cell);
  const map = mapOf(c, cell.room);
  const grid = gridOf(map);
  const area = map === undefined || (cell.z ?? 0) >= 15 ? undefined : areaAt(map, cell);
  const zonesHere = zonesAtFootprint(c, cell.room, cell, effectiveSpanOf(ch));
  const mountedOn = mountOf(c, ch.name);
  const mountTag = mountedOn !== undefined ? `[骑乘:${mountedOn.name}]` : '';
  let where = `【站位】${ch.name}${fmtActorCoord(ch, cell, grid)}${mountTag}${area !== undefined && area.kind !== 'wall' ? `（${areaName(area)}）` : ''}${zonesHere.length > 0 ? `（处于区域：${zonesHere.map((z) => z.name).join('、')}）` : ''}`;
  if (adjacent.length > 0) where += `，贴身：${adjacent.join('、')}`;
  else if (foes.length > 0) {
    const nearest = foes.map((f) => ({ name: f.ch.name, feet: combatDistanceFeet(c, cell, ch, f.cell, f.ch, grid) })).sort((a, b) => a.feet - b.feet)[0]!;
    where += `，最近的敌人 ${nearest.name} ${nearest.feet} 尺`;
  }
  const mountTip = mountedOn !== undefined ? `（骑乘中：移动坐骑 ${mountedOn.name} 将自动携 ${ch.name} 同步移动；下马用 dnd_position action="dismount"）` : '';
  const reachHint = combatReachabilityHint(c, ch, globalEffects);
  const reachSuffix = reachHint !== undefined ? `；${reachHint}` : '';
  // 打到一半才上线这功能的战斗没有开战提示，在回合提示里补要
  const noMap = map === undefined ? '这间还没有场地图：先 dnd_position terrain 照现有站位把墙、门、门外走廊、障碍画上。' : '';
  return `${where}${mountTip}${reachSuffix}。${hint}${noMap}`;
}

/** 玩家看站位时要藏起来的：隐形、躲着的怪。位置正是它们要瞒的东西（被妖火照出形迹的不再藏） */
export function hiddenFromPlayers(ch: Character): boolean {
  return ch.kind === 'monster' && ((isInvisibleState(ch) && !hasCondition(ch, '妖火')) || ch.conditions.some((cond) => cond === '躲藏' || cond === '隐匿'));
}

const defaultVisible = (): boolean => true;

/**
 * 团况和 show 用的全场站位，按房间分行：压缩之后靠这几行恢复现场。
 * visible 给玩家视角用：不列的人也不算进贴身。
 */
export function battleLines(c: Campaign, roomName: (id: string) => string, visible: (ch: Character) => boolean = defaultVisible): string[] {
  const state = c.initiative;
  if (state === undefined) return [];
  const rooms = new Map<string, Array<{ ch: Character; cell: BattleCell }>>();
  for (const entry of c.characters) {
    const cell = cellOf(c, entry);
    if (cell === undefined || isOut(entry) || !visible(entry)) continue;
    if (!rooms.has(cell.room)) rooms.set(cell.room, []);
    rooms.get(cell.room)!.push({ ch: entry, cell });
  }
  const marks = Object.entries(state.marks ?? {});
  for (const [, cell] of marks) if (!rooms.has(cell.room)) rooms.set(cell.room, []);
  for (const z of state.zones ?? []) if (!rooms.has(z.room)) rooms.set(z.room, []);

  const lines: string[] = [];
  const isDmView = visible === defaultVisible;
  for (const [room, members] of rooms) {
    const seen = new Set<string>();
    const pairs: string[] = [];
    for (const { ch, cell } of members) {
      for (const foe of adjacentFoes(c, ch, cell).filter((n) => members.some((m) => m.ch.name === n))) {
        const key = [ch.name, foe].sort().join('|');
        if (!seen.has(key)) {
          seen.add(key);
          pairs.push(`${ch.name}-${foe}`);
        }
      }
    }
    const map = mapOf(c, room);
    const grid = gridOf(map);
    const roomMarks = marks.filter(([, cell]) => cell.room === room).map(([n, cell]) => `${n}(${cell.x},${cell.y})`);
    const gridTag = grid === 'hex' ? '六边形宫格·格=5尺·odd-r' : '格=5尺，x东y南';
    lines.push(`站位｜${roomName(room)}（${gridTag}）：${members.map(({ ch, cell }) => {
      const m = mountOf(c, ch.name);
      return `${ch.name}${fmtActorCoord(ch, cell, grid)}${m !== undefined ? `[骑乘:${m.name}]` : ''}`;
    }).join('、') || '无'}`
      + `${pairs.length > 0 ? `；贴身：${pairs.join('、')}` : ''}`
      + `${roomMarks.length > 0 ? `；标记：${roomMarks.join('、')}` : ''}`);
    if (map !== undefined) lines.push(`　${terrainLine(map, isDmView)}`);
    const roomZones = zonesInRoom(c, room);
    if (roomZones.length > 0) {
      lines.push(`　持续区域：${roomZones.map((z) => isDmView ? formatZoneSummary(z, c) : formatZonePlayerLegend(z)).join('；')}`);
    }
  }
  const missing = unplaced(c).filter((n) => {
    const ch = findCharacter(c, n);
    return ch !== undefined && visible(ch);
  });
  if (missing.length > 0) lines.push(`未摆位：${missing.join('、')}`);
  return lines;
}

/** 一格 3 个字符时最多几列（手机上一行放得下）；更宽的场地改成一格 2 个字符 */
const GRID_MAX = 15;
/** 一格 2 个字符时最多几列；再宽就只截人在的那一块 */
const GRID_WIDE_MAX = 22;
/** 行数不受屏宽限制，但太长要翻屏 */
const GRID_ROWS_MAX = 22;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * 每个人在图上用哪个字符。只用 ASCII：代码块里中文和 emoji 占两格，会把列挤歪。
 * 队友用名字里的拉丁字母（Kriv→K），没有就按顺序给大写字母；怪物用数字（名字末尾有数字就用它），九个以上接小写字母；地标用小写字母。
 */
function gridGlyphs(people: readonly Character[], marks: readonly string[]): Map<string, string> {
  const used = new Set<string>();
  const glyph = new Map<string, string>();
  const take = (g: string, key: string): void => {
    used.add(g);
    glyph.set(key, g);
  };
  const nextLower = (): string => [...LETTERS.toLowerCase()].find((l) => !used.has(l)) ?? '?';
  for (const ch of people.filter((p) => p.kind !== 'monster')) {
    const latin = (/[A-Za-z]/.exec(ch.name)?.[0] ?? '').toUpperCase();
    take(latin !== '' && !used.has(latin) ? latin : [...LETTERS].find((l) => !used.has(l)) ?? '?', ch.name);
  }
  // 怪物名字以数字结尾（矮人丧尸2）就用那个数字，图上的 2 就是丧尸2；撞了再按顺序给
  const monsters = people.filter((p) => p.kind === 'monster');
  for (const ch of monsters) {
    const own = /([1-9])$/.exec(ch.name)?.[1];
    if (own !== undefined && !used.has(own)) take(own, ch.name);
  }
  const nextDigit = (): string | undefined => [...'123456789'].find((d) => !used.has(d));
  for (const ch of monsters) if (!glyph.has(ch.name)) take(nextDigit() ?? nextLower(), ch.name);
  for (const name of marks) take(nextLower(), `mark:${name}`);
  return glyph;
}

/** 地形在图上的字符：都是 ASCII，和人、地标的字母数字不撞 */
const TERRAIN_GLYPH: Record<'wall' | 'door' | 'outside' | 'difficult', string> = { wall: '#', door: '+', outside: ':', difficult: '~' };

/** 一个轴上截哪一段：放得下就全要；放不下就挑框住人最多的那一段，同样多时让人居中 */
function fitAxis(lo: number, hi: number, max: number, people: readonly number[]): [number, number] {
  if (hi - lo + 1 <= max) return [lo, hi];
  const mean = people.length === 0 ? (lo + hi) / 2 : people.reduce((a, b) => a + b, 0) / people.length;
  let best: { s: number; n: number; off: number } | undefined;
  for (let s = lo; s + max - 1 <= hi; s++) {
    const n = people.filter((p) => p >= s && p <= s + max - 1).length;
    const off = Math.abs(s + (max - 1) / 2 - mean);
    if (best === undefined || n > best.n || (n === best.n && off < best.off)) best = { s, n, off };
  }
  return [best!.s, best!.s + max - 1];
}

/**
 * 画哪一块：有场地图就画整张，没有就画人和地标周围一圈；太大时截人在的那一块。
 * 冶炼洞窟的场地 20 格宽，以前超过 15 列就整张不画，/dnd status 退回了坐标列表。
 */
function viewport(map: BattleMap | undefined, items: readonly Cell[], people: readonly Cell[]): { x0: number; y0: number; x1: number; y1: number } {
  const xs = items.map((i) => i.x);
  const ys = items.map((i) => i.y);
  const lo = map === undefined
    ? { x0: Math.max(0, Math.min(...xs) - 1), y0: Math.max(0, Math.min(...ys) - 1), x1: Math.max(...xs) + 1, y1: Math.max(...ys) + 1 }
    : { x0: 0, y0: 0, x1: map.width - 1, y1: map.height - 1 };
  const [x0, x1] = fitAxis(lo.x0, lo.x1, GRID_WIDE_MAX, people.map((p) => p.x));
  const [y0, y1] = fitAxis(lo.y0, lo.y1, GRID_ROWS_MAX, people.map((p) => p.y));
  return { x0, y0, x1, y1 };
}

/** 列号表头：一格 3 字符时直接写数字；一格 2 字符时两位数挤不下，拆成十位一行、个位一行 */
function headerLines(cols: readonly number[], width: number): string[] {
  if (width === 3) return [`   ${cols.map((x) => String(x).padStart(3)).join('')}`];
  const units = `   ${cols.map((x) => String(x % 10).padStart(2)).join('')}`;
  if (cols.every((x) => x < 10)) return [units];
  return [`   ${cols.map((x) => (x >= 10 ? String(Math.floor(x / 10) % 10) : ' ').padStart(2)).join('')}`, units];
}

/** DM 用 mark 又标了一遍场地图上已有的东西（熔炉、门）：画地形就够了，不再叠一个字母 */
function duplicatesTerrain(map: BattleMap | undefined, name: string, at: Cell): boolean {
  const area = map === undefined ? undefined : areaAt(map, at);
  if (area === undefined) return false;
  const n = areaName(area);
  return n.includes(name) || name.includes(n);
}

/**
 * 战场示意图：每个房间一张字符网格（要放进 markdown 代码块才等宽），下面是图例。
 * 有场地图就把墙（#）、门（+）、门外（:）、难行地形（~）和障碍物（小写字母）一起画上；
 * 15 列以内一格 3 个字符，再宽一格 2 个字符，超过 22 列只截人在的那一块并列出图外的人。
 * 没人摆位时返回 undefined，调用方退回 battleLines。visible 给玩家视角用：藏起来的怪不画。
 */
export function battleGridLines(c: Campaign, roomName: (id: string) => string, visible: (ch: Character) => boolean = () => true): string[] | undefined {
  const state = c.initiative;
  if (state === undefined) return undefined;
  const placed = c.characters.flatMap((ch) => {
    const cell = cellOf(c, ch);
    return cell !== undefined && !isOut(ch) && visible(ch) ? [{ ch, cell }] : [];
  });
  if (placed.length === 0) return undefined;
  const marks = Object.entries(state.marks ?? {}).filter(([name, m]) => !duplicatesTerrain(mapOf(c, m.room), name, m));
  const rooms = [...new Set([...placed.map((p) => p.cell.room), ...marks.map(([, m]) => m.room)])];
  // 障碍物和地标共用小写字母；同名的只给一个字母
  const objects = [...new Set(rooms.flatMap((room) => mapOf(c, room)?.areas.filter((a) => a.kind === 'object').map(areaName) ?? []))];
  const glyph = gridGlyphs(placed.map((p) => p.ch), [...marks.map(([name]) => name), ...objects.filter((o) => !marks.some(([n]) => n === o))]);

  const out: string[] = [];
  const stacked: string[] = [];
  const offView: string[] = [];
  const shownGlyphs = new Set<string>();
  const terrainNames = new Map<string, Set<string>>();
  let hasHexRoom = false;
  for (const room of rooms) {
    const map = mapOf(c, room);
    const grid = gridOf(map);
    if (grid === 'hex') hasHexRoom = true;
    const people = placed.filter((p) => p.cell.room === room);
    const items = [
      ...people.flatMap((p) => footprintCells(p.cell, effectiveSpanOf(p.ch), grid).map((fc) => ({ g: glyph.get(p.ch.name)!, key: p.ch.name, name: p.ch.name, x: fc.x, y: fc.y }))),
      ...marks.filter(([, m]) => m.room === room).map(([name, m]) => ({ g: glyph.get(`mark:${name}`)!, key: `mark:${name}`, name, x: m.x, y: m.y })),
    ];
    if (items.length === 0) continue;
    const peopleCells = people.flatMap((p) => footprintCells(p.cell, effectiveSpanOf(p.ch), grid));
    const view = viewport(map, items, peopleCells);
    const inView = (i: Cell): boolean => i.x >= view.x0 && i.x <= view.x1 && i.y >= view.y0 && i.y <= view.y1;
    const offSeen = new Set<string>();
    for (const i of items) {
      if (!inView(i) && !offSeen.has(i.key)) {
        offSeen.add(i.key);
        const owner = people.find((p) => p.ch.name === i.name);
        offView.push(owner !== undefined ? `${i.name}${fmtActorCoord(owner.ch, owner.cell, grid)}` : `${i.name}(${i.x},${i.y})`);
      }
    }
    const at = new Map<string, typeof items>();
    for (const i of items.filter(inView)) at.set(`${i.x},${i.y}`, [...(at.get(`${i.x},${i.y}`) ?? []), i]);
    const ground = (x: number, y: number): string => {
      const zHere = zonesAtCell(c, room, { x, y, z: 0 });
      if (map === undefined) {
        if (zHere.length > 0) {
          if (!terrainNames.has('*')) terrainNames.set('*', new Set());
          for (const z of zHere) terrainNames.get('*')!.add(z.name);
          return '*';
        }
        return '.';
      }
      const area = areaAt(map, { x, y });
      if (area === undefined) {
        if (zHere.length > 0) {
          if (!terrainNames.has('*')) terrainNames.set('*', new Set());
          for (const z of zHere) terrainNames.get('*')!.add(z.name);
          return '*';
        }
        return '.';
      }
      if (area.kind === 'object') {
        const g = glyph.get(`mark:${areaName(area)}`) ?? '?';
        shownGlyphs.add(`mark:${areaName(area)}`);
        return g;
      }
      if (area.kind !== 'wall' && zHere.length > 0) {
        if (!terrainNames.has('*')) terrainNames.set('*', new Set());
        for (const z of zHere) terrainNames.get('*')!.add(z.name);
        return '*';
      }
      const g = TERRAIN_GLYPH[area.kind];
      if (!terrainNames.has(g)) terrainNames.set(g, new Set());
      terrainNames.get(g)!.add(areaName(area));
      return g;
    };
    // 坐标照实标：玩家说「走到 (4,2)」和 DM 工具里的是同一套；六边形模式奇数行缩进半格以呈现错行
    const cols = Array.from({ length: view.x1 - view.x0 + 1 }, (_, k) => view.x0 + k);
    const width = cols.length <= GRID_MAX ? 3 : 2;
    const oddIndent = grid === 'hex' ? ' '.repeat(Math.max(1, Math.floor(width / 2))) : '';
    if (rooms.length > 1) out.push(`${roomName(room)}：`);
    out.push('```', ...headerLines(cols, width));
    for (let y = view.y0; y <= view.y1; y++) {
      const shift = (y & 1) === 1 ? oddIndent : '';
      out.push(`${String(y).padStart(3)}${shift}${cols.map((x) => {
        const here = at.get(`${x},${y}`);
        if (here !== undefined) for (const i of here) shownGlyphs.add(i.key);
        return (here === undefined ? ground(x, y) : here.length > 1 ? '@' : here[0]!.g).padStart(width);
      }).join('')}`);
    }
    out.push('```');
    for (const here of at.values()) if (here.length > 1) stacked.push(`@=${here.map((i) => i.name).join('+')}`);
  }
  const altByKey = new Map(placed.filter((p) => (p.cell.z ?? 0) > 0).map((p) => [p.ch.name, p.cell.z!]));
  const sizeByKey = new Map(
    placed
      .filter((p) => effectiveSpanOf(p.ch) > 1)
      .map((p) => [p.ch.name, sizeLabel(effectiveSizeOf(p.ch), effectiveSpanOf(p.ch), gridOfRoom(c, p.cell.room))]),
  );
  const mountByKey = new Map(
    placed
      .map((p) => [p.ch.name, mountOf(c, p.ch.name)?.name] as const)
      .filter((pair): pair is readonly [string, string] => pair[1] !== undefined),
  );
  const legend = [...glyph]
    .filter(([key]) => shownGlyphs.has(key))
    .map(([key, g]) => {
      const label = key.replace(/^mark:/, '');
      const z = altByKey.get(key);
      const sz = sizeByKey.get(key);
      const m = mountByKey.get(key);
      return `${g}=${label}${sz !== undefined ? `[${sz}]` : ''}${m !== undefined ? `[骑:${m}]` : ''}${z !== undefined ? `(↑${z}尺)` : ''}`;
    });
  const terrain = [...terrainNames].map(([g, names]) => `${g}=${[...names].join('/')}`);
  out.push([...legend, ...stacked].join('　'));
  if (terrain.length > 0) out.push(terrain.join('　'));
  const activeZones = rooms.flatMap((room) => zonesInRoom(c, room));
  if (activeZones.length > 0) out.push(`🌀 区域：${activeZones.map(formatZonePlayerLegend).join('；')}`);
  if (offView.length > 0) out.push(`图外：${offView.join('、')}`);
  out.push(hasHexRoom
    ? '六边形宫格（Pointy-top odd-r，奇数行向右错半格），每格 5 尺、6 向等距'
    : '每格 5 尺，x 向东（右）、y 向南（下）');
  const missing = unplaced(c).filter((n) => {
    const ch = findCharacter(c, n);
    return ch !== undefined && visible(ch);
  });
  if (missing.length > 0) out.push(`未摆位：${missing.join('、')}`);
  return out;
}

/** show from=某人：他到房间里其他人的距离 */
export function distancesFrom(c: Campaign, name: string, visible: (ch: Character) => boolean = () => true): string {
  const ch = requireCharacter(c, name);
  const cell = cellOf(c, ch);
  if (cell === undefined) throw new Error(`${ch.name} 还没摆位，先 dnd_position set`);
  const grid = gridOfRoom(c, cell.room);
  const myFp = effectiveFootprintOf(c, ch, cell);
  const others = placedIn(c, cell.room)
    .filter(({ ch: other }) => other.name !== ch.name && visible(other))
    .map(({ ch: other, cell: at }) => ({ name: other.name, feet: combatDistanceFeet(c, cell, ch, at, other, grid), foe: isHostile(ch, other) }))
    .sort((a, b) => a.feet - b.feet);
  const marks = Object.entries(c.initiative?.marks ?? {})
    .filter(([, at]) => at.room === cell.room)
    .map(([n, at]) => `${n} ${footprintDistanceFeet(myFp.cell, myFp.span, at, 1, grid)} 尺`);
  const who = others.map((o) => `${o.foe ? '敌 ' : ''}${o.name} ${o.feet} 尺`).join('、') || '房间里没有别人';
  return `${ch.name}${fmtActorCoord(ch, cell, grid)} 到：${who}${marks.length > 0 ? `；标记：${marks.join('、')}` : ''}`;
}

export type AreaShape = 'sphere' | 'cube' | 'line';

export interface AreaRequest {
  shape: AreaShape;
  /** 球的半径、立方的边长、线的长度，尺 */
  size: number;
  /** 球心 / 立方西北角 / 线的终点方向：格子坐标 */
  x?: number;
  y?: number;
  /** 代替 x/y：以这个人或地标所在格为球心（或线的方向） */
  at?: string;
  /** 施法者：分敌我用；line 从他身边起算 */
  caster?: string;
}

/**
 * 范围法术会罩到谁。11-08 的火球是 DM 凭眼睛摆的，说「三只都能罩住，队友一个都进不去」，
 * 可两只蜘蛛各贴着一个队友，按格子不连队友根本圈不住。
 * 距离和工具别处一样按格算（方格斜向 5 尺，六边形 6 向等距 5 尺）；球心落在格子上。锥形各家画法不一，不在这里算。
 */
export function areaReport(c: Campaign, req: AreaRequest): string {
  if (!Number.isInteger(req.size) || req.size < 5 || req.size % 5 !== 0) throw new Error('size 要是 5 的倍数（尺）');
  const caster = req.caster === undefined ? undefined : requireCharacter(c, req.caster);
  const casterCell = caster === undefined ? undefined : cellOf(c, caster);
  let point: BattleCell | undefined;
  if (req.at !== undefined) {
    const who = findCharacter(c, req.at);
    const rawPoint = who !== undefined ? cellOf(c, who) : c.initiative?.marks?.[req.at];
    if (rawPoint === undefined) throw new Error(`${req.at} 没摆位，也不是标记；给 x/y`);
    const targetGrid = gridOfRoom(c, rawPoint.room);
    if (who !== undefined && effectiveSpanOf(who) > 1 && targetGrid === 'square') {
      const half = Math.floor(effectiveSpanOf(who) / 2);
      point = { ...rawPoint, x: rawPoint.x + half, y: rawPoint.y + half };
    } else {
      point = rawPoint;
    }
  } else if (req.x !== undefined && req.y !== undefined) {
    const room = casterCell?.room ?? fightRoomOf(c);
    point = { x: requireCoord(req.x, 'x'), y: requireCoord(req.y, 'y'), room };
  } else {
    throw new Error('要给 at（人或标记），或者 x/y');
  }
  const grid = gridOfRoom(c, point.room);
  const casterSpan = caster === undefined ? 1 : effectiveSpanOf(caster);
  const cells = req.shape === 'sphere'
    ? (at: Cell): boolean => distanceFeet(at, point, grid) <= req.size
    : req.shape === 'cube'
      ? (at: Cell): boolean => at.x >= point.x && at.y >= point.y && at.x < point.x + req.size / 5 && at.y < point.y + req.size / 5
      : lineCells(casterCell, point, req.size, casterSpan, grid);
  // 球与立方也可能罩住施法者；线的起点由 lineCells 自身排除，不能统一豁免施法者；大体型生物及骑手共享占格任一格落入即算覆盖（去重只计一次）。
  const inside = placedIn(c, point.room).filter(({ ch, cell }) => {
    const fp = effectiveFootprintOf(c, ch, cell);
    return footprintCells(fp.cell, fp.span, grid).some(cells);
  });
  const marks = Object.entries(c.initiative?.marks ?? {}).filter(([, at]) => at.room === point.room && cells(at)).map(([n]) => n);
  const side = (ch: Character): boolean => (caster !== undefined ? isHostile(caster, ch) : ch.kind === 'monster');
  const foes = inside.filter(({ ch }) => side(ch)).map(({ ch }) => ch.name);
  const friends = inside.filter(({ ch }) => !side(ch)).map(({ ch }) => ch.name);
  const shapeName = { sphere: `半径 ${req.size} 尺的球`, cube: `边长 ${req.size} 尺的立方`, line: `${req.size} 尺长、5 尺宽的线` }[req.shape];
  const where = req.shape === 'line' ? `从 ${caster?.name ?? '?'} 朝 (${point.x},${point.y})` : req.shape === 'cube' ? `西北角 (${point.x},${point.y})` : `中心 (${point.x},${point.y})`;
  const lines = [`${shapeName}，${where}：`, `- ${caster !== undefined ? '敌方' : '怪物'}：${foes.join('、') || '无'}`, `- ${caster !== undefined ? '己方' : '队伍/NPC'}：${friends.join('、') || '无'}`];
  if (marks.length > 0) lines.push(`- 标记：${marks.join('、')}`);
  if (friends.length > 0) lines.push('【DM】己方也在范围里：换个落点再试，或照实告诉玩家会波及谁，别说「队友一个都进不去」。');
  return lines.join('\n');
}

function fightRoomOf(c: Campaign): string {
  const current = c.initiative?.order[c.initiative.turn]?.name;
  const ch = current === undefined ? undefined : findCharacter(c, current);
  return (ch === undefined ? undefined : roomOf(c, ch)) ?? c.currentRoom;
}

/** 线：从施法者所在格（多格生物取中心格并排除自身全部占格）朝目标点走直线，走满长度为止 */
function lineCells(
  from: BattleCell | undefined,
  toward: BattleCell,
  feet: number,
  casterSpan = 1,
  grid: GridKind = 'square',
): (at: Cell) => boolean {
  if (from === undefined) throw new Error('line 要给 caster，而且他要已经摆位');
  const own = new Set(footprintCells(from, casterSpan, grid).map((c) => `${c.x},${c.y}`));
  if (grid === 'hex') {
    if (from.x === toward.x && from.y === toward.y) throw new Error('线的方向点不能是施法者自己那格');
    const ray = hexRayCells(from, toward, feet / 5, own);
    const hit = new Set(ray.map((p) => `${p.x},${p.y}`));
    return (at) => hit.has(`${at.x},${at.y}`);
  }
  const half = casterSpan > 1 ? Math.floor(casterSpan / 2) : 0;
  const originX = from.x + half;
  const originY = from.y + half;
  const dx = toward.x - originX;
  const dy = toward.y - originY;
  const steps = Math.max(Math.abs(dx), Math.abs(dy));
  if (steps === 0) throw new Error('线的方向点不能是施法者自己那格');
  const hit = new Set<string>();
  for (let i = 1; i <= feet / 5 + half; i++) {
    const k = `${Math.round(originX + (dx * i) / steps)},${Math.round(originY + (dy * i) / steps)}`;
    if (own.has(k)) continue;
    hit.add(k);
    if (hit.size >= feet / 5) break;
  }
  return (at) => hit.has(`${at.x},${at.y}`);
}

/**
 * 攻击时对照站位：报距离，距离不合理就提醒。不拦，因为怪物和法术攻击工具分不清近战远程；
 * 判错了 dnd_undo 能退回去。借机本来就发生在对方走之前，reaction 不查够不够得着。
 */
export function attackRangeNote(
  c: Campaign,
  attacker: Character,
  target: Character,
  options: { weapon?: Weapon; reaction?: boolean; advantage?: string },
): string | undefined {
  const from = cellOf(c, attacker);
  const to = cellOf(c, target);
  if (from === undefined || to === undefined || from.room !== to.room) return undefined;
  const grid = gridOfRoom(c, from.room);
  const aFp = effectiveFootprintOf(c, attacker, from);
  const tFp = effectiveFootprintOf(c, target, to);
  const feet = footprintDistanceFeet(aFp.cell, aFp.span, tFp.cell, tFp.span, grid);
  const parts = [`距离 ${feet} 尺`];
  // 只看直线上有没有墙和障碍：挡住了多半够不着、也看不见；门洞、柱子边上的掩护仍由 DM 判
  const wall = wallBetweenFootprints(mapOf(c, from.room), aFp.cell, aFp.span, tFp.cell, tFp.span);
  // object 是挡路的东西（裂谷、桌子、熔炉、石柱），不一定挡视线：18 号的裂谷让隔坑射箭报了三次「看不见」
  if (wall?.kind === 'wall') parts.push(`中间隔着${areaName(wall)}，多半打不到也看不见；判错了 dnd_undo`);
  else if (wall !== undefined) parts.push(`中间有${areaName(wall)}：坑和矮家具不挡视线，高的柱子、熔炉可能给掩护，你判`);
  const reach = options.weapon === undefined ? undefined : weaponReach(options.weapon);
  if (options.weapon === undefined) {
    const innateReach = attacker.reach ?? MELEE_REACH_FEET;
    if (feet > innateReach && options.reaction !== true) parts.push(`如果是近战就够不到（触及 ${innateReach} 尺）：应先 dnd_position move，判错了 dnd_undo`);
  } else if (reach !== undefined) {
    if (feet > reach && options.reaction !== true) parts.push(`${options.weapon.name} 够不到（触及 ${reach} 尺）：应先 dnd_position move，判错了 dnd_undo`);
  } else if (isRangedWeapon(options.weapon) && options.advantage !== 'disadvantage') {
    const adjacent = adjacentFoes(c, attacker, from).filter((n) => {
      const foe = findCharacter(c, n);
      return foe !== undefined && canReact(foe);
    });
    if (adjacent.length > 0) parts.push(`${adjacent.join('、')} 贴着射手，这一箭该劣势；判错了 dnd_undo 重掷`);
  }
  return `【站位】${parts.join('；')}`;
}
