/** 站位与占格查询。战场布阵和回合内寻路共用同一套坐标、骑乘和贴身规则。 */
import type { BattleCell, Campaign, Character, Weapon } from './campaign.ts';
import { findCharacter, isOut, isRangedWeapon, cellOf } from './combat-state.ts';
import { type BattleMap, type Cell, type TerrainArea, areaAt, areaCells, areaName, blocksMove, cellKey, findArea } from './terrain.ts';
import { type GridKind, cellDistanceFeet, gridOf } from './grid.ts';
import {
  effectiveSizeOf, effectiveSpanOf, footprintCells, footprintDistanceFeet, footprintsOverlap3D,
  formatFootprintCoord,
} from './size.ts';

export const CELL_FEET = 5;
export const DEFAULT_SPEED = 30;
export const MELEE_REACH_FEET = 5;
export const MAX_COORD = 99;
const MAX_ALTITUDE_FEET = 300;

export { cellDistanceFeet as distanceFeet };

export function gridOfRoom(c: Campaign, room: string): GridKind {
  return gridOf(mapOf(c, room));
}

export function fmtCoord(cell: { x: number; y: number; z?: number }): string {
  return (cell.z ?? 0) > 0 ? `(${cell.x},${cell.y},↑${cell.z}尺)` : `(${cell.x},${cell.y})`;
}

export function fmtActorCoord(ch: Character, cell: { x: number; y: number; z?: number }, grid: GridKind = 'square'): string {
  return formatFootprintCoord(cell, effectiveSpanOf(ch), effectiveSizeOf(ch), grid);
}

export function isHostile(a: Character, b: Character): boolean {
  return (a.kind === 'monster') !== (b.kind === 'monster');
}

/** 这个房间里已摆位、还活着的人 */
export function placedIn(c: Campaign, room: string): Array<{ ch: Character; cell: BattleCell }> {
  return c.characters.flatMap((ch) => {
    const cell = cellOf(c, ch);
    return cell !== undefined && cell.room === room && !isOut(ch) ? [{ ch, cell }] : [];
  });
}

/** 返回某骑手当前同房存活且已摆位的坐骑（不存在或不同房返回 undefined） */
export function mountOf(c: Campaign, riderName: string): Character | undefined {
  const mountName = c.initiative?.mounts?.[riderName];
  if (mountName === undefined) return undefined;
  const rider = findCharacter(c, riderName);
  const mount = findCharacter(c, mountName);
  if (rider === undefined || mount === undefined || isOut(rider) || isOut(mount) || rider.hp <= 0 || mount.hp <= 0) return undefined;
  const rCell = cellOf(c, rider);
  const mCell = cellOf(c, mount);
  if (rCell === undefined || mCell === undefined || rCell.room !== mCell.room) return undefined;
  return mount;
}

/** 返回骑在某坐骑背上的全部同房存活骑手 */
export function ridersOf(c: Campaign, mountName: string): Character[] {
  const mounts = c.initiative?.mounts;
  if (mounts === undefined) return [];
  const mount = findCharacter(c, mountName);
  if (mount === undefined || isOut(mount) || mount.hp <= 0) return [];
  const mCell = cellOf(c, mount);
  if (mCell === undefined) return [];
  const out: Character[] = [];
  for (const [riderName, targetMount] of Object.entries(mounts)) {
    if (targetMount !== mount.name) continue;
    const rider = findCharacter(c, riderName);
    if (rider === undefined || isOut(rider) || rider.hp <= 0) continue;
    const rCell = cellOf(c, rider);
    if (rCell !== undefined && rCell.room === mCell.room) out.push(rider);
  }
  return out;
}

/** 两个生物是否因骑乘关系允许合法重叠占格（骑手与坐骑，或共乘同一坐骑的两名骑手） */
export function isMountedRelated(c: Campaign, nameA: string, nameB: string): boolean {
  const mounts = c.initiative?.mounts;
  if (mounts === undefined || nameA === nameB) return false;
  const ma = mounts[nameA];
  const mb = mounts[nameB];
  return ma === nameB || mb === nameA || (ma !== undefined && ma === mb);
}

/** 生物用于测距/贴身/AoE 判定的有效占地（骑乘大型及以上坐骑时共享坐骑占地空间，符合 5e 骑乘规则） */
export function effectiveFootprintOf(c: Campaign, ch: Character, cell: BattleCell): { cell: BattleCell; span: number } {
  const ownSpan = effectiveSpanOf(ch);
  const mount = mountOf(c, ch.name);
  if (mount === undefined) return { cell, span: ownSpan };
  const mountCell = cellOf(c, mount);
  if (mountCell === undefined || mountCell.room !== cell.room) return { cell, span: ownSpan };
  const mountSpan = effectiveSpanOf(mount);
  return mountSpan >= ownSpan ? { cell: mountCell, span: mountSpan } : { cell, span: ownSpan };
}

export function combatDistanceFeet(
  c: Campaign,
  aCell: BattleCell,
  aCh: Character,
  bCell: BattleCell,
  bCh: Character,
  grid: GridKind,
): number {
  const a = effectiveFootprintOf(c, aCh, aCell);
  const b = effectiveFootprintOf(c, bCh, bCell);
  return footprintDistanceFeet(a.cell, a.span, b.cell, b.span, grid);
}

export function occupiedHint(ch: Character, occupied: Character): string {
  if (isHostile(ch, occupied)) return '';
  return `（若要骑乘请用 dnd_position action="mount" name="${ch.name}" mount="${occupied.name}"，无需抬高 z；若要与队友换位请用 swap="${occupied.name}"）`;
}

export function syncMountedRiders(
  c: Campaign,
  mount: Character,
  fromMountCell: BattleCell,
  toMountCell: BattleCell,
  grid: GridKind,
  exclude?: ReadonlySet<string>,
): Array<{ name: string; to: BattleCell }> {
  const state = c.initiative;
  if (state?.positions === undefined) return [];
  const mountSpan = effectiveSpanOf(mount);
  const mountCells = footprintCells(toMountCell, mountSpan, grid);
  const mountCellSet = new Set(mountCells.map(cellKey));
  const moved: Array<{ name: string; to: BattleCell }> = [];
  for (const rider of ridersOf(c, mount.name)) {
    if (exclude?.has(rider.name)) continue;
    const oldCell = state.positions[rider.name];
    const riderSpan = effectiveSpanOf(rider);
    const dx = oldCell !== undefined ? oldCell.x - fromMountCell.x : 0;
    const dy = oldCell !== undefined ? oldCell.y - fromMountCell.y : 0;
    const cand = { x: toMountCell.x + dx, y: toMountCell.y + dy };
    const candFits = cand.x >= 0 && cand.y >= 0 && cand.x <= MAX_COORD && cand.y <= MAX_COORD
      && footprintCells(cand, riderSpan, grid).every((fc) => mountCellSet.has(cellKey(fc)));
    const nextPos: BattleCell = {
      x: candFits ? cand.x : toMountCell.x,
      y: candFits ? cand.y : toMountCell.y,
      ...(toMountCell.z !== undefined && toMountCell.z > 0 ? { z: toMountCell.z } : {}),
      room: toMountCell.room,
    };
    state.positions[rider.name] = nextPos;
    moved.push({ name: rider.name, to: nextPos });
  }
  return moved;
}

export function occupant(c: Campaign, room: string, at: { x: number; y: number; z?: number }, except: string, span = 1): Character | undefined {
  const grid = gridOfRoom(c, room);
  return placedIn(c, room).find(
    ({ ch, cell }) => ch.name !== except && !isMountedRelated(c, except, ch.name) && footprintsOverlap3D(at, span, cell, effectiveSpanOf(ch), grid),
  )?.ch;
}

export function requireCoord(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_COORD) {
    throw new Error(`${label} 要是 0-${MAX_COORD} 的整数格子（一格 5 尺），收到 ${String(value)}`);
  }
  return value;
}

export function requireAltitude(value: unknown, label: string, ceiling?: number): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_ALTITUDE_FEET || value % CELL_FEET !== 0) {
    throw new Error(`${label} 要是 0-${MAX_ALTITUDE_FEET} 且为 5 的整数倍（离地尺数，如 0 / 15 / 30），收到 ${String(value)}`);
  }
  if (ceiling !== undefined && value > ceiling) {
    throw new Error(`房间层高上限为 ${ceiling} 尺，不能升空到 ${value} 尺`);
  }
  return value;
}

/** 这个房间的战斗场地图（没画过就是 undefined：空地，不限边界） */
export function mapOf(c: Campaign, room: string): BattleMap | undefined {
  return c.battlemaps?.[room];
}

/** 只升级同一裁剪投影的模组缓存。保留 DM 手绘图、层高和叠加物；不反复补回已移除的物件。 */
export function ensureBattleMap(c: Campaign, room: string, authored?: BattleMap): BattleMap | undefined {
  const cached = mapOf(c, room);
  if (!authored || cached?.handDrawn) return cached;
  const art = authored.art, prev = cached?.art;
  if (art && prev && (prev.image !== art.image || prev.left !== art.left || prev.top !== art.top || prev.cell !== art.cell)) {
    const prior = art.previous;
    if (!prior || prev.image !== art.image || prev.left !== prior[0] || prev.top !== prior[1] || prev.cell !== prior[2]) return cached;
    // 旧表多切了一倍或尺寸已变，不能把旧坐标平移到另一格上。保留原图，要求 DM 复核/清除。
    if (cached.width !== authored.width || cached.height !== authored.height || Math.abs(prev.cell / art.cell - 1) > 0.02) {
      cached.review = 'draft';
      return cached;
    }
    // 行列同构的标定纠偏；保留原来的严格标记，让下方仍能判断是否要补门和障碍。
    Object.assign(prev, { left: art.left, top: art.top, cell: art.cell });
  }
  // 明确标记的粗稿在验收后直接换用正式版本；旧严格图（无 review 字段）则保留机关、地形和层高。
  if (!cached || (cached.review === 'draft' && authored.review === 'verified')) {
    const copy = structuredClone(authored);
    (c.battlemaps ??= {})[room] = copy;
    return copy;
  }
  if (!art || !prev || cached.grid === 'hex') return cached;

  // 同源同原点的粗稿即使后来裁掉了边缘行也不能自动布阵；尺寸一致才能安全套用新遮罩。
  const sameSize = cached.width === authored.width && cached.height === authored.height;
  const calibrate = sameSize && art.strictShade && !prev.strictShade;
  if (calibrate) cached.art = structuredClone(art);
  if (authored.review === 'draft') {
    cached.review = 'draft';
    if (!calibrate) return cached;
  }
  const verify = sameSize && authored.review === 'verified' && cached.review !== 'verified';
  if (!calibrate && !verify) return cached;
  if (verify) cached.review = 'verified';
  // 旧严格遮罩已经结算过机关，首次验收只补地表，不恢复被移除的障碍。
  // 旧图的室内地形优先，已标明同一出口的门不重复添加。
  const overlaps = (a: TerrainArea, b: TerrainArea): boolean =>
    a.x < b.x + (b.w ?? 1) && b.x < a.x + (a.w ?? 1) && a.y < b.y + (b.h ?? 1) && b.y < a.y + (a.h ?? 1);
  const missing = authored.areas.filter(a => (calibrate || a.surface !== undefined) && !cached.areas.some(old => old.kind === a.kind
    && old.surface === a.surface
    && ((a.to !== undefined && old.to === a.to) || (old.x === a.x && old.y === a.y))
    && areaCells(cached, old).length > 0));
  const prepend: TerrainArea[] = [];
  for (const a of structuredClone(missing)) {
    if (a.surface !== undefined) {
      const exact = cached.areas.findIndex(old => old.kind === 'difficult' && old.surface === undefined
        && old.x === a.x && old.y === a.y && (old.w ?? 1) === (a.w ?? 1) && (old.h ?? 1) === (a.h ?? 1));
      if (exact >= 0) {
        cached.areas[exact] = a;
        continue;
      }
      let cover = -1;
      for (let i = cached.areas.length - 1; i >= 0; i--) {
        const old = cached.areas[i]!;
        if (old.kind === 'difficult' && old.surface === undefined && overlaps(old, a)) { cover = i; break; }
      }
      if (cover >= 0) { cached.areas.splice(cover + 1, 0, a); continue; }
    }
    prepend.push(a);
  }
  if (prepend.length > 0) cached.areas.unshift(...prepend);
  return cached;
}

/** 一个地点名对应的格子：同房间的人 → 地标 → 地形区域 */
export function spotCells(c: Campaign, room: string, query: string): { cells: Cell[]; blocking: boolean; label: string; who?: Character } | undefined {
  const ch = findCharacter(c, query);
  if (ch !== undefined) {
    const cell = cellOf(c, ch);
    if (cell !== undefined && cell.room === room) return { cells: footprintCells(cell, effectiveSpanOf(ch), gridOfRoom(c, room)), blocking: true, label: ch.name, who: ch };
  }
  const mark = Object.entries(c.initiative?.marks ?? {}).find(([n, m]) => m.room === room && (n === query || n.includes(query)));
  if (mark !== undefined) return { cells: [mark[1]], blocking: false, label: mark[0] };
  const map = mapOf(c, room);
  const area = map === undefined ? undefined : findArea(map, query);
  if (map !== undefined && area !== undefined) {
    return { cells: areaCells(map, area), blocking: area.kind === 'wall' || area.kind === 'object', label: areaName(area) };
  }
  return undefined;
}

export function unknownSpot(c: Campaign, room: string, query: string): Error {
  const map = mapOf(c, room);
  const names = [
    ...placedIn(c, room).map(({ ch }) => ch.name),
    ...Object.entries(c.initiative?.marks ?? {}).filter(([, m]) => m.room === room).map(([n]) => n),
    ...(map?.areas.filter((a) => a.kind !== 'wall').map(areaName) ?? []),
  ];
  return new Error(`这个房间里找不到「${query}」。能用的：${[...new Set(names)].join('、') || '（还没有人摆位、也没有场地图）'}`);
}

export function terrainHere(map: BattleMap, at: Cell): string {
  const area = areaAt(map, at);
  return area === undefined ? (blocksMove(map, at) ? '场地外' : '空地') : areaName(area);
}

/** 敌对且贴身的人（按占地边缘距离 ≤ 5 尺判定；骑乘大型及以上坐骑时共享坐骑占地空间） */
export function adjacentFoes(c: Campaign, ch: Character, cell: BattleCell): string[] {
  const grid = gridOfRoom(c, cell.room);
  return placedIn(c, cell.room)
    .filter(({ ch: other, cell: at }) => other.name !== ch.name && isHostile(ch, other) && combatDistanceFeet(c, cell, ch, at, other, grid) <= MELEE_REACH_FEET)
    .map(({ ch: other }) => other.name);
}

/** 近战触及：支持备注里写明具体尺数（如「触及 15 尺」「reach 15」），写「触及/reach」默认 10 尺，其余 5 尺 */
export function weaponReach(weapon: Weapon, melee = false): number | undefined {
  if (isRangedWeapon(weapon) || (!melee && /投掷|thrown/i.test(weapon.notes ?? ''))) return undefined;
  const text = weapon.notes ?? '';
  const explicit = /(?:触及|reach)\s*(\d+)\s*(?:尺|ft\.?)?/i.exec(text);
  if (explicit !== null) {
    const feet = Number(explicit[1]);
    if (Number.isInteger(feet) && feet >= MELEE_REACH_FEET) return feet;
  }
  return /触及|reach/i.test(text) ? 10 : MELEE_REACH_FEET;
}

/** 生物可用的全部近战触及挡位（武器触及 + 角色卡默认 reach，兜底 5 尺） */
export function characterReaches(ch: Character): number[] {
  const reaches = (ch.weapons ?? [])
    .map((w) => weaponReach(w, true))
    .filter((r): r is number => r !== undefined);
  if (ch.reach !== undefined && ch.reach >= MELEE_REACH_FEET) reaches.push(ch.reach);
  return reaches.length === 0 ? [MELEE_REACH_FEET] : [...new Set(reaches)].sort((a, b) => a - b);
}

export function fitsGrid(at: Cell, span: number, grid: GridKind): boolean {
  if (grid === 'hex') {
    return footprintCells(at, span, grid).every(({ x, y }) => x >= 0 && y >= 0 && x <= MAX_COORD && y <= MAX_COORD);
  }
  return at.x >= 0 && at.y >= 0 && at.x + span - 1 <= MAX_COORD && at.y + span - 1 <= MAX_COORD;
}
