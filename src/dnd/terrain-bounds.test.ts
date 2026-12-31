import { describe, expect, it, vi } from 'vitest';
import { adventureFromDungeon, roomGraph } from './adventure.ts';
import { mapOf, mountOnGrid, moveOnGrid, setBattleMap, setPositions } from './battlefield.ts';
import { createCampaign, startInitiative, upsertCharacter } from './campaign.ts';
import { releaseObstacles, resetDevices } from './devices.ts';
import { findRoom } from './dungeon.ts';
import { SUNKEN_BELL } from './dungeons/sunken-bell.ts';
import { blocksMove, parseBattleMap } from './terrain.ts';
import { exitsLine } from './text-map.ts';
import { runPosition } from '../plugins/dnd/tools/position.ts';
import type { ToolKit } from '../plugins/dnd/tools/shared.ts';

const art = { image: 'room.webp', left: 10, top: 20, cell: 40 };
const strict = {
  width: 5, height: 5, areas: [{ kind: 'door', x: 2, y: 0, name: '北门' }],
  art: { ...art, strictShade: true, shade: [[3, 0, 2, 2]] },
};

function arena() {
  const adv = adventureFromDungeon(structuredClone(SUNKEN_BELL));
  const c = createCampaign('test:bounds', adv);
  const room = c.currentRoom;
  upsertCharacter(c, { name: '甲', maxHp: 20 });
  upsertCharacter(c, { name: '乙', maxHp: 20, size: 'large' });
  startInitiative(c, () => 10);
  setBattleMap(c, room, strict);
  return { c, room, adv };
}

describe('精确底图边界', () => {
  it('同尺寸补地形不能用门、难行区或飞行重新打开室外；普通底图仍可开门', () => {
    const { c, room } = arena();
    const overlays = [{ kind: 'door', x: 3, y: 0 }, { kind: 'difficult', x: 3, y: 1 }];
    const { map } = setBattleMap(c, room, { width: 5, height: 5, areas: overlays });
    expect(blocksMove(map, { x: 3, y: 0 }, true)).toBe(true);
    expect(blocksMove(map, { x: 3, y: 1 })).toBe(true);
    const normal = parseBattleMap({ ...strict, areas: overlays, art: { ...art, shade: strict.art.shade } });
    expect(blocksMove(normal, { x: 3, y: 0 })).toBe(false);
  });

  it('旧缓存经 position set 更新，保留叠加地形和层高；不替换手绘或不同投影', async () => {
    const { c, room, adv } = arena();
    const authored = parseBattleMap(strict);
    findRoom(roomGraph(adv), room)!.battlemap = authored;
    const onBattlePlacement = vi.fn(async () => false);
    const kit = {
      deps: { onBattlePlacement }, recordOf: () => ({}),
      mutate: (_: unknown, fn: (campaign: typeof c, adventure: typeof adv) => string) => fn(c, adv),
    } as unknown as ToolKit;
    const call = (args: Record<string, unknown>) => runPosition(kit, args, {} as never);
    const rock = { kind: 'object', x: 1, y: 1, name: '石柱' };
    setBattleMap(c, room, { width: 5, height: 5, art, ceiling: 20, areas: [rock] });
    setPositions(c, [{ name: '乙', x: 3, y: 0 }]);
    await expect(call({ action: 'set', name: '甲', x: 3, y: 0 })).rejects.toThrow(/站不上去/);
    expect(await call({ action: 'set', name: '甲', near: '北门' })).toContain('乙(3,0)');
    expect(c.initiative!.positions!.甲).toMatchObject({ x: 2, y: 0 });
    expect(onBattlePlacement).not.toHaveBeenCalled();
    await call({ action: 'set', name: '乙', x: 2, y: 2 });
    expect(onBattlePlacement).toHaveBeenCalledOnce();
    expect(mapOf(c, room)!.areas).toContainEqual(rock);
    expect(mapOf(c, room)!.ceiling).toBe(20);
    expect(authored.areas).toHaveLength(1);
    await call({ action: 'terrain', width: 5, height: 5, areas: [] });
    await call({ action: 'show' });
    expect(mapOf(c, room)!.areas).toEqual([]);
    for (const other of [{ ...art, top: 21 }, undefined]) {
      c.battlemaps![room] = parseBattleMap({ width: 5, height: 5, art: other });
      await call({ action: 'set', name: '甲', x: 3, y: 0 });
      expect(mapOf(c, room)!.art).toEqual(other);
    }
  });

  it('多格骑手即使与坐骑有交集也不得伸出边界，批量失败不留下半套站位', () => {
    const { c } = arena();
    setPositions(c, [{ name: '甲', x: 2, y: 0 }, { name: '乙', x: 0, y: 0 }]);
    const before = structuredClone(c.initiative!.positions);
    expect(() => setPositions(c, [{ name: '乙', mount: '甲', x: 2, y: 0 }])).toThrow(/站不上去/);
    expect(() => mountOnGrid(c, '乙', '甲')).toThrow(/站不上去/);
    expect(c.initiative!.positions).toEqual(before);
  });

  it('拖带对象无合法落脚点时不把人挤出边界，也不提前扣费或挪动', () => {
    const { c, room } = arena();
    setBattleMap(c, room, { width: 3, height: 2, art: { ...art, strictShade: true, shade: [[2, 1, 1, 1]] } });
    setPositions(c, [{ name: '甲', x: 2, y: 0 }, { name: '乙', x: 0, y: 0 }]);
    const before = structuredClone(c.initiative!.positions);
    expect(() => moveOnGrid(c, '甲', { x: 1, y: 0, drag: '乙', dash: true })).toThrow(/拖带落点/);
    expect(c.initiative!.positions).toEqual(before);
    expect(c.initiative!.dashed ?? []).not.toContain('甲');
  });

  it('挤压不能把占地伸出房间；自动走、瞬移也选合法格', () => {
    const { c } = arena();
    setPositions(c, [{ name: '乙', x: 1, y: 2 }]);
    for (const teleport of [false, true]) {
      expect(() => moveOnGrid(c, '乙', { x: 2, y: 0, squeeze: true, teleport })).toThrow(/屋外|边界/);
      const { to } = moveOnGrid(c, '乙', { to: '北门', squeeze: true, teleport, reaction: true });
      expect(to.x).toBeLessThan(2);
    }
  });

  it('拖带身后被队友占格时改落紧邻空位，绝不隔墙或远跳；高飞拖带可悬停在地面障碍上', () => {
    const { c, room } = arena();
    upsertCharacter(c, { name: '丙', maxHp: 20 });
    upsertCharacter(c, { name: '俘虏', kind: 'monster', room, maxHp: 10 });
    // 穿过队友丙时，身后格 (1,0) 已被丙占据，俘虏改落紧邻 (2,0) 的空地而非与丙重叠。
    setBattleMap(c, room, { width: 4, height: 2, areas: [] });
    setPositions(c, [{ name: '甲', x: 0, y: 0 }, { name: '丙', x: 1, y: 0 }, { name: '俘虏', x: 0, y: 1 }]);
    const moved = moveOnGrid(c, '甲', { x: 2, y: 0, drag: '俘虏', dash: true });
    expect(moved.dragged?.to).not.toMatchObject({ x: 1, y: 0 });
    expect(Math.max(Math.abs(moved.dragged!.to.x - 2), Math.abs(moved.dragged!.to.y - 0))).toBe(1);

    // 墙后有空地也不能把拖带对象穿墙放过去或放到超过 5 尺处。
    setBattleMap(c, room, { width: 5, height: 1, areas: [{ kind: 'wall', x: 3, y: 0 }] });
    setPositions(c, [{ name: '甲', x: 0, y: 0 }, { name: '丙', x: 1, y: 0 }, { name: '俘虏', x: 0, y: 0, z: 5 }]);
    // (2,0) 左侧被丙占、右侧被墙阻挡，墙另一侧 (4,0) 既隔墙又超过 5 尺。
    expect(() => moveOnGrid(c, '甲', { x: 2, y: 0, drag: '俘虏', dash: true })).toThrow(/拖带落点/);

    // 高飞拖带（z=15）可让被拖对象落到地面障碍/深坑上方，仍受墙体阻挡。
    c.characters.find(ch => ch.name === '甲')!.flySpeed = 60;
    setBattleMap(c, room, { width: 4, height: 1, areas: [
      { kind: 'object', name: '矮墙', x: 2, y: 0 },
      { kind: 'difficult', surface: 'pit', x: 3, y: 0 },
    ] });
    setPositions(c, [{ name: '甲', x: 0, y: 0, z: 15 }, { name: '丙', x: 1, y: 0, z: 15 }, { name: '俘虏', x: 0, y: 0, z: 20 }]);
    const flew = moveOnGrid(c, '甲', { x: 2, y: 0, z: 15, drag: '俘虏', dash: true });
    expect(flew.dragged?.to).toMatchObject({ x: 3, y: 0, z: 15 });
  });

  it('战前 terrain 保留普通书图底图，且倒地/死亡的旧越界棋子不阻断发图', async () => {
    const adv = adventureFromDungeon(structuredClone(SUNKEN_BELL));
    const c = createCampaign('test:pos-fixes', adv);
    const room = c.currentRoom;
    findRoom(roomGraph(adv), room)!.battlemap = parseBattleMap({ width: 5, height: 5, art, areas: [] });
    const onBattlePlacement = vi.fn(async () => false);
    const kit = {
      deps: { onBattlePlacement }, recordOf: () => ({}),
      mutate: (_: unknown, fn: (campaign: typeof c, adventure: typeof adv) => string) => fn(c, adv),
    } as unknown as ToolKit;
    const call = (args: Record<string, unknown>) => runPosition(kit, args, {} as never);
    // 战前尚无缓存时直接调用 terrain，应先种入普通书图 art 再叠加手绘地形。
    await call({ action: 'terrain', width: 5, height: 5, areas: [{ kind: 'object', name: '桌', x: 1, y: 1 }] });
    expect(mapOf(c, room)?.art).toEqual(art);
    expect(mapOf(c, room)?.handDrawn).toBe(true);

    // 死亡棋子残留在 strictShade 屋外格时，不阻止其他存活单位触发发图。
    upsertCharacter(c, { name: '甲', maxHp: 20 });
    upsertCharacter(c, { name: '倒地怪', kind: 'monster', room, maxHp: 10 });
    startInitiative(c, () => 10);
    findRoom(roomGraph(adv), room)!.battlemap = parseBattleMap(strict);
    c.battlemaps![room] = parseBattleMap(strict);
    c.initiative!.positions = { 倒地怪: { x: 4, y: 0, room } };
    const dead = c.characters.find(ch => ch.name === '倒地怪')!;
    dead.hp = 0;
    dead.conditions.push('死亡');
    onBattlePlacement.mockClear();
    const out = await call({ action: 'set', name: '甲', x: 1, y: 1 });
    expect(out).not.toContain('旧站位超出房间边界');
    expect(onBattlePlacement).toHaveBeenCalledOnce();
  });

  it('未探索带编号房间在出口标签含去编号房名时不泄名', () => {
    const adv = adventureFromDungeon(structuredClone(SUNKEN_BELL));
    const rooms = roomGraph(adv).rooms;
    const first = rooms[0]!;
    const second = rooms[1]!;
    second.name = '68. 密室';
    first.exits = [{ to: second.id, label: '通往密室' }];
    const c = createCampaign('test:exits-line', adv);
    expect(exitsLine(c, adv)).toBe('🚪 能去：未探索的通道');
    first.exits = [{ to: second.id, label: '通往密室', requires: 'missing_flag' }];
    expect(exitsLine(c, adv)).toBe('🚪 能去：未探索的通道[过不去]');
  });

  it('多矩形同名障碍全部移除并在机关复位时全部恢复', () => {
    const adv = adventureFromDungeon(structuredClone(SUNKEN_BELL));
    const room = roomGraph(adv).rooms[0]!;
    const a1 = { kind: 'object' as const, name: '双扇石门', x: 1, y: 0, w: 1, h: 1 };
    const a2 = { kind: 'object' as const, name: '双扇石门', x: 2, y: 0, w: 2, h: 1 };
    const keep = { kind: 'object' as const, name: '立柱', x: 0, y: 2 };
    room.battlemap = parseBattleMap({ width: 5, height: 4, art, areas: [a1, a2, keep] });
    room.board = {
      title: '大厅',
      objects: [{ point: 'p', encounter: 'enc', obstacle: '双扇石门' }],
      counter: { label: '计数', finish: 'fin', flag: 'done', closed: '关', opened: '开' },
    };
    const c = createCampaign('test:multi-obstacle', adv);
    c.battlemaps = { [room.id]: structuredClone(room.battlemap) };
    c.flags.push('done');
    releaseObstacles(c, room);
    expect(c.battlemaps[room.id]!.areas.filter(a => a.name === '双扇石门')).toEqual([]);
    expect(c.battlemaps[room.id]!.areas).toContainEqual(keep);
    c.flags = [];
    resetDevices(c, room);
    expect(c.battlemaps[room.id]!.areas.filter(a => a.name === '双扇石门')).toHaveLength(2);
  });
});
