import { type Adventure } from './adventure.ts';
import type { Campaign } from './campaign.ts';
import { deviceLines, visibleObjects } from './devices.ts';
import type { DungeonRoom } from './dungeon.ts';
import { esc } from './map-render.ts';

export type BoardPin = ReturnType<typeof visibleObjects>[number];
const font = "'Microsoft YaHei','PingFang SC','Noto Sans CJK SC',sans-serif";
const colors = { idle: '#ffd590', active: '#ff9778', done: '#68dfbd', unknown: '#c4cfde' };

/** 编号不随解决次序重排。已移除物件以带勾编号覆盖原来的物件，不能靠颜色区分。 */
export function pinSvg(pin: BoardPin, radius: number): string {
  const { x, y, phase, n } = pin;
  const color = colors[phase];
  const done = phase === 'done';
  const s = done ? radius * 1.25 : radius;
  return `<g transform="translate(${x} ${y})">
    <circle r="${s}" stroke="#101820" stroke-width="${s * .24}" fill="${color}"/>
    <text text-anchor="middle" y="${s * .38}" font-family="sans-serif" font-weight="bold" font-size="${s * 1.1}" fill="#142335">${n}</text>
    ${done ? `<g transform="translate(${s * .78} ${s * .69}) scale(${s / 20})"><circle r="11" fill="#123a37"/><path d="M-6 0l4 4 8-9" fill="none" stroke="#dffff5" stroke-width="3"/></g>` : ''}
  </g>`;
}

/** 图像缩放和文字排版分开；小图等比放大、宽图保留像素。 */
export function boardFrame(c: Campaign, adv: Adventure, room: DungeonRoom, mapWidth: number, mapHeight: number) {
  const b = room.board!;
  const objects = visibleObjects(c, room);
  const width = Math.max(780, mapWidth);
  const display = Math.max(mapWidth, Math.min(780, mapWidth * 2));
  const top = 86;
  const legend = top + Math.round(mapHeight * display / mapWidth);
  const height = legend + Math.ceil(objects.length / 2) * 59 + 62;
  const content: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#121b27"/>
    <g font-family="${font}">
    <rect x="24" y="27" width="5" height="33" rx="2" fill="#ffd590"/>
    <text x="44" y="54" fill="#fff2d9" font-size="30" font-weight="bold">${esc(b.title)}</text>
    <text x="${width - 24}" y="53" text-anchor="end" fill="#8de3d2" font-size="22">${esc(b.counter ? deviceLines(c, adv, room)[0]! : '现场参照')}</text>`];
  for (const item of objects) {
    const x = 22 + ((item.n - 1) % 2) * width / 2;
    const y = legend + 41 + Math.floor((item.n - 1) / 2) * 59;
    const status = item.suffix ? '  ·  ' + item.suffix : '';
    const size = Math.min(24, (width / 2 - 84) / Math.max(1, [...(item.label + status)].length));
    content.push(`<circle cx="${x + 17}" cy="${y - 5}" r="17" fill="${colors[item.phase]}"/>
      <text x="${x + 17}" y="${y + 2}" text-anchor="middle" font-size="20" font-weight="bold" fill="#12202c">${item.n}</text>
      <text x="${x + 46}" y="${y + 3}" font-size="${size}" fill="#edf3fc">${esc(item.label)}<tspan fill="${colors[item.phase]}">${esc(status)}</tspan></text>`);
  }
  content.push(`<text x="24" y="${height - 18}" font-size="18" fill="#afc3da">直接报编号或名称行动　·　/dnd scene 查看进度</text></g></svg>`);
  return { frame: Buffer.from(content.join('')), top, left: Math.floor((width - display) / 2), display };
}
