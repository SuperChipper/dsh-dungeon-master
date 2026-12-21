/** 输入是玩家原图上实测的原格宽高/线位、原书图例尺数，输出是 5 尺战斗网格。
 * 只细分像素步距，保留原点和原图，绝不把栅格图本身拉伸两遍。 */
export function battleGrid(source) {
  if (![5, 10, 20].includes(source?.feet) || !source.legend?.trim()) {
    throw new Error('须先核对原图图例并登记 5/10/20 尺比例和出处');
  }
  const factor = source.feet / 5;
  const cx = source.cx / factor, cy = source.cy / factor;
  if (![cx, cy, source.lx, source.ly].every(Number.isFinite) || Math.min(cx, cy) < 8) {
    throw new Error('网格无效或细分后每格不足 8 像素，换高清图重新测量');
  }
  if (Math.abs(cx - cy) / Math.max(cx, cy) > 0.05) {
    throw new Error('原图横纵格距偏差超过 5%，请核对原图比例或重新测量');
  }
  return { ...source, factor, cx, cy, cell: +((cx + cy) / 2).toFixed(3) };
}

/** 先换算到战斗格，再对像素边界向外取整；原图半格可以正好对应一个 5 尺格。 */
const EPS = 1e-9;
export function spanOf(grid, rs) {
  const c0 = Math.floor((Math.min(...rs.map((r) => r[0])) - grid.lx) / grid.cx + EPS);
  const r0 = Math.floor((Math.min(...rs.map((r) => r[1])) - grid.ly) / grid.cy + EPS);
  const c1 = Math.ceil((Math.max(...rs.map((r) => r[0] + r[2])) - grid.lx) / grid.cx - EPS);
  const r1 = Math.ceil((Math.max(...rs.map((r) => r[1] + r[3])) - grid.ly) / grid.cy - EPS);
  return { c0, r0, width: c1 - c0, height: r1 - r0 };
}
