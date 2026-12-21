/**
 * 战斗场地图：一个房间在 5 尺网格上的墙、门、障碍、难行地形。
 *
 * 模组里的房间只有大地图上的一个框，开战时模型只能在空地上摆人：门是半路补的、「退到门外」
 * 在格子上表示不了、墙不存在所以卡门口这类战术没法判。场地图按房间存在战役档里，
 * 打完仗也留着，再进这间沿用同一张。模组可以在房间上预写 battlemap，没有就由 DM 开战时画。
 *
 * 门外的走廊也画在同一张图上（kind=outside）：站在那里的人还算这个房间，距离和借机照常算。
 * 这里只管几何，不认识角色；谁挡路由调用方传 blocked。
 */
import {
  type GridKind,
  gridOf,
  hexDistanceCells,
  hexLineCells,
  hexNeighbors,
  hexRing,
  parseGridKind,
} from './grid.ts';
import { footprintCells } from './size.ts';

export type TerrainKind = 'wall' | 'object' | 'difficult' | 'door' | 'outside';
export const TERRAIN_KINDS: readonly TerrainKind[] = ['wall', 'object', 'difficult', 'door', 'outside'];
const SURFACE_NAMES = { shallow: '浅水', deep: '深水', pit: '坑洞', lava: '熔岩', slime: '灰黏液' };
export type TerrainSurface = keyof typeof SURFACE_NAMES;
export const TERRAIN_SURFACES = Object.keys(SURFACE_NAMES) as TerrainSurface[];

export interface TerrainArea {
  kind: TerrainKind;
  /** 只用于 difficult。特殊地表均不作自动布阵落点。 */
  surface?: TerrainSurface;
  x: number;
  y: number;
  /** 宽高（格），默认 1 */
  w?: number;
  h?: number;
  /** 熔炉、干水渠、门(通11)；object 必填，其余有默认名 */
  name?: string;
  /** 门/门外通往的房间 id */
  to?: string;
}

export interface BattleMap {
  width: number;
  height: number;
  /** 仅显式 draft 禁止自动布阵；无字段的旧模组照常使用。 */
  review?: 'draft' | 'verified';
  /** 战役缓存专用：同投影手绘地形，不能当成旧模组缓存再次导入。 */
  handDrawn?: true;
  /** 网格形态：默认 square（5e 标准方格）；可选 hex（DMG 六边形宫格，Pointy-top odd-r，不与原书方格 art 底图混用） */
  grid?: GridKind;
  /** 洞顶/室内垂直限高（尺）；未设则视为露天不限高 */
  ceiling?: number;
  /** 后写的盖住先写的：先画整面墙，再在墙上开门 */
  areas: TerrainArea[];
  /** 模组书里这间屋的底图：发给玩家的战斗图用它，规则仍只看 areas */
  art?: BattleArt;
}

/**
 * 场地图在玩家底图上的位置。格子 (0,0) 的左上角落在原图 (left, top)，
 * cell 是换算后的每 5 尺像素数。shade 是图里不属于这间屋的格子，出图时涂黑。
 */
export interface BattleArt {
  /** 图片路径，相对模组目录 */
  image: string;
  left: number;
  top: number;
  cell: number;
  /** 同底图已知旧版 [left, top, cell]。仅用于精确识别旧缓存，不按像素近似猜测。 */
  previous?: [number, number, number];
  shade?: Array<[number, number, number, number]>;
  /** 逐格校准过的外轮廓：门和地形仅能画在轮廓内。旧底图仍允许在粗遮罩上开门。 */
  strictShade?: boolean;
}

export interface Cell {
  x: number;
  y: number;
}

const MAX_SIDE = 40;
const CELL_FEET = 5;
const DEFAULT_NAMES: Record<TerrainKind, string> = { wall: '墙', object: '障碍', difficult: '难行地形', door: '门', outside: '门外' };

export function areaName(area: TerrainArea): string {
  if (area.surface) {
    const label = SURFACE_NAMES[area.surface];
    if (!area.name) return label;
    return area.name.includes(label) ? area.name : `${area.name}（${label}）`;
  }
  return area.name ?? DEFAULT_NAMES[area.kind];
}

export function surfaceBlocksWalk(area: TerrainArea): boolean {
  return area.surface === 'pit' || area.surface === 'lava';
}

function intIn(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} 要是 ${min}-${max} 的整数，收到 ${String(value)}`);
  }
  return value;
}

/** 校验并规整（模型传的和模组里写的都走这里）；越界、缺名字直接报错，别存一张画不出来的图 */
export function parseBattleMap(input: unknown): BattleMap {
  const o = (input ?? {}) as Record<string, unknown>;
  const width = intIn(o.width, 1, MAX_SIDE, 'width');
  const height = intIn(o.height, 1, MAX_SIDE, 'height');
  const review = o.review;
  if (review !== undefined && review !== 'draft' && review !== 'verified') throw new Error('review 要是 draft / verified');
  const rawAreas = o.areas === undefined ? [] : o.areas;
  if (!Array.isArray(rawAreas)) throw new Error('areas 要是数组');
  const areas = rawAreas.map((raw, i): TerrainArea => {
    const a = (raw ?? {}) as Record<string, unknown>;
    const kind = a.kind as TerrainKind;
    if (!TERRAIN_KINDS.includes(kind)) throw new Error(`areas[${i}].kind 要是 ${TERRAIN_KINDS.join('/')} 之一，收到 ${String(a.kind)}`);
    const surface = a.surface as TerrainSurface | undefined;
    if (surface !== undefined && (kind !== 'difficult' || !TERRAIN_SURFACES.includes(surface))) {
      throw new Error(`areas[${i}].surface 仅限 difficult，取值 ${TERRAIN_SURFACES.join('/')}`);
    }
    const x = intIn(a.x, 0, width - 1, `areas[${i}].x`);
    const y = intIn(a.y, 0, height - 1, `areas[${i}].y`);
    const w = a.w === undefined ? 1 : intIn(a.w, 1, width - x, `areas[${i}].w（从 x=${x} 起最多到右边界）`);
    const h = a.h === undefined ? 1 : intIn(a.h, 1, height - y, `areas[${i}].h（从 y=${y} 起最多到下边界）`);
    const name = typeof a.name === 'string' && a.name.trim().length > 0 ? a.name.trim() : undefined;
    if (kind === 'object' && name === undefined) throw new Error(`areas[${i}] 是 object，要给 name（熔炉、石柱…）`);
    const to = typeof a.to === 'string' && a.to.trim().length > 0 ? a.to.trim() : undefined;
    return {
      kind, x, y, ...(w !== 1 ? { w } : {}), ...(h !== 1 ? { h } : {}),
      ...(surface !== undefined ? { surface } : {}), ...(name !== undefined ? { name } : {}), ...(to !== undefined ? { to } : {}),
    };
  });
  const grid = parseGridKind(o.grid);
  const ceiling = o.ceiling === undefined ? undefined : intIn(o.ceiling, 5, 500, 'ceiling');
  const art = o.art === undefined ? undefined : parseArt(o.art, width, height);
  if (grid === 'hex' && art !== undefined) {
    throw new Error('带原书方格底图（art）的场地图不支持 grid=hex，请移除 art 或使用默认方格');
  }
  return {
    width,
    height,
    ...(review !== undefined ? { review } : {}),
    ...(grid === 'hex' ? { grid } : {}),
    ...(ceiling !== undefined ? { ceiling } : {}),
    areas,
    ...(art !== undefined ? { art } : {}),
  };
}

function parseArt(input: unknown, width: number, height: number): BattleArt {
  const a = (input ?? {}) as Record<string, unknown>;
  if (typeof a.image !== 'string' || a.image.length === 0) throw new Error('art.image 要给图片路径');
  const num = (v: unknown, label: string, min: number): number => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min) throw new Error(`art.${label} 要是不小于 ${min} 的数，收到 ${String(v)}`);
    return v;
  };
  const previous = a.previous;
  if (previous !== undefined && (!Array.isArray(previous) || previous.length !== 3
    || previous.some((n, i) => !Number.isFinite(n) || n < (i === 2 ? 8 : 0)))) {
    throw new Error('art.previous 要是旧版 [left, top, cell]');
  }
  const shade = a.shade === undefined ? undefined : a.shade;
  if (shade !== undefined && (!Array.isArray(shade) || shade.some((r) => !Array.isArray(r) || r.length !== 4
    || r.some((n) => !Number.isInteger(n) || n < 0) || r[0] + r[2] > width || r[1] + r[3] > height))) {
    throw new Error('art.shade 要是 [x, y, 宽, 高] 格子矩形的数组，且在场地图范围内');
  }
  return {
    image: a.image,
    left: num(a.left, 'left', 0),
    top: num(a.top, 'top', 0),
    cell: num(a.cell, 'cell', 8),
    ...(previous ? { previous: previous as BattleArt['previous'] } : {}),
    ...(shade !== undefined ? { shade: shade as BattleArt['shade'] } : {}),
    ...(a.strictShade === true ? { strictShade: true } : {}),
  };
}

export function inBounds(map: BattleMap, at: Cell): boolean {
  return at.x >= 0 && at.y >= 0 && at.x < map.width && at.y < map.height;
}

function covers(area: TerrainArea, at: Cell): boolean {
  return at.x >= area.x && at.x < area.x + (area.w ?? 1) && at.y >= area.y && at.y < area.y + (area.h ?? 1);
}

/** 这一格的地形（没写的就是空地）；后写的优先 */
export function areaAt(map: BattleMap, at: Cell): TerrainArea | undefined {
  const shaded = map.art?.shade?.some(([x, y, w, h]) => at.x >= x && at.x < x + w && at.y >= y && at.y < y + h);
  if (shaded && map.art?.strictShade) return OUTSIDE_ROOM;
  for (let i = map.areas.length - 1; i >= 0; i--) {
    if (covers(map.areas[i]!, at)) return map.areas[i];
  }
  return shaded ? OUTSIDE_ROOM : undefined;
}

/** 底图涂黑那部分的墙，区别于屋内可挤过的狭道。 */
const OUTSIDE_ROOM: TerrainArea = { kind: 'wall', x: 0, y: 0, name: '屋外' };

/** 挤压只改变室内通过宽度；图外和屋外不属于战场，仍按完整占地校验。 */
export function footprintOutsideRoom(map: BattleMap | undefined, at: Cell, span: number): boolean {
  return map !== undefined && footprintCells(at, span, gridOf(map))
    .some(fc => !inBounds(map, fc) || areaAt(map, fc) === OUTSIDE_ROOM);
}

/** 高飞可跨过地面障碍、坑与熔岩，仍受墙与边界阻挡。地表不参与视线遮挡。 */
export function blocksMove(map: BattleMap | undefined, at: Cell, highAltitude = false): boolean {
  if (map === undefined) return false;
  if (!inBounds(map, at)) return true;
  const area = areaAt(map, at);
  return area !== undefined && (area.kind === 'wall' || (!highAltitude && (area.kind === 'object' || surfaceBlocksWalk(area))));
}

/** 边长为 span 的多格生物占地是否撞墙/越界/撞障碍（自动适配方格与六边形） */
export function footprintBlocksMove(map: BattleMap | undefined, anchor: Cell, span = 1, highAltitude = false): boolean {
  const s = Math.max(1, Math.trunc(span));
  if (s === 1) return blocksMove(map, anchor, highAltitude);
  if (map === undefined) return false;
  const grid = gridOf(map);
  for (const cell of footprintCells(anchor, s, grid)) {
    if (blocksMove(map, cell, highAltitude)) return true;
  }
  return false;
}

export function areaCells(map: BattleMap, area: TerrainArea): Cell[] {
  const cells: Cell[] = [];
  for (let y = area.y; y < area.y + (area.h ?? 1); y++) {
    for (let x = area.x; x < area.x + (area.w ?? 1); x++) {
      // 被后面的区域盖掉的格子不算它的（墙上开了门，那格就是门）
      if (areaAt(map, { x, y }) === area) cells.push({ x, y });
    }
  }
  return cells;
}

/** 按名字找地形：先全等，再用通往的房间 id，最后按包含关系找 */
export function findArea(map: BattleMap, query: string): TerrainArea | undefined {
  const q = query.trim();
  const named = map.areas.filter((a) => a.kind !== 'wall');
  return named.find((a) => a.name === q || areaName(a) === q)
    ?? named.find((a) => a.to === q)
    // 「门」同时包含在「门(通B)」和「门外(通B)」里：取名字最短的那个，离原话最近
    ?? named.filter((a) => areaName(a).includes(q) || q.includes(areaName(a))).sort((a, b) => areaName(a).length - areaName(b).length)[0];
}

export interface Reach {
  /** 到这一格的尺数 */
  feet: number;
  /** 路上离开了几次敌人的触及（同样尺数时选少的，像真人会绕着走） */
  provokes: number;
  prev?: string;
}

export interface WalkOptions {
  /** 坐标目的地出队时，其最省路线已确定；避免无场地图时每次遍历整张 100×100 网格。 */
  stopAt?: Cell;
  /** 被敌人占着的格子：5e 不能穿过敌人 */
  blocked: (at: Cell) => boolean;
  /** 走这一步会离开几个敌人的触及 */
  provokes?: (from: Cell, to: Cell) => number;
  /** 拖人时每格算双倍 */
  costFactor?: number;
  /** 最多走多少尺（含）；不给就不限 */
  maxFeet?: number;
  /** 高空飞行（z >= 15）：飞越地面矮障碍（object）与地面难行地形 */
  highAltitude?: boolean;
  /** 额外地形/法术区域耗速倍率（如蛛网/荆棘/灵体卫士减速区返回 2） */
  cellCostMultiplier?: (at: Cell) => number;
  /** 生物水平占地边长（格数，默认 1；大型=2、巨型=3、超巨型=4） */
  span?: number;
  /** 可选禁行边（如第一遍无伤寻路时避开踏入火墙术/毒雾/敌方灵体卫士） */
  avoid?: (from: Cell, to: Cell) => boolean;
}

const key = (at: Cell): string => `${at.x},${at.y}`;
const STEPS: readonly Cell[] = [
  { x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: 1 }, { x: 0, y: -1 },
  { x: 1, y: 1 }, { x: 1, y: -1 }, { x: -1, y: 1 }, { x: -1, y: -1 },
];
/** 没有场地图时也给个边，免得无限扩展 */
const OPEN_MAX = 99;

/**
 * 从 from 出发能走到的每一格和最省的走法（Dijkstra）。
 * - 方格模式：八方向（斜走也算 5 尺，斜着穿墙角两边都是墙不行）；
 * - 六边形模式：六方向严格等距（每步 5 尺，邻格共边无需墙角校验）。
 */
export function walk(map: BattleMap | undefined, from: Cell, options: WalkOptions): Map<string, Reach> {
  const factor = options.costFactor ?? 1;
  const highAlt = options.highAltitude === true;
  const span = Math.max(1, Math.trunc(options.span ?? 1));
  const grid = gridOf(map);
  const best = new Map<string, Reach>([[key(from), { feet: 0, provokes: 0 }]]);
  const open: Array<Cell & Reach> = [{ ...from, feet: 0, provokes: 0 }];
  const passable = (at: Cell): boolean => {
    if (map === undefined) return at.x >= 0 && at.y >= 0 && at.x + span - 1 <= OPEN_MAX && at.y + span - 1 <= OPEN_MAX;
    return !footprintBlocksMove(map, at, span, highAlt);
  };
  while (open.length > 0) {
    open.sort((a, b) => a.feet - b.feet || a.provokes - b.provokes);
    const cur = open.shift()!;
    const known = best.get(key(cur))!;
    if (cur.feet > known.feet || (cur.feet === known.feet && cur.provokes > known.provokes)) continue;
    if (options.stopAt?.x === cur.x && options.stopAt.y === cur.y) break;
    const nextCells = grid === 'hex'
      ? hexNeighbors(cur)
      : STEPS.map((step) => ({ x: cur.x + step.x, y: cur.y + step.y }));
    for (const next of nextCells) {
      if (!passable(next) || options.blocked(next)) continue;
      if (options.avoid?.(cur, next) === true) continue;
      if (grid === 'square' && next.x !== cur.x && next.y !== cur.y && map !== undefined
        && footprintBlocksMove(map, { x: next.x, y: cur.y }, span, highAlt)
        && footprintBlocksMove(map, { x: cur.x, y: next.y }, span, highAlt)) continue;
      const terrainDifficult = !highAlt && map !== undefined
        && footprintCells(next, span, grid).some((cell) => areaAt(map, cell)?.kind === 'difficult');
      const extraMult = options.cellCostMultiplier?.(next) ?? 1;
      const enter = CELL_FEET * Math.max(terrainDifficult ? 2 : 1, extraMult);
      const feet = cur.feet + enter * factor;
      if (options.maxFeet !== undefined && feet > options.maxFeet) continue;
      const provokes = cur.provokes + (options.provokes?.(cur, next) ?? 0);
      const old = best.get(key(next));
      if (old !== undefined && (old.feet < feet || (old.feet === feet && old.provokes <= provokes))) continue;
      best.set(key(next), { feet, provokes, prev: key(cur) });
      open.push({ ...next, feet, provokes });
    }
  }
  return best;
}

/** walk 的结果里回溯出一条路（含起点终点） */
export function pathTo(reached: Map<string, Reach>, to: Cell): Cell[] | undefined {
  if (!reached.has(key(to))) return undefined;
  const path: Cell[] = [];
  let cur: string | undefined = key(to);
  while (cur !== undefined) {
    const [x, y] = cur.split(',').map(Number);
    path.unshift({ x: x!, y: y! });
    cur = reached.get(cur)!.prev;
  }
  return path;
}

export function cellKey(at: Cell): string {
  return key(at);
}

export function parseKey(k: string): Cell {
  const [x, y] = k.split(',').map(Number);
  return { x: x!, y: y! };
}

/** 摆位用：离 anchor 最近、能放下对应体型生物的空格（按格数一圈圈往外找） */
export function nearestFree(map: BattleMap | undefined, anchors: readonly Cell[], taken: (at: Cell) => boolean, span = 1): Cell | undefined {
  const s = Math.max(1, Math.trunc(span));
  const grid = gridOf(map);
  const limit = map === undefined ? 10 : Math.max(map.width, map.height);
  if (grid === 'hex') {
    for (let r = 0; r <= limit; r++) {
      const seen = new Map<string, Cell>();
      for (const a of anchors) {
        for (const pt of hexRing(a, r)) seen.set(key(pt), pt);
      }
      const ring = [...seen.values()].sort((p, q) => {
        const dp = Math.min(...anchors.map((a) => hexDistanceCells(p, a)));
        const dq = Math.min(...anchors.map((a) => hexDistanceCells(q, a)));
        return dp - dq || p.y - q.y || p.x - q.x;
      });
      const hit = ring.find((at) => !footprintBlocksMove(map, at, s) && !taken(at));
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  for (let r = 0; r <= limit; r++) {
    const ring: Cell[] = [];
    for (const a of anchors) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          ring.push({ x: a.x + dx, y: a.y + dy });
        }
      }
    }
    // 同一圈里先取正交方向的（离锚点的直线距离近），结果稳定
    ring.sort((p, q) => {
      const dp = Math.min(...anchors.map((a) => (p.x - a.x) ** 2 + (p.y - a.y) ** 2));
      const dq = Math.min(...anchors.map((a) => (q.x - a.x) ** 2 + (q.y - a.y) ** 2));
      return dp - dq || p.y - q.y || p.x - q.x;
    });
    const hit = ring.find((at) => at.x >= 0 && at.y >= 0 && at.x + s - 1 <= OPEN_MAX && at.y + s - 1 <= OPEN_MAX
      && !footprintBlocksMove(map, at, s) && !taken(at));
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** 直线上有没有墙/障碍挡着（隔墙够不着、射不到），不算两端 */
export function wallBetween(map: BattleMap | undefined, a: Cell, b: Cell): TerrainArea | undefined {
  if (map === undefined) return undefined;
  if (gridOf(map) === 'hex') {
    const line = hexLineCells(a, b);
    for (let i = 1; i + 1 < line.length; i++) {
      const area = areaAt(map, line[i]!);
      if (area?.kind === 'wall' || area?.kind === 'object') return area;
    }
    return undefined;
  }
  const steps = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
  for (let i = 1; i < steps; i++) {
    const at = { x: Math.round(a.x + ((b.x - a.x) * i) / steps), y: Math.round(a.y + ((b.y - a.y) * i) / steps) };
    const area = areaAt(map, at);
    if (area?.kind === 'wall' || area?.kind === 'object') return area;
  }
  return undefined;
}

/** 多格占地之间是否存在无遮挡视线/触及连线：只要任意一对占格之间无墙/障碍，即返回 undefined */
export function wallBetweenFootprints(
  map: BattleMap | undefined,
  a: Cell,
  spanA: number,
  b: Cell,
  spanB: number,
): TerrainArea | undefined {
  if (map === undefined) return undefined;
  const sa = Math.max(1, Math.trunc(spanA));
  const sb = Math.max(1, Math.trunc(spanB));
  if (sa === 1 && sb === 1) return wallBetween(map, a, b);
  const grid = gridOf(map);
  let blocker: TerrainArea | undefined;
  for (const ca of footprintCells(a, sa, grid)) {
    for (const cb of footprintCells(b, sb, grid)) {
      const hit = wallBetween(map, ca, cb);
      if (hit === undefined) return undefined;
      if (blocker === undefined || (blocker.kind !== 'wall' && hit.kind === 'wall')) blocker = hit;
    }
  }
  return blocker;
}

export const DRAFT_PLACEMENT_HINT = '模组场地图是未验收草稿，禁用自动布阵。请用 dnd_position terrain 手绘，或用 set 逐人显式指定 x/y。';

/** 给 DM 的一行：有名字的地形和位置（墙不列，太长） */
export function terrainLine(map: BattleMap, dmView = true): string {
  const parts = map.areas
    .filter((a) => a.kind !== 'wall')
    .map((a) => {
      const w = a.w ?? 1;
      const h = a.h ?? 1;
      const span = w === 1 && h === 1 ? `(${a.x},${a.y})` : `(${a.x}-${a.x + w - 1},${a.y}-${a.y + h - 1})`;
      const tag = surfaceBlocksWalk(a) ? '地面禁行，高飞可越'
        : a.kind === 'difficult' ? '难行' : a.kind === 'object' ? '挡路' : a.kind === 'outside' ? '门外' : '门';
      const name = areaName(a);
      return `${name}${span}${name.includes(tag) ? '' : `[${tag}]`}`;
    });
  const tags: string[] = [];
  if (map.review === 'draft' && !dmView) tags.push('草稿');
  if (map.grid === 'hex') tags.push('六边形宫格');
  if (map.ceiling !== undefined) tags.push(`限高${map.ceiling}尺`);
  const metaTag = tags.length > 0 ? `（${tags.join('，')}）` : '';
  const hint = dmView && map.review === 'draft' ? DRAFT_PLACEMENT_HINT : '';
  return `${hint}场地 ${map.width}×${map.height}${metaTag}${parts.length > 0 ? `：${parts.join('、')}` : ''}`;
}
