import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { type Adventure, validateAdventure } from './adventure.ts';
import { buildFogSvg, cropBox, planFog, pointInRoom, renderBookMap, renderRoomMap } from './book-map.ts';
import { type Campaign, createCampaign, upsertCharacter } from './campaign.ts';

const room = (id: string, exits: { to: string; label: string }[] = []) => ({
  id, name: id, x: 0, y: 0, w: 2, h: 2, playerView: '', dmNotes: '', exits,
});

function adventure(maps: unknown, dir = '/mods/demo'): Adventure {
  const adv = validateAdventure({
    id: 'demo',
    name: 'demo',
    start: 'a',
    sites: [
      { id: 'cave', name: 'cave', entry: 'a', rooms: [room('a', [{ to: 'b', label: '门' }]), room('b', [{ to: 'c', label: '门' }]), room('c')], maps },
      { id: 'town', name: 'town', kind: 'hub', entry: 'square', rooms: [room('square'), room('inn')], maps: [{ image: 'town.png', reveal: 'full', rooms: { square: [10, 10, 20, 20] } }] },
    ],
  });
  adv.dir = dir;
  return adv;
}

const campaign = (currentRoom: string, revealed: string[]): Campaign => ({
  ...createCampaign('book-map', adventure(undefined)), currentRoom, revealed,
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'book-map-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const CAVE = [{ image: 'cave.png', rooms: { a: [0, 0, 100, 100], b: [[100, 0, 100, 100], [200, 40, 50, 20]], c: [400, 400, 100, 100] } }];

describe('书里的地图：迷雾', () => {
  it('只露出去过的房间；单矩形标中心，多矩形不谎报第一块中心', () => {
    const plan = planFog(campaign('b', ['a', 'b']), adventure(CAVE))!;
    expect(plan.shown).toEqual([[0, 0, 100, 100], [100, 0, 100, 100], [200, 40, 50, 20]]);
    expect(plan.markers).toEqual([]);
    expect(plan.outlines).toEqual([[100, 0, 100, 100], [200, 40, 50, 20]]);
    expect(planFog(campaign('a', ['a']), adventure(CAVE))!.markers).toEqual([{ x: 50, y: 50, count: 0 }]);
    expect(plan.image.replace(/\\/g, '/')).toMatch(/\/mods\/demo\/cave\.png$/);
  });

  it('同一房间明确定位到第二块时，红点使用原图像素，不自动公开地标名', () => {
    const adv = adventure(CAVE);
    adv.sites[0]!.rooms[1]!.points = [{ id: 'east', label: '秘密祭坛', x: 232, y: 51 }];
    const c = campaign('b', ['a', 'b']);
    c.exploration = { focus: { room: 'b', point: 'east' } };
    const plan = planFog(c, adv)!;
    expect(plan.markers).toEqual([{ x: 232, y: 51, count: 0 }]);
    expect(buildFogSvg(plan, 1000, 1000)).not.toContain('秘密祭坛');
  });

  it('过期焦点、矩形空隙及右下边界外都不能用于定位或标注', () => {
    const adv = adventure(CAVE);
    adv.sites[0]!.rooms[1]!.points = [
      { id: 'edge', label: '边界', x: 250, y: 40 },
      { id: 'gap', label: '空隙', x: 225, y: 39 },
      { id: 'other', label: '别处', x: 225, y: 45 },
    ];
    const c = campaign('b', ['a', 'b']);
    for (const focus of [{ room: 'b', point: 'edge' }, { room: 'b', point: 'gap' }, { room: 'a', point: 'other' }]) {
      c.exploration = { focus, markers: { b: { edge: '越界', gap: '未见', missing: '不存在' } } };
      const plan = planFog(c, adv)!;
      expect(plan.markers).toEqual([]);
      expect(plan.labels).toEqual([]);
    }
    const rects = planFog(c, adv, true)!.shown;
    expect(pointInRoom({ x: 200, y: 40 }, rects)).toBe(true);
    expect(pointInRoom({ x: 200, y: 60 }, rects)).toBe(false);
  });

  it('大图标注限已探索房间，局部只标本房；解锁标志覆盖手工标签，文本须转义', () => {
    const adv = adventure(CAVE);
    const rooms = adv.sites[0]!.rooms;
    rooms[0]!.points = [{ id: 'door', label: '暗门', x: 10, y: 40 }];
    rooms[1]!.points = [{ id: 'door', label: '出口开启', markerFlag: 'open', x: 180, y: 43 }];
    rooms[2]!.points = [{ id: 'door', label: '未探索', markerFlag: 'open', x: 450, y: 430 }];
    const c = campaign('b', ['a', 'b']);
    c.exploration = { markers: { a: { door: '营地' }, b: { door: '门<&>' }, c: { door: '泄漏' } } };
    const svg = (local = false) => buildFogSvg(planFog(c, adv, local)!, 800, 600);
    expect(svg()).toContain('营地');
    expect(svg()).toContain('门&lt;&amp;&gt;');
    expect(svg()).not.toMatch(/暗门|出口开启|泄漏|未探索/);
    expect(svg(true)).not.toContain('营地');
    c.flags.push('open');
    for (const image of [svg(), svg(true)]) {
      expect(image).toContain('出口开启');
      expect(image).not.toMatch(/门&lt;|泄漏|未探索/);
    }
    delete c.exploration;
    expect(svg()).toContain('出口开启');
  });

  it('分队标人数；局部不带入已到邻室的队员', () => {
    const adv = adventure(CAVE);
    adv.sites[0]!.rooms[1]!.points = [{ id: 'here', x: 220, y: 48, label: '立柱' }];
    const c = campaign('b', ['a', 'b']);
    for (const [i, room] of ['a', 'a', 'b'].entries()) upsertCharacter(c, { name: String(i), room });
    c.exploration = { focus: { room: 'b', point: 'here' } };
    expect(planFog(c, adv)!.markers).toEqual([{ x: 50, y: 50, count: 2 }, { x: 220, y: 48, count: 1 }]);
    expect(planFog(c, adv, true)!.markers).toEqual([{ x: 220, y: 48, count: 1 }]);
  });

  it('裁剪框只包住露出来的部分，外扩后夹在图内', () => {
    const plan = planFog(campaign('a', ['a']), adventure(CAVE))!;
    expect(cropBox(plan, 1000, 1000)).toEqual({ left: 0, top: 0, width: 180, height: 180 });
  });

  it('局部图网格使用字母列、数字行，默认不叠加', () => {
    const plan = planFog(campaign('b', ['a', 'b']), adventure(CAVE), true)!;
    const box = cropBox(plan, 1000, 1000);
    expect(box).toEqual({ left: 100, top: 0, width: 150, height: 100 });
    expect(buildFogSvg(plan, 1000, 1000, box)).not.toContain('<text');
    const grid = buildFogSvg(plan, 1000, 1000, box, true);
    expect(grid).toContain('>A</text>');
    expect(grid).toContain('>1</text>');
  });

  it('遮罩里只有露出来的矩形', () => {
    const svg = buildFogSvg(planFog(campaign('a', ['a']), adventure(CAVE))!, 1000, 1000);
    expect(svg).toContain('mask="url(#fog)"');
    expect(svg.match(/fill="black"/g)).toHaveLength(1);
  });

  it('full 图整张发、不裁，没标位置的地方也用它但不画标记', () => {
    const adv = adventure(CAVE);
    const atSquare = planFog(campaign('square', ['square']), adv)!;
    expect(atSquare.shown).toEqual([]);
    expect(cropBox(atSquare, 800, 600)).toEqual({ left: 0, top: 0, width: 800, height: 600 });
    expect(buildFogSvg(atSquare, 800, 600)).not.toContain('mask');
    const atInn = planFog(campaign('inn', ['square', 'inn']), adv)!;
    expect(atInn.map.image).toBe('town.png');
    expect(atInn.markers).toEqual([]);
    expect(planFog(campaign('inn', ['square', 'inn']), adv, true)).toBeUndefined();
    expect(planFog(campaign('square', ['square']), adv, true)!.shown).toEqual([[10, 10, 20, 20]]);
  });

  it('场景没有地图、单文件模组、或图片路径跑出模组目录时返回 undefined', () => {
    expect(planFog(campaign('a', ['a']), adventure(undefined))).toBeUndefined();
    const single = adventure(CAVE);
    delete single.dir;
    expect(planFog(campaign('a', ['a']), single)).toBeUndefined();
    const escape = adventure([{ image: '../../secret.png', rooms: { a: [0, 0, 10, 10] } }]);
    expect(planFog(campaign('a', ['a']), escape)).toBeUndefined();
  });
});

describe('书里的地图：校验', () => {
  it('拒绝标了别的场景房间、或矩形写错的地图', () => {
    expect(() => adventure([{ image: 'x.png', rooms: { square: [0, 0, 10, 10] } }])).toThrow(/不属于本场景/);
    expect(() => adventure([{ image: 'x.png', rooms: { a: [0, 0, 10] } }])).toThrow(/\[x, y, 宽, 高\]/);
    expect(() => adventure([{ image: 'x.png', reveal: 'all', rooms: {} }])).toThrow(/fog 或 full/);
  });
});

it('无地图、当前房未揭示、无对应房间、缺图或路径越界时，不输出局部图', async () => {
  const dir = tempDir();
  const out = join(dir, 'out.png');
  const c = campaign('a', ['a']);
  expect(await renderRoomMap(c, adventure(undefined, dir), out)).toBeUndefined();
  expect(await renderRoomMap(campaign('a', ['b']), adventure(CAVE, dir), out)).toBeUndefined();
  expect(await renderRoomMap(campaign('inn', ['inn']), adventure(CAVE, dir), out)).toBeUndefined();
  for (const image of ['missing.png', '../cave.png', 'unknown:cave.png', 'base:../cave.png']) {
    const adv = adventure([{ image, rooms: { a: [0, 0, 100, 100] } }], dir);
    adv.baseDirs = { base: dir };
    if (image !== 'missing.png') expect(planFog(c, adv, true)).toBeUndefined();
    expect(await renderRoomMap(c, adv, out)).toBeUndefined();
  }
  expect(existsSync(out)).toBe(false);
});

const sharp = await import('sharp').then((m) => m.default).catch(() => undefined);
describe.skipIf(!sharp)('书里的地图：渲染', () => {
  it('合成迷雾并裁到露出来的那一片，输出 JPEG', async () => {
    const dir = tempDir();
    const png = await sharp!({ create: { width: 1000, height: 800, channels: 3, background: '#88aa88' } }).png().toBuffer();
    writeFileSync(join(dir, 'cave.png'), png);
    const out = await renderBookMap(campaign('a', ['a']), adventure(CAVE, dir), join(dir, 'out.png'));
    expect(out).toMatch(/out\.jpg$/);
    const meta = await sharp!(out).metadata();
    expect(meta.format).toBe('jpeg');
    expect([meta.width, meta.height]).toEqual([180, 180]);
  });

  it('跨本玩家图：即使是 full 也只裁当前房的并集，原尺寸保留 >1800 像素，坐标不漂移', async () => {
    const root = tempDir();
    const base = join(root, 'origin');
    mkdirSync(base);
    const adv = adventure([{ image: 'base:floor-player.png', reveal: 'full', rooms: {
      a: [240, 60, 60, 30], b: [[120, 60, 100, 140], [220, 100, 1800, 64]], c: [210, 120, 30, 30],
    } }], join(root, 'module'));
    adv.baseDirs = { base };
    adv.sites[0]!.rooms[1]!.points = [
      { id: 'east', label: '东台', x: 1900, y: 130 },
      { id: 'west', label: '西台', x: 155, y: 140 },
    ];
    const c = campaign('b', ['a', 'b']);
    c.exploration = { focus: { room: 'b', point: 'east' }, markers: { b: { west: '出口' } } };
    await sharp!({ create: { width: 2160, height: 240, channels: 3, background: '#88aa88' } })
      .png().toFile(join(base, 'floor-player.png'));
    const out = await renderRoomMap(c, adv, join(root, 'subdir', 'local.jpg'));
    expect(out).toBe(join(root, 'subdir', 'local.png'));
    expect(await sharp!(out).metadata()).toMatchObject({ format: 'png', width: 1900, height: 140 });
    const rgb = await sharp!(out).removeAlpha().raw().toBuffer();
    const pixel = (x: number, y: number) => rgb.readUIntBE(3 * (y * 1900 + x), 3);
    expect(pixel(1780, 70)).toBe(0xd4552f); // 右侧点位减去裁剪左上角
    expect(pixel(35, 80)).toBe(0xffda85); // 公开标注
    expect(pixel(150, 12)).toBe(0x121316); // 已去过的邻室仍不属于局部图
    expect(pixel(95, 65)).toBe(0x121316); // 与当前房重叠的未到邻室优先遮黑
    expect(pixel(500, 39)).toBe(0x121316); // 矩形外一像素，无羽化渗透
    expect(pixel(500, 40)).toBe(0x88aa88);
    expect(pixel(1899, 103)).toBe(0x88aa88);
    expect(pixel(1899, 104)).toBe(0x121316);
    const grid = await renderRoomMap(c, adv, join(root, 'grid.png'), true);
    const marked = await sharp!(grid).removeAlpha().raw().toBuffer();
    expect(marked.length).toBe(rgb.length);
    expect(marked.equals(rgb)).toBe(false);
    expect(marked.readUIntBE(3 * (70 * 1900 + 1780), 3)).toBe(0xd4552f);
  });

  it('未到房间哪怕只紧贴边缘，改变其颜色也不能改变大图或局部图的任何像素', async () => {
    const root = tempDir();
    const c = campaign('b', ['b']);
    const adv = adventure([{ image: 'floor.png', rooms: {
      a: [160, 70, 60, 50], b: [[110, 70, 50, 100], [160, 120, 100, 50]],
    } }], root);
    adv.sites[0]!.rooms[1]!.points = [{ id: 'east', label: '东台', x: 229, y: 143 }];
    c.exploration = { focus: { room: 'b', point: 'east' } };
    async function render(background: string) {
      await sharp!({ create: { width: 500, height: 400, channels: 3, background: '#66bb66' } })
        .composite([{ input: { create: { width: 60, height: 50, channels: 3, background } }, left: 160, top: 70 }])
        .png().toFile(join(root, 'floor.png'));
      const book = await renderBookMap(c, adv, join(root, 'book.jpg'));
      const local = await renderRoomMap(c, adv, join(root, 'room.png'));
      return Promise.all([book, local].map(file => sharp!(file).removeAlpha().raw().toBuffer()));
    }
    const [book, local] = await render('#ffffff');
    const [otherBook, otherLocal] = await render('#000000');
    expect(book!.equals(otherBook!)).toBe(true);
    expect(local!.equals(otherLocal!)).toBe(true);
    // 大图左侧裁掉 30px，宽 310px；队伍红点不在第一块中心。
    const center = 3 * (143 * 310 + 229 - 30);
    expect(book![center]).toBeGreaterThan(180);
    expect(book![center + 1]).toBeLessThan(120);
  });

  it('拒绝原图越界 1px、损坏文件、DM 版和误选玩家图的同名原图', async () => {
    const dir = tempDir();
    const png = await sharp!({ create: { width: 80, height: 80, channels: 3, background: '#66bb66' } }).png().toBuffer();
    for (const file of ['map-dm.png', 'map.png', 'map-player.png']) writeFileSync(join(dir, file), png);
    writeFileSync(join(dir, 'broken.png'), 'not a png');
    const c = campaign('a', ['a']);
    const out = join(dir, 'out.png');
    for (const image of ['map-dm.png', 'map.png', 'broken.png', 'map-player.png']) {
      const x = image === 'map-player.png' ? 1 : 0;
      const adv = adventure([{ image, rooms: { a: [x, 0, 80, 80] } }], dir);
      expect(await renderRoomMap(c, adv, out)).toBeUndefined();
      expect(await renderBookMap(c, adv, out)).toBeUndefined();
    }
    expect(existsSync(out)).toBe(false);
    expect(existsSync(join(dir, 'out.jpg'))).toBe(false);
  });

  it('跨场景分队时 renderBookMap 按共享投影选取场景图，不被未共享主房所在场景误判', async () => {
    const dir = tempDir();
    const png = await sharp!({ create: { width: 1000, height: 800, channels: 3, background: '#88aa88' } }).png().toBuffer();
    writeFileSync(join(dir, 'cave.png'), png);
    writeFileSync(join(dir, 'town.png'), png);
    const adv = adventure(CAVE, dir);
    const c = campaign('square', ['a', 'square']);
    c.begun = true;
    upsertCharacter(c, { name: '留守', room: 'a' });
    upsertCharacter(c, { name: '先行甲', room: 'square' });
    upsertCharacter(c, { name: '先行乙', room: 'square' });
    c.exploration = { privateRooms: ['square'] };
    const out = await renderBookMap(c, adv, join(dir, 'cross-site.png'));
    expect(out).toMatch(/cross-site\.jpg$/);
    const meta = await sharp!(out).metadata();
    expect([meta.width, meta.height]).toEqual([180, 180]);
  });
});
