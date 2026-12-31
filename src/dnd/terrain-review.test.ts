import { describe, expect, it } from 'vitest';
import { adventureFromDungeon, roomGraph } from './adventure.ts';
import { ensureBattleMap, mapOf, moveOnGrid, setBattleMap, setPositions } from './battlefield.ts';
import { createCampaign, startInitiative, upsertCharacter } from './campaign.ts';
import { findRoom } from './dungeon.ts';
import { SUNKEN_BELL } from './dungeons/sunken-bell.ts';
import { mapCaption } from './map-view.ts';
import { areaAt, blocksMove, parseBattleMap, terrainLine, wallBetweenFootprints } from './terrain.ts';
import { runInitiative } from '../plugins/dnd/tools/initiative.ts';
import { runPosition } from '../plugins/dnd/tools/position.ts';
import type { ToolKit } from '../plugins/dnd/tools/shared.ts';

const art = { image: 'room.webp', left: 10, top: 20, cell: 40 };
const base = { width: 6, height: 4, art, areas: [{ kind: 'door', name: '东门', x: 5, y: 1 }] };
const draft = { ...base, review: 'draft' };
const hint = /草稿.*dnd_position terrain.*x\/y/;

function arena(input: unknown = draft) {
  const adv = adventureFromDungeon(structuredClone(SUNKEN_BELL));
  const c = createCampaign('test:review', adv);
  const room = c.currentRoom;
  const authored = parseBattleMap(input);
  findRoom(roomGraph(adv), room)!.battlemap = authored;
  upsertCharacter(c, { name: '甲', maxHp: 20, flySpeed: 60 });
  upsertCharacter(c, { name: '狼', kind: 'monster', room, maxHp: 10 });
  const kit = {
    deps: {}, sendersOf: () => [], service: { roller: () => 10, globalEffects: () => ({}) },
    mutate: (_: unknown, fn: (campaign: typeof c, adventure: typeof adv) => string) => fn(c, adv),
  } as unknown as ToolKit;
  const position = (args: Record<string, unknown>) => runPosition(kit, args, {});
  const set = (args: Record<string, unknown>) => position({ action: 'set', ...args });
  const start = () => runInitiative(kit, { action: 'start', participants: ['甲', '狼'] }, {});
  return { c, adv, room, authored, start, position, set };
}

describe('场地图验收与摆位', () => {
  it('旧模组不补字段；拒绝错误的验收值和非 difficult 的 surface', () => {
    expect(parseBattleMap(base)).toEqual(base);
    for (const review of ['draft', 'verified']) expect(parseBattleMap({ ...base, review }).review).toBe(review);
    for (const review of [null, false, 'approved']) expect(() => parseBattleMap({ ...base, review })).toThrow(/review/);
    for (const [kind, surface] of [['door', 'pit'], ['wall', 'deep'], ['difficult', 'sand'], ['difficult', null]]) {
      expect(() => parseBattleMap({ ...base, areas: [{ kind, surface, x: 0, y: 0 }] })).toThrow(/surface/);
    }
  });

  it('开战可读草稿，未开战 set 提示先攻；允许逐一指定坐标，不退回无边界空地', async () => {
    const { c, room, start, set } = arena();
    await expect(set({ name: '甲', near: '东门' })).rejects.toThrow(/dnd_initiative start.*草稿/);
    expect(c.initiative).toBeUndefined();
    const result = start();
    expect(result).toMatch(hint);
    expect(result).not.toMatch(/推荐直接传|near=|formation=/);
    expect(mapOf(c, room)?.review).toBe('draft');
    expect(await set({ name: '甲', x: 2, y: 1 })).toMatch(hint);
    await expect(set({ name: '甲', x: 6, y: 1 })).rejects.toThrow(/站不上去.*草稿/);
    expect(moveOnGrid(c, '甲', { x: 3, y: 1 }).feet).toBe(5);
  });

  it.each([
    { formation: { front: ['甲'] } }, { formation: { enemies: { back: ['狼'] } } },
    { formation: { auto_rest: true } }, { placements: [{ name: '甲', rank: 'front' }] },
    { name: '甲', near: '东门' }, { placements: [{ name: '甲', x: 0, y: 0 }, { name: '狼', near: '甲' }] },
  ])('绕过开战导入、同投影旧缓存也不能自动摆位，批量失败回滚：%j', async args => {
    const { c, room, set } = arena();
    startInitiative(c, () => 10);
    c.battlemaps = { [room]: parseBattleMap({ ...base, areas: [] }) };
    await expect(set(args)).rejects.toThrow(hint);
    expect(c.initiative!.positions).toBeUndefined();
  });

  it('未进先攻的异房增援也要检查；不限制同场其他房间', async () => {
    const { c, adv, room, set, start } = arena(base);
    start();
    const other = roomGraph(adv).rooms.find(r => r.id !== room)!;
    other.battlemap = parseBattleMap({ ...draft, art: undefined });
    upsertCharacter(c, { name: '援军', kind: 'monster', maxHp: 10, room: other.id });
    await expect(set({ formation: { enemies: { front: ['援军'] } } })).rejects.toThrow(hint);
    await set({ name: '甲', near: '东门' });
    expect(c.initiative!.positions!.甲).toMatchObject({ x: 5, y: 1 });
  });

  it('无 art 的草稿也限制坐标和自动摆位，模组验收后用新图', async () => {
    const { c, room, authored, set } = arena({ ...draft, art: undefined });
    startInitiative(c, () => 10);
    await expect(set({ formation: { auto_rest: true } })).rejects.toThrow(hint);
    await expect(set({ name: '甲', x: 8, y: 2 })).rejects.toThrow(/站不上去/);
    authored.review = 'verified';
    await set({ name: '甲', near: '东门' });
    expect(mapOf(c, room)?.review).toBe('verified');
  });

  it('同源同原点的粗稿减一行后，旧尺寸缓存保留但不能绕过草稿限制', async () => {
    const { c, room, set, position } = arena({ ...draft, width: 24, height: 20 });
    startInitiative(c, () => 10);
    const old = parseBattleMap({ ...base, width: 24, height: 21, ceiling: 15 });
    c.battlemaps = { [room]: structuredClone(old) };
    await expect(set({ formation: { front: ['甲'] } })).rejects.toThrow(hint);
    expect(mapOf(c, room)).toEqual({ ...old, review: 'draft' });
    await position({ action: 'terrain', width: 24, height: 21, areas: base.areas });
    await set({ name: '甲', near: '东门' });
    expect(mapOf(c, room)!.height).toBe(21);
    await position({ action: 'clear_terrain' });
    await expect(set({ name: '甲', x: 1, y: 20 })).rejects.toThrow(/站不上去/);
  });

  it('同尺寸粗稿升级为严格草稿时先更新边界，再校验显式坐标', async () => {
    const { c, room, set } = arena({ ...draft, art: { ...art, strictShade: true, shade: [[5, 1, 1, 1]] } });
    startInitiative(c, () => 10);
    c.battlemaps = { [room]: parseBattleMap(base) };
    await expect(set({ name: '甲', x: 5, y: 1, z: 15 })).rejects.toThrow(/屋外.*草稿/);
    await expect(set({ name: '甲', near: '东门' })).rejects.toThrow(hint);
    expect(await set({ name: '甲', x: 1, y: 1 })).toMatch(hint);
  });

  it('仅明确登记的同构旧网格自动纠偏；重复细分的历史坐标隔离为草稿', () => {
    const { c, room } = arena();
    const update = parseBattleMap({ ...base, review: 'verified', art: { ...art, strictShade: true,
      cell: 40.3, top: 17, previous: [10,20,40] } });
    c.battlemaps = { [room]: parseBattleMap(base) };
    expect(ensureBattleMap(c,room,update)?.art?.top).toBe(17);
    expect(mapOf(c,room)?.review).toBe('verified');
    const different = parseBattleMap({ ...base, art: { ...art, top: 21 } });
    c.battlemaps[room] = structuredClone(different);
    expect(ensureBattleMap(c,room,update)).toEqual(different);
    const badScale = parseBattleMap({ ...base, art: { ...art, cell: 20 } });
    c.battlemaps[room] = structuredClone(badScale);
    update.art!.previous = [10,20,20];
    expect(ensureBattleMap(c,room,update)).toEqual({ ...badScale, review: 'draft' });
    expect(() => parseBattleMap({ ...base, art: { ...art, previous: [1, 2] } })).toThrow(/previous/);
  });

  it('同尺寸手绘不被下次同步覆盖，clear 恢复草稿限制；无底图或不同投影的手绘图沿用', async () => {
    const { c, room, authored, start, position, set } = arena();
    start();
    await position({ action: 'terrain', width: 6, height: 4, areas: [{ kind: 'door', name: '北门', x: 0, y: 0 }] });
    await set({ name: '甲', near: '北门' });
    expect(c.initiative!.positions!.甲).toMatchObject({ x: 0, y: 0 });
    expect(await position({ action: 'clear_terrain' })).toMatch(hint);
    await expect(set({ formation: { front: ['甲'] } })).rejects.toThrow(hint);
    expect(authored).toEqual(draft);
    for (const customArt of [undefined, { ...art, top: 21 }, { ...art, image: 'other.webp' }]) {
      const custom = parseBattleMap({ ...base, art: customArt });
      c.battlemaps![room] = structuredClone(custom);
      await set({ name: '甲', near: '东门' });
      expect(mapOf(c, room)).toEqual(custom);
    }
  });

  it('旧 strictShade 首次验收只补地表，已移除的衣柜不重生、手绘不覆盖', async () => {
    const slime = { kind: 'difficult', surface: 'slime', x: 2, y: 1 };
    const cabinet = { kind: 'object', name: '衣柜', x: 3, y: 1 };
    const strict = { ...base, art: { ...art, strictShade: true, shade: [[0, 0, 1, 1]] } };
    const { c, room, authored, start, set, position } = arena({ ...strict, review: 'verified', areas: [...base.areas, slime, cabinet] });
    c.battlemaps = { [room]: parseBattleMap({ ...strict, ceiling: 20 }) };
    start();
    const map = mapOf(c, room)!;
    expect(map.review).toBe('verified');
    expect(map.ceiling).toBe(20);
    expect(map.areas).toContainEqual(slime);
    expect(map.areas).not.toContainEqual(cabinet);
    map.areas = map.areas.filter(a => !a.surface);
    ensureBattleMap(c, room, authored);
    expect(map.areas).toEqual(base.areas);
    await position({ action: 'terrain', width: 6, height: 4, areas: [] });
    await expect(set({ name: '甲', x: 0, y: 0 })).rejects.toThrow(/站不上去/);
    expect(mapOf(c, room)!.areas).toEqual([]);
  });

  it('带 strictShade 的草稿验收后替换新遮罩和地形，且旧普通 difficult 升级为 surface 不被压在下面', () => {
    const oldDraft = parseBattleMap({
      ...base, review: 'draft',
      art: { ...art, strictShade: true, shade: [[0, 0, 1, 1]] },
      areas: [{ kind: 'door', name: '旧门', x: 5, y: 1 }],
    });
    const verified = parseBattleMap({
      ...base, review: 'verified',
      art: { ...art, strictShade: true, shade: [[0, 0, 2, 1]] },
      areas: [
        { kind: 'door', name: '新东门', x: 5, y: 1 },
        { kind: 'object', name: '祭坛', x: 3, y: 2 },
      ],
    });
    const { c, room } = arena(verified);
    c.battlemaps = { [room]: structuredClone(oldDraft) };
    const synced = ensureBattleMap(c, room, verified)!;
    expect(synced.review).toBe('verified');
    expect(synced.art?.shade).toEqual([[0, 0, 2, 1]]);
    expect(synced.areas).toEqual(verified.areas);

    // 旧无 review 的 strictShade 缓存：同名/同位普通 difficult 就地升级，大块普通 difficult 内的局部 surface 置于其上且保留门在最顶层。
    const legacy = parseBattleMap({
      ...base,
      art: { ...art, strictShade: true, shade: [[0, 0, 1, 1]] },
      areas: [
        { kind: 'difficult', x: 1, y: 1 },
        { kind: 'difficult', x: 2, y: 1, w: 3, h: 2 },
        { kind: 'door', name: '东门', x: 4, y: 1 },
      ],
    });
    const upgraded = parseBattleMap({
      ...base, review: 'verified',
      art: { ...art, strictShade: true, shade: [[0, 0, 1, 1]] },
      areas: [
        { kind: 'difficult', surface: 'slime', x: 1, y: 1 },
        { kind: 'difficult', surface: 'pit', x: 3, y: 1, w: 2, h: 1 },
        { kind: 'object', name: '已移除箱子', x: 1, y: 3 },
        { kind: 'door', name: '东门', x: 4, y: 1 },
      ],
    });
    c.battlemaps = { [room]: legacy };
    const merged = ensureBattleMap(c, room, upgraded)!;
    expect(merged.review).toBe('verified');
    expect(areaAt(merged, { x: 1, y: 1 })?.surface).toBe('slime');
    expect(areaAt(merged, { x: 3, y: 1 })?.surface).toBe('pit');
    expect(areaAt(merged, { x: 2, y: 1 })?.kind).toBe('difficult');
    expect(areaAt(merged, { x: 2, y: 1 })?.surface).toBeUndefined();
    expect(areaAt(merged, { x: 4, y: 1 })?.kind).toBe('door');
    expect(merged.areas.some(a => a.name === '已移除箱子')).toBe(false);
  });
});

describe('显式地表', () => {
  it.each([['shallow', '浅水'], ['deep', '深水'], ['slime', '灰黏液'], ['pit', '坑'], ['lava', '熔岩']])('%s 不挡视线，高飞可越，只有水和灰黏液可走', async (surface, label) => {
    const { c, adv, room, start, position } = arena(base);
    start();
    const line = await position({ action: 'terrain', width: 3, height: 1, areas: [{ kind: 'difficult', surface, name: '地带', x: 1, y: 0 }] });
    const map = mapOf(c, room)!;
    expect(line).toContain(label);
    expect(mapCaption(c, adv, 'battle')).toContain(label);
    const from = { x: 0, y: 0 }, at = { x: 1, y: 0 }, to = { x: 2, y: 0 };
    expect(wallBetweenFootprints(map, from, 1, to, 1)).toBeUndefined();
    expect(blocksMove(map, at, true)).toBe(false);
    setPositions(c, [{ name: '甲', ...from }]);
    if (surface === 'pit' || surface === 'lava') {
      expect(terrainLine(map)).toMatch(/禁行|不可步行/);
      expect(() => moveOnGrid(c, '甲', at)).toThrow(/站不上去/);
      expect(() => moveOnGrid(c, '甲', to)).toThrow(/走不到/);
    } else {
      expect(moveOnGrid(c, '甲', at).feet).toBe(10);
      setPositions(c, [{ name: '甲', ...at }]);
    }
    setPositions(c, [{ name: '甲', ...from, z: 15 }]);
    expect(moveOnGrid(c, '甲', to).feet).toBe(10);
  });

  it.each(['shallow', 'deep', 'slime', 'pit', 'lava'])('阵型和 near 不踏 %s，唯一可用的普通难行格仍可站', surface => {
    const { c, room } = arena();
    startInitiative(c, () => 10);
    const { map } = setBattleMap(c, room, { width: 3, height: 1, areas: [
      { kind: 'difficult', surface, x: 0, y: 0, w: 2, name: '池' }, { kind: 'difficult', x: 2, y: 0 },
    ] });
    setPositions(c, [{ name: '甲', near: '池' }]);
    expect(c.initiative!.positions!.甲!.x).toBe(2);
    setPositions(c, [], { front: ['甲'] });
    expect(c.initiative!.positions!.甲!.x).toBe(2);
    expect(areaAt(map, { x: 2, y: 0 })?.kind).toBe('difficult');
  });

  it('大型占地边角沾水也要避开，没干地时不得回退到水里', () => {
    const { c, room } = arena();
    upsertCharacter(c, { name: '巨兽', maxHp: 20, size: 'large' });
    startInitiative(c, () => 10);
    const paint = (x: number) => setBattleMap(c, room, { width: 3, height: 2, areas: [
      { kind: 'door', name: '门', x: 0, y: 0 }, { kind: 'difficult', x, y: 1, surface: 'deep' },
    ] });
    paint(0);
    setPositions(c, [{ name: '巨兽', near: '门' }]);
    expect(c.initiative!.positions!.巨兽!.x).toBe(1);
    setPositions(c, [{ name: '巨兽', rank: 'mid' }]);
    expect(c.initiative!.positions!.巨兽!.x).toBe(1);
    paint(1);
    expect(() => setPositions(c, [{ name: '巨兽', near: '门' }])).toThrow(/空格/);
    expect(() => setPositions(c, [], { back: ['巨兽'] })).toThrow(/空地/);
  });

  it('六边形只看最上层地表；覆盖在灰黏液上的门允许自动摆位', () => {
    const { c, room } = arena();
    startInitiative(c, () => 10);
    setBattleMap(c, room, { grid: 'hex', width: 3, height: 2, areas: [
      { kind: 'difficult', name: '泥塘', surface: 'slime', x: 0, y: 0, w: 3, h: 2 },
      { kind: 'door', x: 1, y: 1 },
    ] });
    setPositions(c, [{ name: '甲', near: '泥塘' }]);
    expect(c.initiative!.positions!.甲).toMatchObject({ x: 1, y: 1 });
    setPositions(c, [], { front: ['甲'] });
    expect(c.initiative!.positions!.甲).toMatchObject({ x: 1, y: 1 });
  });
});
