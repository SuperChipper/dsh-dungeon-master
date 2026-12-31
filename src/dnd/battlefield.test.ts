import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import type { Roller } from './dice.ts';
import { AdventureLibrary, adventureFromDungeon } from './adventure.ts';
import { CampaignStore, applyDamage, changeCondition, checkAllAirborneCrashes, createCampaign, findCharacter, nextTurn, startInitiative, summarize, upsertCharacter } from './campaign.ts';
import { SUNKEN_BELL } from './dungeons/sunken-bell.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { combatTurnPrompt, registerDndTools, srdMonsterInput } from '../plugins/dnd/dnd-tools.ts';
import { areaReport, attackRangeNote, battleGridLines, battleLines, cellOf, dismountOnGrid, distanceFeet, distancesFrom, mountOf, mountOnGrid, moveOnGrid, moveResultText, ridersOf, setBattleMap, setPositions, turnPositionNote, unplaced } from './battlefield.ts';

const BELL = adventureFromDungeon(SUNKEN_BELL);
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function arena() {
  const c = createCampaign('group:abc', BELL);
  upsertCharacter(c, { name: '刻德温', maxHp: 25, ac: 20 });
  upsertCharacter(c, { name: 'Kriv', maxHp: 20, ac: 16 });
  upsertCharacter(c, { name: '狼', kind: 'monster', maxHp: 18, room: c.currentRoom, speed: 40 });
  upsertCharacter(c, { name: '大地精', kind: 'monster', maxHp: 11, room: c.currentRoom });
  startInitiative(c, () => 10);
  return c;
}

function ch(c: ReturnType<typeof arena>, name: string) {
  return findCharacter(c, name)!;
}

describe('距离', () => {
  it('一格 5 尺，斜走也算 5 尺', () => {
    expect(distanceFeet({ x: 0, y: 0 }, { x: 1, y: 1 })).toBe(5);
    expect(distanceFeet({ x: 0, y: 0 }, { x: 3, y: 1 })).toBe(15);
  });
});

describe('范围法术自伤检查', () => {
  it('贴身目标上的球形范围把施法者列入己方，远处施法者不列入', () => {
    const c = arena();
    setPositions(c, [{ name: '刻德温', x: 5, y: 5 }, { name: '狼', x: 5, y: 4 }]);
    const near = areaReport(c, { caster: '刻德温', at: '狼', shape: 'sphere', size: 20 });
    expect(near).toContain('敌方：狼');
    expect(near).toContain('己方：刻德温');
    expect(near).toContain('己方也在范围里');
    setPositions(c, [{ name: '刻德温', x: 0, y: 0 }]);
    expect(areaReport(c, { caster: '刻德温', at: '狼', shape: 'sphere', size: 20 })).toContain('己方：无');
  });

  it('立方按几何位置计入施法者，射线起点仍不含施法者', () => {
    const c = arena();
    setPositions(c, [{ name: '刻德温', x: 5, y: 5 }, { name: '狼', x: 5, y: 4 }]);
    expect(areaReport(c, { caster: '刻德温', x: 4, y: 4, shape: 'cube', size: 10 })).toContain('己方：刻德温');
    const line = areaReport(c, { caster: '刻德温', at: '狼', shape: 'line', size: 30 });
    expect(line).toContain('敌方：狼');
    expect(line).toContain('己方：无');
  });
});

describe('摆位', () => {
  it('坐标要是范围内的整数，填错直接报错而不是存进去', () => {
    const c = arena();
    expect(() => setPositions(c, [{ name: '狼', x: 1.5, y: 0 }])).toThrow(/整数/);
    expect(() => setPositions(c, [{ name: '狼', x: -1, y: 0 }])).toThrow(/整数/);
    expect(() => setPositions(c, [{ name: '不存在', x: 1, y: 1 }])).toThrow(/找不到角色/);
  });

  it('稀疏阵型给手动钉住的队友留间距，窄房间则退让并给提示', () => {
    const neighbors = (spacing: 'compact' | 'normal' | 'spread') => {
      const c = arena();
      setBattleMap(c, c.currentRoom, { width: 14, height: 11, areas: [] });
      const notes = setPositions(c, [
        { name: '刻德温', x: 4, y: 5 }, { name: '狼', x: 11, y: 5 },
      ], { x: 4, y: 5, front: ['刻德温', 'Kriv'], spacing });
      expect(cellOf(c, ch(c, '刻德温'))).toMatchObject({ x: 4, y: 5 });
      expect(notes).toEqual([]);
      return distanceFeet(cellOf(c, ch(c, '刻德温'))!, cellOf(c, ch(c, 'Kriv'))!);
    };
    expect(neighbors('compact')).toBe(5);
    expect(neighbors('normal')).toBeGreaterThanOrEqual(10);
    expect(neighbors('spread')).toBeGreaterThanOrEqual(15);

    const narrow = arena();
    setBattleMap(narrow, narrow.currentRoom, { width: 4, height: 2, areas: [] });
    const notes = setPositions(narrow, [{ name: '狼', x: 3, y: 0 }], {
      x: 0, y: 0, front: ['刻德温', 'Kriv'], spacing: 'spread',
    });
    expect(notes[0]).toContain('低于目标间距 15 尺');
    expect(cellOf(narrow, ch(narrow, '刻德温'))).not.toEqual(cellOf(narrow, ch(narrow, 'Kriv')));
  });

  it('不在战斗中不能摆', () => {
    const c = createCampaign('group:abc', BELL);
    expect(() => setPositions(c, [{ name: 'x', x: 1, y: 1 }])).toThrow(/不在战斗/);
  });

  it('交涉者与敌首领锁在原位，各入场组只在本侧可达格里摆位', () => {
    const c = arena();
    upsertCharacter(c, { name: '接应', maxHp: 18 });
    setBattleMap(c, c.currentRoom, { width: 14, height: 9, areas: [
      { kind: 'wall', x: 6, y: 0, w: 1, h: 9 },
      { kind: 'door', name: '西门', x: 1, y: 2 },
      { kind: 'door', name: '东门', x: 11, y: 2 },
    ] });
    const pinned = [
      { name: '狼', x: 9, y: 5 }, { name: 'Kriv', x: 8, y: 5 }, { name: '大地精', x: 9, y: 6 },
    ];
    const formation = { front: ['刻德温', '接应'], back: ['Kriv'], spacing: 'spread' } as const;
    const place = () => setPositions(c, [
      ...pinned, { name: '刻德温', near: '西门', rank: 'mid' },
      { name: '接应', near: '东门', rank: 'front' },
    ], { ...formation, front: [...formation.front], back: [...formation.back] });
    place();
    for (const { name, x, y } of pinned) expect(cellOf(c, ch(c, name))).toMatchObject({ x, y });
    expect(cellOf(c, ch(c, '刻德温'))!.x).toBeLessThan(6);
    expect(cellOf(c, ch(c, '接应'))!.x).toBeGreaterThan(6);
    const first = structuredClone(c.initiative!.positions);
    place();
    expect(c.initiative!.positions).toEqual(first);
  });

  it('没有足够的可达格时整次摆位回滚，不跨隔墙取空格', () => {
    const c = arena();
    setBattleMap(c, c.currentRoom, { width: 7, height: 3, areas: [{ kind: 'wall', x: 1, y: 0, w: 1, h: 3 }] });
    setPositions(c, [{ name: '狼', x: 3, y: 0 }, { name: '大地精', x: 3, y: 1 }]);
    const first = structuredClone(c.initiative!.positions);
    expect(() => setPositions(c, [
      { name: '狼', x: 0, y: 1 }, { name: '大地精', x: 0, y: 2 },
    ], { x: 0, y: 0, front: ['刻德温', 'Kriv'] })).toThrow(/可达的空格不足/);
    expect(c.initiative!.positions).toEqual(first);
  });

  it('同格提醒但不拦，同一次调用里互换位置不算冲突', () => {
    const c = arena();
    expect(setPositions(c, [{ name: '狼', x: 1, y: 1 }, { name: '大地精', x: 1, y: 1 }])[0]).toMatch(/同一格/);
    setPositions(c, [{ name: '狼', x: 1, y: 1 }, { name: '大地精', x: 2, y: 2 }]);
    expect(setPositions(c, [{ name: '狼', x: 2, y: 2 }, { name: '大地精', x: 1, y: 1 }])).toEqual([]);
  });

  it('换了房间旧坐标作废，算回没摆位', () => {
    const c = arena();
    setPositions(c, [{ name: 'Kriv', x: 1, y: 1 }]);
    expect(cellOf(c, ch(c, 'Kriv'))).toBeDefined();
    ch(c, 'Kriv').room = 'somewhere-else';
    expect(cellOf(c, ch(c, 'Kriv'))).toBeUndefined();
    expect(unplaced(c)).toContain('Kriv');
  });

  it('标记能进站位行，算距离时也列出来', () => {
    const c = arena();
    setPositions(c, [{ name: 'Kriv', x: 0, y: 0 }, { name: '刚铎', x: 4, y: 0, mark: true }]);
    expect(battleLines(c, (id) => id).join('\n')).toContain('标记：刚铎(4,0)');
    expect(distancesFrom(c, 'Kriv')).toContain('刚铎 20 尺');
  });
});

describe('移动和借机', () => {
  function placed() {
    const c = arena();
    setPositions(c, [
      { name: '刻德温', x: 0, y: 0 },
      { name: 'Kriv', x: 5, y: 0 },
      { name: '狼', x: 1, y: 0 },
      { name: '大地精', x: 8, y: 8 },
    ]);
    return c;
  }

  it('走开贴身的敌人会报借机', () => {
    const c = placed();
    const r = moveOnGrid(c, '刻德温', { x: 0, y: 6 });
    expect(r.feet).toBe(30);
    expect(r.provokes).toEqual(['狼']);
    expect(moveResultText(r)).toContain('借机');
  });

  it('还在触及范围内挪动不算借机', () => {
    const c = placed();
    expect(moveOnGrid(c, '刻德温', { x: 0, y: 1 }).provokes).toEqual([]);
  });

  it('路过敌人身边再走远也算离开触及范围', () => {
    const c = placed();
    // Kriv 沿 y=0 往西走，途中贴过 (3,1) 的狼，终点已经走远
    setPositions(c, [{ name: '刻德温', x: 20, y: 20 }, { name: '狼', x: 3, y: 1 }]);
    expect(moveOnGrid(c, 'Kriv', { x: 0, y: 0 }).provokes).toEqual(['狼']);
  });

  it('友军不触发；昏迷、死了的敌人不打借机', () => {
    const c = placed();
    setPositions(c, [{ name: 'Kriv', x: 0, y: 1 }, { name: '狼', x: 20, y: 20 }]);
    expect(moveOnGrid(c, 'Kriv', { x: 0, y: 7 }).provokes).toEqual([]);
    const d = placed();
    changeCondition(d, '狼', '昏迷', true);
    expect(moveOnGrid(d, '刻德温', { x: 0, y: 6 }).provokes).toEqual([]);
    const e = placed();
    applyDamage(e, '狼', 99);
    expect(moveOnGrid(e, '刻德温', { x: 0, y: 6 }).provokes).toEqual([]);
  });

  it('怪物走开 PC 同样算', () => {
    const c = placed();
    expect(moveOnGrid(c, '狼', { x: 6, y: 6 }).provokes).toContain('刻德温');
  });

  it('本回合累计超速只提醒不拦；指针一动就清零；反应移动不计入', () => {
    const c = placed();
    moveOnGrid(c, '大地精', { x: 8, y: 2 });
    const r = moveOnGrid(c, '大地精', { x: 8, y: 0 });
    expect(r.totalFeet).toBe(40);
    expect(moveResultText(r)).toContain('超过速度 30');
    nextTurn(c);
    expect(c.initiative?.moved).toBeUndefined();
    expect(moveOnGrid(c, '狼', { x: 2, y: 2 }).speed).toBe(40);
    const off = moveOnGrid(c, '大地精', { x: 8, y: 1, reaction: true });
    expect(off.totalFeet).toBe(0);
  });

  it('目标格有人就拒绝；尸体不挡路', () => {
    const c = placed();
    expect(() => moveOnGrid(c, 'Kriv', { x: 1, y: 0 })).toThrow(/已经站着 狼/);
    applyDamage(c, '狼', 99);
    expect(moveOnGrid(c, 'Kriv', { x: 1, y: 0 }).feet).toBe(20);
  });

  it('adjacent_to 走到离自己最近的空格，已经贴着就不动', () => {
    const c = placed();
    const r = moveOnGrid(c, 'Kriv', { adjacentTo: '狼' });
    expect(r.to).toMatchObject({ x: 2, y: 0 });
    expect(r.feet).toBe(15);
    expect(moveOnGrid(c, 'Kriv', { adjacentTo: '狼' }).feet).toBe(0);
  });

  it('没摆位不能 move，免得从不存在的起点算距离', () => {
    const c = arena();
    expect(() => moveOnGrid(c, '狼', { x: 1, y: 1 })).toThrow(/没摆位/);
  });

  it('倒地、擒抱移动时提醒', () => {
    const c = placed();
    changeCondition(c, '刻德温', '倒地', true);
    expect(moveResultText(moveOnGrid(c, '刻德温', { x: 0, y: 1 }))).toContain('倒地');
    changeCondition(c, 'Kriv', '擒抱', true);
    expect(moveResultText(moveOnGrid(c, 'Kriv', { x: 5, y: 1 }))).toContain('速度应为 0');
  });
});

describe('攻击对照站位', () => {
  function placed() {
    const c = arena();
    setPositions(c, [
      { name: '刻德温', x: 0, y: 0 },
      { name: 'Kriv', x: 0, y: 6 },
      { name: '狼', x: 1, y: 0 },
      { name: '大地精', x: 0, y: 3 },
    ]);
    return c;
  }
  const sword = { name: '长剑', damage: '1d8' };
  const bow = { name: '长弓', damage: '1d8' };

  it('近战武器够不到要提醒，够得到只报距离', () => {
    const c = placed();
    expect(attackRangeNote(c, ch(c, '刻德温'), ch(c, '狼'), { weapon: sword })).toBe('【站位】距离 5 尺');
    expect(attackRangeNote(c, ch(c, '刻德温'), ch(c, '大地精'), { weapon: sword })).toContain('够不到');
  });

  it('借机发生在对方走之前，reaction 不查够不够得着', () => {
    const c = placed();
    expect(attackRangeNote(c, ch(c, '刻德温'), ch(c, '大地精'), { weapon: sword, reaction: true })).toBe('【站位】距离 15 尺');
  });

  it('投掷和触及武器按备注放宽', () => {
    const c = placed();
    expect(attackRangeNote(c, ch(c, '刻德温'), ch(c, '大地精'), { weapon: { ...sword, name: '标枪', notes: '投掷 30/120' } })).not.toContain('够不到');
    setPositions(c, [{ name: '大地精', x: 0, y: 2 }]);
    expect(attackRangeNote(c, ch(c, '刻德温'), ch(c, '大地精'), { weapon: { ...sword, name: '长戟', notes: '触及' } })).not.toContain('够不到');
  });

  it('贴身射箭提醒劣势；已经带劣势、对方昏迷、远处没人都不提醒', () => {
    const c = placed();
    expect(attackRangeNote(c, ch(c, '刻德温'), ch(c, '大地精'), { weapon: bow })).toContain('该劣势');
    expect(attackRangeNote(c, ch(c, '刻德温'), ch(c, '大地精'), { weapon: bow, advantage: 'disadvantage' })).not.toContain('该劣势');
    expect(attackRangeNote(c, ch(c, 'Kriv'), ch(c, '狼'), { weapon: bow })).not.toContain('该劣势');
    changeCondition(c, '狼', '昏迷', true);
    expect(attackRangeNote(c, ch(c, '刻德温'), ch(c, '大地精'), { weapon: bow })).not.toContain('该劣势');
  });

  it('怪物和法术分不清近战远程：只说如果是近战', () => {
    const c = placed();
    expect(attackRangeNote(c, ch(c, '狼'), ch(c, 'Kriv'), {})).toContain('如果是近战');
  });

  it('有人没摆位就不说话，不给错误距离', () => {
    const c = arena();
    expect(attackRangeNote(c, ch(c, '狼'), ch(c, 'Kriv'), {})).toBeUndefined();
  });
});

describe('回合提示和团况', () => {
  it('没摆位的会被点名；摆好后给贴身或最近敌人', () => {
    const c = arena();
    expect(turnPositionNote(c, '刻德温')).toContain('还没摆位');
    setPositions(c, [
      { name: '刻德温', x: 0, y: 0 },
      { name: 'Kriv', x: 0, y: 6 },
      { name: '狼', x: 1, y: 0 },
      { name: '大地精', x: 0, y: 3 },
    ]);
    // 这间还没画场地图：回合提示里一直要，打到一半才有这功能的战斗也能补上
    expect(turnPositionNote(c, '刻德温')).toBe('【站位】刻德温(0,0)，贴身：狼。这间还没有场地图：先 dnd_position terrain 照现有站位把墙、门、门外走廊、障碍画上。');
    setBattleMap(c, c.currentRoom, { width: 10, height: 10 });
    expect(turnPositionNote(c, '刻德温')).toBe('【站位】刻德温(0,0)，贴身：狼。');
    expect(turnPositionNote(c, 'Kriv')).toBe('【站位】Kriv(0,6)，最近的敌人 大地精 15 尺。');
  });

  it('站位进团况：压缩后靠它恢复现场，贴身对子不重复', () => {
    const c = arena();
    setPositions(c, [{ name: '刻德温', x: 0, y: 0 }, { name: '狼', x: 1, y: 0 }]);
    const text = summarize(c, BELL);
    expect(text).toContain('刻德温(0,0)');
    expect(text.match(/贴身：[^\n]*/)?.[0]).toBe('贴身：刻德温-狼');
    expect(text).toContain('未摆位：Kriv、大地精');
  });

  it('战斗结束站位一起清掉，团况不再提', () => {
    const c = arena();
    setPositions(c, [{ name: '刻德温', x: 0, y: 0 }]);
    c.initiative = undefined;
    expect(summarize(c, BELL)).not.toContain('站位');
  });

  it('角色移出先攻表时站位也拿掉', () => {
    const c = arena();
    setPositions(c, [{ name: '狼', x: 3, y: 3 }]);
    applyDamage(c, '狼', 99);
    nextTurn(c);
    expect(c.initiative?.positions?.['狼']).toBeUndefined();
  });

  it('回合提示带上站位一句，没摆位的旧战斗也能被提醒', () => {
    const c = arena();
    expect(combatTurnPrompt(c, '狼')).toContain('【站位】还没摆位');
  });

  it('跨房间战斗不把隔壁的人算进贴身', () => {
    const c = arena();
    ch(c, 'Kriv').room = 'nave';
    setPositions(c, [{ name: 'Kriv', x: 1, y: 0 }, { name: '狼', x: 1, y: 1 }]);
    expect(turnPositionNote(c, 'Kriv')).not.toContain('贴身');
  });
});

describe('SRD 速度', () => {
  it('从 speed.walk 取步行速度', () => {
    expect(srdMonsterInput({ index: 'wolf', speed: { walk: '40 ft.' } }).speed).toBe(40);
    expect(srdMonsterInput({ index: 'x' }).speed).toBeUndefined();
  });
});

describe('dnd_position 工具', () => {
  type Tool = { name: string; execute(args: unknown, exec: { agent?: unknown }): Promise<{ text: string }> };

  function setup(roller: Roller = () => 10) {
    const root = mkdtempSync(join(tmpdir(), 'dnd-position-'));
    const service = new DndService({ store: new CampaignStore(join(root, 'campaigns')), library: new AdventureLibrary(), mapDir: root, roller });
    const key = 'qqbot:app:group:G1';
    service.start(key, 'sunken-bell', false);
    service.store.update(key, (c) => {
      upsertCharacter(c, { name: '卡厄斯', player: 'Chaos', playerId: 'P1', maxHp: 29, abilities: { dex: 20 }, weapons: [{ name: '长剑', damage: '1d8' }] });
      upsertCharacter(c, { name: '地精', kind: 'monster', maxHp: 99, abilities: { dex: 1 }, room: c.currentRoom });
    });
    const record = { sessionKey: key, scope: 'group', peerId: 'G1', recentSenders: [{ id: 'P1', at: Date.now() }] };
    const tools = new Map<string, Tool>();
    const ctx = { get: () => ({ register: (d: Tool) => tools.set(d.name, d) }) };
    registerDndTools(ctx as never, { service, manager: { findByAgent: () => record } as never, logger: logger as never, sendImage: vi.fn() });
    const call = async (name: string, args: Record<string, unknown>) => (await tools.get(name)!.execute(args, { agent: {} })).text;
    return { call, service, key };
  }

  it('摆位、走位、攻击、回合提示串起来，dnd_undo 能退回走位', async () => {
    const { call, service, key } = setup();
    await call('dnd_initiative', { action: 'start' });
    const placedText = await call('dnd_position', { action: 'set', placements: [{ name: '卡厄斯', x: 0, y: 0 }, { name: '地精', x: 4, y: 0 }] });
    expect(placedText).toContain('卡厄斯(0,0)');

    const far = await call('dnd_check', { type: 'attack', character: '卡厄斯', target: '地精', weapon: '长剑', declared_by: 'P1' });
    expect(far).toContain('够不到');

    const moved = await call('dnd_position', { action: 'move', name: '卡厄斯', adjacent_to: '地精', declared_by: 'P1' });
    expect(moved).toContain('走 15 尺');

    const near = await call('dnd_check', { type: 'attack', character: '卡厄斯', target: '地精', weapon: '长剑', declared_by: 'P1' });
    expect(near).toContain('距离 5 尺');
    expect(near).not.toContain('够不到');

    const shown = await call('dnd_position', { action: 'show', from: '卡厄斯' });
    expect(shown).toContain('敌 地精 5 尺');

    const before = service.store.snapshots(key).length;
    await call('dnd_position', { action: 'show' });
    expect(service.store.snapshots(key).length).toBe(before);

    const status = await call('dnd_initiative', { action: 'status' });
    expect(status).toContain('站位｜');

    await call('dnd_undo', { action: 'undo', steps: 2 });
    expect(service.store.load(key)!.initiative!.positions!['卡厄斯']).toMatchObject({ x: 0, y: 0 });
  });

  it('不是他的回合不能走，reaction 可以；玩家本人没发话不能替他走', async () => {
    const { call } = setup();
    await call('dnd_initiative', { action: 'start' });
    await call('dnd_position', { action: 'set', placements: [{ name: '卡厄斯', x: 0, y: 0 }, { name: '地精', x: 4, y: 0 }] });
    await expect(call('dnd_position', { action: 'move', name: '地精', x: 5, y: 0 })).rejects.toThrow(/不能主动行动/);
    expect(await call('dnd_position', { action: 'move', name: '地精', x: 5, y: 0, reaction: true })).toContain('走 5 尺');
    await expect(call('dnd_position', { action: 'move', name: '卡厄斯', x: 1, y: 0 })).rejects.toThrow(/卡厄斯|Chaos/);
  });

  it('dm_override 必须带委托人', async () => {
    const { call } = setup();
    await call('dnd_initiative', { action: 'start' });
    await call('dnd_position', { action: 'set', placements: [{ name: '卡厄斯', x: 0, y: 0 }] });
    await expect(call('dnd_position', { action: 'move', name: '卡厄斯', x: 1, y: 0, dm_override: true })).rejects.toThrow(/declared_by/);
  });

  it('不在战斗中 show 也报错，别让模型以为没有人', async () => {
    const { call } = setup();
    await expect(call('dnd_position', { action: 'show' })).rejects.toThrow(/不在战斗/);
  });

  it('角色卡能设速度，并显示出来', async () => {
    const { call } = setup();
    const text = await call('dnd_character', { action: 'update', name: '卡厄斯', speed: 25 });
    expect(text).toContain('速度 25');
  });

  it('再次进入房间时提醒这是首次进门的剧本', async () => {
    const { call, service, key } = setup();
    const start = service.store.load(key)!.currentRoom;
    const first = await call('dnd_move', { room: 'nave' });
    expect(first).not.toContain('这里来过');
    const back = await call('dnd_move', { room: start });
    expect(back).toContain('这里来过');
  });

  it('secret 检定提示要当场报结果', async () => {
    const { call } = setup();
    const text = await call('dnd_check', { type: 'skill', character: '卡厄斯', skill: '察觉', dc: 10, secret: true, declared_by: 'P1' });
    expect(text).toContain('当场说结果');
  });

  it('formation 前/中/后排自动阵型摆位：只需传前中后排优先级与敌人站位，自动朝敌分层落位且不撞墙不叠格', async () => {
    const { call, service, key } = setup();
    service.store.update(key, (c) => {
      upsertCharacter(c, { name: '丛云', player: 'M1', playerId: 'P1', className: '战士', maxHp: 50, weapons: [{ name: '太刀', damage: '1d8' }] });
      upsertCharacter(c, { name: '恩佐', player: 'E1', playerId: 'P1', className: '吟游诗人', maxHp: 38 });
      upsertCharacter(c, { name: '维斯珀', player: 'V1', playerId: 'P1', className: '法师', maxHp: 32 });
      upsertCharacter(c, { name: '奇塔露', player: 'Q1', playerId: 'P1', className: '邪术师', maxHp: 36 });
      upsertCharacter(c, { name: '蛇人纯血2', kind: 'monster', maxHp: 40, room: c.currentRoom });
      upsertCharacter(c, { name: '蛇人祭司', kind: 'monster', maxHp: 55, room: c.currentRoom });
    });
    await call('dnd_initiative', { action: 'start' });
    await call('dnd_position', {
      action: 'terrain',
      width: 8,
      height: 6,
      areas: [
        { kind: 'wall', x: 0, y: 0, w: 8, h: 1 },
        { kind: 'wall', x: 1, y: 5, w: 7, h: 1 },
        { kind: 'wall', x: 7, y: 1, w: 1, h: 5 },
        { kind: 'outside', name: '门外走廊', x: 0, y: 1, w: 1, h: 4 },
        { kind: 'door', name: '西门', x: 1, y: 2, w: 1, h: 2, to: 'nave' },
      ],
    });
    const out = await call('dnd_position', {
      action: 'set',
      formation: {
        entry: '西门',
        front: ['卡厄斯', '丛云'],
        mid: ['恩佐'],
        back: ['奇塔露'],
        auto_rest: true, // 漏写的法师「维斯珀」自动识别为后排补齐
        enemies: {
          x: 5,
          y: 2,
          front: ['地精', '蛇人纯血2'],
          back: ['蛇人祭司'],
        },
      },
    });
    expect(out).not.toContain('同一格');
    const pos = service.store.load(key)!.initiative!.positions!;
    const partyNames = ['卡厄斯', '丛云', '恩佐', '维斯珀', '奇塔露'];
    for (const n of partyNames) expect(pos[n]).toBeDefined();
    // 验证无任何两人叠格
    const coordSet = new Set(Object.values(pos).map((p) => `${p.x},${p.y}`));
    expect(coordSet.size).toBe(8);

    const enemyCells = [pos['地精']!, pos['蛇人纯血2']!, pos['蛇人祭司']!];
    const distToFoes = (name: string): number =>
      Math.min(...enemyCells.map((e) => Math.max(Math.abs(pos[name]!.x - e.x), Math.abs(pos[name]!.y - e.y)) * 5));

    // 前排比中排更靠近敌群，中排比后排更靠近敌群
    expect(distToFoes('卡厄斯')).toBeLessThan(distToFoes('恩佐'));
    expect(distToFoes('丛云')).toBeLessThan(distToFoes('恩佐'));
    expect(distToFoes('恩佐'), JSON.stringify(pos)).toBeLessThan(distToFoes('奇塔露'));
    expect(distToFoes('恩佐')).toBeLessThan(distToFoes('维斯珀'));
    // 敌方前排（地精/纯血2）比敌方后排（祭司）更靠近西门
    expect(pos['地精']!.x).toBeLessThan(pos['蛇人祭司']!.x);
  });

  it('单人摆位简写只修改指定单位，省略高度时保留已摆高度', async () => {
    const { call, service, key } = setup();
    await call('dnd_initiative', { action: 'start' });
    await call('dnd_position', { action: 'set', placements: [{ name: '卡厄斯', x: 1, y: 1 }, { name: '地精', x: 5, y: 5, z: 15 }] });
    const before = service.store.load(key)!.initiative!.positions!;
    await call('dnd_position', { action: 'set', name: '地精', x: 6, y: 4 });
    const after = service.store.load(key)!.initiative!.positions!;
    expect(after['卡厄斯']).toEqual(before['卡厄斯']);
    expect(after['地精']).toMatchObject({ x: 6, y: 4, z: 15 });
  });
});

describe('长柄大师：进入触及范围也吃借机', () => {
  function reachArena() {
    const c = arena();
    // 刻德温只有备注，没有 reactions：走「从备注认能力」这条路
    ch(c, '刻德温').notes = '4 级专长：长柄大师 Polearm Master，手持长戟（触及 10 尺）';
    setPositions(c, [
      { name: '刻德温', x: 10, y: 10 },
      { name: '狼', x: 6, y: 10 },
      { name: 'Kriv', x: 0, y: 20 },
      { name: '大地精', x: 0, y: 25 },
    ]);
    return c;
  }

  it('从 20 尺走进 10 尺触及会报，并指出是哪个反应', () => {
    const c = reachArena();
    const r = moveOnGrid(c, '狼', { x: 8, y: 10 });
    expect(r.enters).toEqual([{ name: '刻德温', reach: 10, reaction: '长柄大师' }]);
    expect(moveResultText(r)).toContain('10 尺触及');
    expect(moveResultText(r)).toContain('长柄大师');
  });

  it('本来就在触及范围里挪动，不算「进入」', () => {
    const c = reachArena();
    setPositions(c, [{ name: '狼', x: 8, y: 10 }]);
    expect(moveOnGrid(c, '狼', { x: 8, y: 9 }).enters).toEqual([]);
  });

  it('没有这个专长的人不会报', () => {
    const c = reachArena();
    ch(c, '刻德温').notes = '普通战士，手里只有长剑';
    expect(moveOnGrid(c, '狼', { x: 8, y: 10 }).enters).toEqual([]);
  });
});

describe('站位示意图', () => {
  it('画成等宽网格：坐标照实标、裁到有人的范围外一圈、图例在下面', () => {
    const c = arena();
    setPositions(c, [{ name: '刻德温', x: 3, y: 2 }, { name: 'Kriv', x: 4, y: 2 }, { name: '狼', x: 6, y: 4 }, { name: '大地精', x: 3, y: 4 }]);
    const lines = battleGridLines(c, (id) => id)!;
    expect(lines.slice(0, 7)).toEqual([
      '```',
      '     2  3  4  5  6  7',
      '  1  .  .  .  .  .  .',
      '  2  .  A  K  .  .  .',
      '  3  .  .  .  .  .  .',
      '  4  .  2  .  .  1  .',
      '  5  .  .  .  .  .  .',
    ]);
    expect(lines[7]).toBe('```');
    expect(lines[8]).toBe('A=刻德温　K=Kriv　1=狼　2=大地精');
    expect(lines[9]).toContain('x 向东');
    // 每一行一样宽，代码块里才对得齐
    expect(new Set(lines.slice(1, 7).map((l) => l.length)).size).toBe(1);
  });

  it('标记用小写字母，同一格两个人用 @，藏起来的不画也不进图例', () => {
    const c = arena();
    setPositions(c, [{ name: '刻德温', x: 0, y: 0 }, { name: 'Kriv', x: 0, y: 0 }, { name: '狼', x: 2, y: 0 }, { name: '门', x: 1, y: 1, mark: true }]);
    changeCondition(c, '狼', '隐形', true);
    const lines = battleGridLines(c, (id) => id, (x) => !x.conditions.includes('隐形'))!;
    const text = lines.join('\n');
    expect(text).toContain('  0  @  .');
    expect(text).toContain('  1  .  a');
    expect(text).toContain('a=门');
    expect(text).toContain('@=刻德温+Kriv');
    expect(text).not.toContain('狼');
  });

  it('没人摆位时返回 undefined（调用方退回坐标列表）', () => {
    expect(battleGridLines(arena(), (id) => id)).toBeUndefined();
  });

  it('范围太大不再整张放弃：截人最多的那一块，图外的人列出来', () => {
    const c = arena();
    setPositions(c, [{ name: '刻德温', x: 0, y: 0 }, { name: 'Kriv', x: 1, y: 0 }, { name: '狼', x: 30, y: 0 }]);
    const grid = battleGridLines(c, (id) => id)!;
    expect(grid).toContain('图外：狼(30,0)');
    // 22 列一格 2 个字符
    expect(grid.find((l) => l.startsWith('  0'))).toBe(`  0${['A', 'K'].map((g) => g.padStart(2)).join('')}${' .'.repeat(20)}`);
  });
});

describe('骑乘重叠、同步移动、大型共享触及与飞行坐骑', () => {
  function mountedArena() {
    const c = createCampaign('group:mount', BELL);
    upsertCharacter(c, { name: '骑士', maxHp: 40, ac: 18, speed: 30, weapons: [{ name: '长剑', damage: '1d8' }] });
    upsertCharacter(c, { name: '战马', kind: 'npc', maxHp: 30, ac: 12, speed: 60, size: 'large' });
    upsertCharacter(c, { name: '狮鹫', kind: 'npc', maxHp: 59, ac: 12, speed: 30, flySpeed: 80, size: 'large' });
    upsertCharacter(c, { name: '大地精', kind: 'monster', maxHp: 20, ac: 15, room: c.currentRoom });
    startInitiative(c, () => 10);
    return c;
  }

  it('set 中传 mount 绑定骑乘后合法共享占格不报重叠，共享大型坐骑 5 尺贴身/触及与 AoE', () => {
    const c = mountedArena();
    const notes = setPositions(c, [
      { name: '战马', x: 2, y: 2 },
      { name: '骑士', mount: '战马' },
      { name: '大地精', x: 4, y: 3 }, // 紧贴战马东侧 (3,3)，距 (2,2) 原锚点原本为 10 尺
    ]);
    expect(notes).toEqual([]);
    expect(mountOf(c, '骑士')?.name).toBe('战马');
    expect(ridersOf(c, '战马').map((r) => r.name)).toEqual(['骑士']);
    expect(cellOf(c, ch(c, '骑士'))).toMatchObject({ x: 2, y: 2 });

    // 站位行与字符图例带骑乘标记，且骑士共享大型坐骑贴身与 5 尺近战触及
    const lines = battleLines(c, (id) => id).join('\n');
    expect(lines).toContain('骑士(2,2)[骑乘:战马]');
    expect(lines).toContain('贴身：');
    expect(lines).toContain('骑士-大地精');
    expect(distancesFrom(c, '骑士')).toContain('大地精 5 尺');
    const atkNote = attackRangeNote(c, ch(c, '骑士'), ch(c, '大地精'), { weapon: ch(c, '骑士').weapons![0] });
    expect(atkNote).toContain('距离 5 尺');
    expect(atkNote).not.toContain('够不到');
    expect(turnPositionNote(c, '骑士')).toContain('骑乘中：移动坐骑 战马');
    expect(battleGridLines(c, (id) => id)!.join('\n')).toContain('[骑:战马]');

    // 火球罩住战马东南角 (3,3) 时同步罩住背上的骑士
    const aoe = areaReport(c, { shape: 'sphere', size: 5, x: 4, y: 3 });
    expect(aoe).toContain('战马');
    expect(aoe).toContain('骑士');
  });

  it('未绑定骑乘时直接撞友方或同格摆位给出 action=mount 引导，不建议抬高 z', () => {
    const c = mountedArena();
    const setNotes = setPositions(c, [
      { name: '战马', x: 2, y: 2 },
      { name: '骑士', x: 2, y: 2 },
    ]);
    expect(setNotes.join('\n')).toContain('占格重叠');
    expect(setNotes.join('\n')).toContain('action="mount"');
    expect(setNotes.join('\n')).toContain('无需抬高 z');

    setPositions(c, [{ name: '骑士', x: 1, y: 2 }]);
    expect(() => moveOnGrid(c, '骑士', { x: 2, y: 2 })).toThrow(/action="mount"/);
  });

  it('战中上马/坐骑携骑手同步移动/坐骑内微调/下马与移动自动下马均按 5e 半速与解绑结算', () => {
    const c = mountedArena();
    setPositions(c, [
      { name: '战马', x: 2, y: 2 },
      { name: '骑士', x: 1, y: 2 },
      { name: '大地精', x: 10, y: 2 },
    ]);

    // 5 尺内上马扣半速 15 尺
    const mountMsg = mountOnGrid(c, '骑士', '战马');
    expect(mountMsg).toContain('花费 15 尺移动力');
    expect(c.initiative!.moved?.['骑士']).toBe(15);
    expect(cellOf(c, ch(c, '骑士'))).toMatchObject({ x: 2, y: 2 });

    // 骑士可在大型坐骑 2×2 占格内调整落位而不解除骑乘
    const shiftRes = moveOnGrid(c, '骑士', { x: 3, y: 3 });
    expect(mountOf(c, '骑士')?.name).toBe('战马');
    expect(shiftRes.to).toMatchObject({ x: 3, y: 3 });

    // 移动坐骑自动携带骑手保持相对偏移 (dx=1,dy=1) 同步移动
    const rideRes = moveOnGrid(c, '战马', { x: 6, y: 2 });
    expect(rideRes.to).toMatchObject({ x: 6, y: 2 });
    expect(rideRes.carriedRiders).toEqual([{ name: '骑士', to: { x: 7, y: 3, room: c.currentRoom } }]);
    expect(cellOf(c, ch(c, '骑士'))).toMatchObject({ x: 7, y: 3 });
    expect(moveResultText(rideRes)).toContain('携骑手 骑士→(7,3)');

    // 明确下马：可指定大型坐骑任意 5 尺相邻侧（如东侧 (8,2)），仅扣半速 15 尺
    c.initiative!.moved = {};
    const dismountMsg = dismountOnGrid(c, '骑士', { x: 8, y: 2 });
    expect(dismountMsg).toContain('从 战马 下马');
    expect(mountOf(c, '骑士')).toBeUndefined();
    expect(c.initiative!.moved?.['骑士']).toBe(15);
    expect(cellOf(c, ch(c, '骑士'))).toMatchObject({ x: 8, y: 2 });

    // 重新上马后，直接 move 离开坐骑范围会自动扣半速下马并提醒（(6,2)→(5,2) 步行 5 尺 + 下马 15 尺 = 20 尺）
    c.initiative!.moved = {};
    mountOnGrid(c, '骑士', '战马');
    c.initiative!.moved = {};
    const walkOff = moveOnGrid(c, '骑士', { x: 5, y: 2 });
    expect(mountOf(c, '骑士')).toBeUndefined();
    expect(walkOff.totalFeet).toBe(20); // 15 尺下马 + 5 尺步进
    expect(walkOff.notes.join('\n')).toContain('下马并解除骑乘');
  });

  it('飞行坐骑载无飞行速度骑手升空 z=30 免误坠机；坐骑倒地坠机时骑手同步坠落解绑', () => {
    const c = mountedArena();
    setPositions(c, [
      { name: '狮鹫', x: 2, y: 2 },
      { name: '骑士', mount: '狮鹫' },
    ]);

    // 狮鹫起飞至 z=30，无飞行速度的骑士随坐骑同步升空至 z=30
    const fly = moveOnGrid(c, '狮鹫', { x: 4, y: 2, z: 30 });
    expect(fly.to).toMatchObject({ x: 4, y: 2, z: 30 });
    expect(cellOf(c, ch(c, '骑士'))).toMatchObject({ x: 4, y: 2, z: 30 });

    // 高空检测：骑士正由飞行狮鹫托举，不会误坠落
    expect(checkAllAirborneCrashes(c, () => 3)).toEqual([]);
    expect(cellOf(c, ch(c, '骑士'))?.z).toBe(30);

    // 狮鹫高空陷入倒地 → 狮鹫坠地（3d6=9），无飞行能力的骑士随之坠地（3d6=9）并解除骑乘
    changeCondition(c, '狮鹫', '倒地', true, { roller: () => 3 });
    expect(cellOf(c, ch(c, '狮鹫'))?.z).toBeUndefined();
    expect(cellOf(c, ch(c, '骑士'))?.z).toBeUndefined();
    expect(mountOf(c, '骑士')).toBeUndefined();
    expect(ch(c, '骑士').hp).toBe(40 - 9);
  });

  it('地面坐骑归零倒下时自动解绑骑手并在事件里提示 5e 反应落地规则', () => {
    const c = mountedArena();
    setPositions(c, [
      { name: '战马', x: 2, y: 2 },
      { name: '骑士', mount: '战马' },
    ]);
    const dmg = applyDamage(c, '战马', 50);
    expect(mountOf(c, '骑士')).toBeUndefined();
    expect(dmg.events.join('\n')).toContain('骑手 骑士 从倒下的 战马 背上脱离');
  });
});
