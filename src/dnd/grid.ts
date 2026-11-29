/**
 * 战场网格几何抽象：默认 5e 正交方格（square），可选 DMG p.250–251 六边形宫格（hex，Pointy-top odd-r）。
 *
 * 所有方格（square）调用保持 100% 原有公式与顺序，零影响现有存档与底图。
 * 六边形（hex）复用了相同的 BattleCell { x, y, z?, room } 偏移坐标：
 * - 偶数行 y 不偏移，奇数行 y 向右错半格（odd-r）；
 * - 每格 5 尺，6 个相邻方向严格等距；
 * - 多格体型（DMG p.251）：微型/小/中 = 1 格，大型 = 3 格等边三角簇，巨型 = 7 格正六角花簇，超巨型 = 12 格扩张簇。
 */

export type GridKind = 'square' | 'hex';

export interface GridPoint {
  x: number;
  y: number;
}

export interface GridPoint3D extends GridPoint {
  z?: number;
}

export interface CubeCoord {
  q: number;
  r: number;
  s: number;
}

/** 解析可选网格类型（中英文别名），未填返回 undefined */
export function parseGridKind(raw: unknown): GridKind | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim().toLowerCase();
  if (s.length === 0) return undefined;
  if (s === 'square' || s === 'sq' || s === '方格' || s === '正方格' || s === '正方形') return 'square';
  if (s === 'hex' || s === 'hexagon' || s === 'hexagonal' || s === '六边形' || s === '六角格' || s === '六边形宫格') return 'hex';
  throw new Error(`不认识的网格类型「${String(raw)}」；可选 square（默认方格）或 hex（六边形宫格）`);
}

/** 从 BattleMap（或任意含 grid 字段的对象）读取网格类型，缺省为方格 */
export function gridOf(map?: { grid?: GridKind }): GridKind {
  return map?.grid === 'hex' ? 'hex' : 'square';
}

/** Pointy-top odd-r 偏移坐标 (x, y) → 立方坐标 (q, r, s) */
export function oddrToCube(x: number, y: number): CubeCoord {
  const q = x - ((y - (y & 1)) >> 1);
  const r = y;
  return { q, r, s: -q - r };
}

/** 立方坐标 (q, r) → Pointy-top odd-r 偏移坐标 (x, y) */
export function cubeToOddr(q: number, r: number): GridPoint {
  return { x: q + ((r - (r & 1)) >> 1), y: r };
}

/** 浮点立方坐标四舍五入到最近整数六边形格 */
export function cubeRound(fq: number, fr: number, fs: number): CubeCoord {
  let q = Math.round(fq);
  let r = Math.round(fr);
  let s = Math.round(fs);
  const dq = Math.abs(q - fq);
  const dr = Math.abs(r - fr);
  const ds = Math.abs(s - fs);
  if (dq > dr && dq > ds) q = -r - s;
  else if (dr > ds) r = -q - s;
  else s = -q - r;
  return { q, r, s };
}

/** 两个六边形格之间的步数距离（6 向严格等距） */
export function hexDistanceCells(a: GridPoint, b: GridPoint): number {
  const ca = oddrToCube(a.x, a.y);
  const cb = oddrToCube(b.x, b.y);
  return Math.max(Math.abs(ca.q - cb.q), Math.abs(ca.r - cb.r), Math.abs(ca.s - cb.s));
}

/** Pointy-top odd-r 六边形的 6 个相邻格（顺序：NE, E, SE, SW, W, NW，对应顶点边 0..5） */
export function hexNeighbors(at: GridPoint): GridPoint[] {
  const p = at.y & 1;
  return [
    { x: at.x + p, y: at.y - 1 },
    { x: at.x + 1, y: at.y },
    { x: at.x + p, y: at.y + 1 },
    { x: at.x - 1 + p, y: at.y + 1 },
    { x: at.x - 1, y: at.y },
    { x: at.x - 1 + p, y: at.y - 1 },
  ];
}

/** 以 center 为中心、六边形距离 <= radius 的全部格子 */
export function hexDisk(center: GridPoint, radius: number): GridPoint[] {
  const r = Math.max(0, Math.trunc(radius));
  if (r === 0) return [{ x: center.x, y: center.y }];
  const c = oddrToCube(center.x, center.y);
  const out: GridPoint[] = [];
  for (let dq = -r; dq <= r; dq++) {
    const rMin = Math.max(-r, -dq - r);
    const rMax = Math.min(r, -dq + r);
    for (let dr = rMin; dr <= rMax; dr++) {
      out.push(cubeToOddr(c.q + dq, c.r + dr));
    }
  }
  return out;
}

/** 以 center 为中心、六边形距离恰好等于 radius 的一圈格子 */
export function hexRing(center: GridPoint, radius: number): GridPoint[] {
  const r = Math.max(0, Math.trunc(radius));
  if (r === 0) return [{ x: center.x, y: center.y }];
  const c = oddrToCube(center.x, center.y);
  const out: GridPoint[] = [];
  for (let dq = -r; dq <= r; dq++) {
    const rMin = Math.max(-r, -dq - r);
    const rMax = Math.min(r, -dq + r);
    for (let dr = rMin; dr <= rMax; dr++) {
      const ds = -dq - dr;
      if (Math.max(Math.abs(dq), Math.abs(dr), Math.abs(ds)) === r) {
        out.push(cubeToOddr(c.q + dq, c.r + dr));
      }
    }
  }
  return out;
}

/** 六边形网格上从 a 到 b 的直线路径（含两端，使用立方坐标线性插值 + 微偏防边界抖动） */
export function hexLineCells(a: GridPoint, b: GridPoint): GridPoint[] {
  const n = hexDistanceCells(a, b);
  if (n === 0) return [{ x: a.x, y: a.y }];
  const ca = oddrToCube(a.x, a.y);
  const cb = oddrToCube(b.x, b.y);
  // 标准微偏移，避免正好经过两个六边形公共顶点时左右摇摆
  const aq = ca.q + 1e-6;
  const ar = ca.r + 2e-6;
  const as = ca.s - 3e-6;
  const bq = cb.q + 1e-6;
  const br = cb.r + 2e-6;
  const bs = cb.s - 3e-6;
  const out: GridPoint[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const rc = cubeRound(aq + (bq - aq) * t, ar + (br - ar) * t, as + (bs - as) * t);
    out.push(cubeToOddr(rc.q, rc.r));
  }
  return out;
}

/** 六边形网格上从 origin 朝向 toward 延伸固定格数（steps）的直线射线（用于闪电束等 line 法术） */
export function hexRayCells(origin: GridPoint, toward: GridPoint, steps: number, excludeKeys?: ReadonlySet<string>): GridPoint[] {
  const baseDist = hexDistanceCells(origin, toward);
  if (baseDist === 0 || steps <= 0) return [];
  const ca = oddrToCube(origin.x, origin.y);
  const cb = oddrToCube(toward.x, toward.y);
  const dq = (cb.q - ca.q) / baseDist;
  const dr = (cb.r - ca.r) / baseDist;
  const ds = (cb.s - ca.s) / baseDist;
  const aq = ca.q + 1e-6;
  const ar = ca.r + 2e-6;
  const as = ca.s - 3e-6;
  const seen = new Set<string>();
  const out: GridPoint[] = [];
  const maxIter = steps * 3 + 6;
  for (let i = 1; i <= maxIter && out.length < steps; i++) {
    const rc = cubeRound(aq + dq * i, ar + dr * i, as + ds * i);
    const pt = cubeToOddr(rc.q, rc.r);
    const k = `${pt.x},${pt.y}`;
    if (seen.has(k) || excludeKeys?.has(k) === true) continue;
    seen.add(k);
    out.push(pt);
  }
  return out;
}

/**
 * 六边形网格上的生物占格（DMG p.251 标准簇）：
 * - span = 1（微型/小型/中型）：1 格 `[anchor]`
 * - span = 2（大型）：3 格等边三角簇 `[anchor, E, SE]`
 * - span = 3（巨型）：7 格正六角花簇（以 anchor 为中心 + 6 邻格）
 * - span = 4（超巨型）：12 格对称扩张簇（3 格核心 + 距离 ≤ 1 外环，跨度 4 格 = 20 尺）
 * - span >= 5（自定义超大体型）：以 anchor 为中心、半径 floor(span / 2) 的正六角盘
 */
export function hexFootprintCells(anchor: GridPoint, span: number): GridPoint[] {
  const s = Math.max(1, Math.trunc(span));
  if (s === 1) return [{ x: anchor.x, y: anchor.y }];
  if (s === 2) {
    const p = anchor.y & 1;
    return [
      { x: anchor.x, y: anchor.y },
      { x: anchor.x + 1, y: anchor.y },
      { x: anchor.x + p, y: anchor.y + 1 },
    ];
  }
  if (s === 3) {
    return [{ x: anchor.x, y: anchor.y }, ...hexNeighbors(anchor)];
  }
  if (s === 4) {
    const core = hexFootprintCells(anchor, 2);
    const seen = new Map<string, GridPoint>();
    for (const c of core) {
      seen.set(`${c.x},${c.y}`, c);
      for (const nb of hexNeighbors(c)) {
        const k = `${nb.x},${nb.y}`;
        if (!seen.has(k)) seen.set(k, nb);
      }
    }
    return [...seen.values()];
  }
  return hexDisk(anchor, Math.floor(s / 2));
}

/** 六边形网格中某 span 对应的格数（用于铭牌与图例，如 大型3格 / 巨型7格 / 超巨型12格） */
export function hexFootprintCount(span: number): number {
  const s = Math.max(1, Math.trunc(span));
  if (s === 1) return 1;
  if (s === 2) return 3;
  if (s === 3) return 7;
  if (s === 4) return 12;
  const r = Math.floor(s / 2);
  return 1 + 3 * r * (r + 1);
}

/** 单格 3D 距离（尺）：方格用切比雪夫，六边形用 6 向等距 + 高度 */
export function cellDistanceFeet(a: GridPoint3D, b: GridPoint3D, grid: GridKind = 'square'): number {
  const dz = Math.abs((a.z ?? 0) - (b.z ?? 0));
  if (grid === 'hex') {
    return Math.max(hexDistanceCells(a, b) * 5, dz);
  }
  return Math.max(Math.abs(a.x - b.x) * 5, Math.abs(a.y - b.y) * 5, dz);
}
