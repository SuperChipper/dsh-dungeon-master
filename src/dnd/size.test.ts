import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type Adventure, AdventureLibrary } from './adventure.ts';
import { buildBattleSvg, roomTokens } from './battle-image.ts';
import { mapCaption } from './map-view.ts';
import {
  attackRangeNote,
  battleGridLines,
  characterReaches,
  weaponReach,
} from './battlefield.ts';
import { CampaignStore, requireCharacter, upsertCharacter } from './campaign.ts';
import { computeAttackStateMods, computeSaveStateMods } from './conditions.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { registerDndTools } from '../plugins/dnd/dnd-tools.ts';
import {
  actorDistanceFeet,
  canGrappleTarget,
  canPassThroughHostile,
  defaultSpanForSize,
  dragNoSpeedPenalty,
  effectiveSizeOf,
  effectiveSpanOf,
  footprintCells,
  footprintDistanceFeet,
  footprintsOverlap2D,
  footprintsOverlap3D,
  formatFootprintCoord,
  parseCreatureSize,
  shiftCreatureSize,
} from './size.ts';
import type { BattleMap } from './terrain.ts';
import { type DndToolDefinition } from './tool-views.ts';
import { srdMonsterInput } from '../plugins/dnd/tools/srd-data.ts';

const ARENA_MAP: BattleMap = {
  width: 14,
  height: 14,
  areas: [
    { kind: 'wall', name: '中隔墙西段', x: 0, y: 6, w: 6, h: 1 },
    { kind: 'wall', name: '中隔墙东段', x: 7, y: 6, w: 7, h: 1 },
  ],
};

function buildArenaAdventure(): Adventure {
  return {
    id: 'size-arena',
    name: '体型演武场',
    truth: ['用于测试生物体型、占格、触及与挤压通行。'],
    hook: '你们步入石砌演武场。',
    start: 'arena',
    chapters: [{ id: 'ch1', name: '演武', mode: 'dungeon', goal: '演练', dmGuide: '无' }],
    flags: [],
    leads: [],
    quests: [],
    npcs: [],
    sites: [
      {
        id: 'hall',
        name: '演武馆',
        entry: 'arena',
        rooms: [
          {
            id: 'arena',
            name: '大演武厅',
            x: 0,
            y: 0,
            w: 6,
            h: 6,
            playerView: '宽阔的石砌演武厅，北侧有石墙和一道窄门洞。',
            dmNotes: '测试用场地。',
            exits: [],
            battlemap: ARENA_MAP,
          },
        ],
      },
    ],
  };
}

function setupArena(rollValue = 15) {
  const root = mkdtempSync(join(tmpdir(), 'dnd-size-'));
  const advDir = join(root, 'adventures');
  mkdirSync(advDir, { recursive: true });
  const adv = buildArenaAdventure();
  writeFileSync(join(advDir, `${adv.id}.json`), JSON.stringify(adv));
  const library = new AdventureLibrary({ adventures: advDir });
  const service = new DndService({
    store: new CampaignStore(root),
    library,
    mapDir: root,
    roller: () => rollValue,
  });
  const key = 'group:SIZE_TEST';
  service.start(key, adv.id, false);
  service.store.update(key, (c) => {
    upsertCharacter(c, {
      name: '战士',
      kind: 'pc',
      player: '阿强',
      playerId: 'P1',
      maxHp: 50,
      hp: 50,
      ac: 17,
      level: 7,
      speed: 30,
      abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 10, cha: 10 },
      weapons: [{ name: '长剑', damage: '1d8', ability: 'str' }],
    });
    upsertCharacter(c, {
      name: '法师',
      kind: 'pc',
      player: '阿明',
      playerId: 'P2',
      maxHp: 38,
      hp: 38,
      ac: 14,
      level: 8,
      speed: 50,
      abilities: { str: 8, dex: 14, con: 14, int: 18, wis: 12, cha: 10 },
      weapons: [{ name: '短杖', damage: '1d6', ability: 'str' }],
    });
    upsertCharacter(c, {
      name: '青年绿龙',
      kind: 'monster',
      room: 'arena',
      maxHp: 136,
      hp: 136,
      ac: 18,
      speed: 40,
      size: 'large',
      reach: 10,
      abilities: { str: 19, dex: 12, con: 17, int: 16, wis: 13, cha: 15 },
      attackBonus: 7,
      damage: '2d10+4',
      weapons: [{ name: '啃咬', damage: '2d10+4', ability: 'str', notes: '触及 10 尺' }],
    });
    upsertCharacter(c, {
      name: '地精斥候',
      kind: 'monster',
      room: 'arena',
      maxHp: 12,
      hp: 12,
      ac: 13,
      speed: 30,
      size: 'small',
      abilities: { str: 8, dex: 14, con: 10, int: 10, wis: 8, cha: 8 },
      attackBonus: 4,
      damage: '1d6+2',
    });
    c.begun = true;
    c.spawned.push('arena');
  });

  const tools = new Map<string, DndToolDefinition>();
  const record = {
    sessionKey: key,
    scope: 'group' as const,
    peerId: 'SIZE_TEST',
    replyTarget: { scope: 'group' as const, targetId: 'SIZE_TEST' },
    agent: { whenIdle: () => Promise.resolve(), followup: vi.fn() },
    recentSenders: [{ id: 'P1', at: Date.now() }, { id: 'P2', at: Date.now() }],
  };
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  registerDndTools(
    { get: () => ({ register: (d: DndToolDefinition) => tools.set(d.name, d) }) } as never,
    {
      service,
      manager: {
        findByAgent: () => record,
        sessionKey: (_s: string, id: string) => `group:${id}`,
        getSessionRecord: () => record,
      } as never,
      logger,
      sendImage: vi.fn(),
      onTurnChange: vi.fn(),
    },
  );

  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const def = tools.get(name);
    if (!def) throw new Error(`missing tool ${name}`);
    const out = await def.execute(args, { agent: record.agent } as never) as { text?: string } | string;
    return typeof out === 'string' ? out : (out.text ?? JSON.stringify(out));
  };

  return {
    root,
    key,
    adv,
    service,
    call,
    campaign: () => service.store.load(key)!,
  };
}

describe('生物体型基础几何与规则（size.ts）', () => {
  it('体型解析、默认占格、增减档位与 SRD 导入正确', () => {
    expect(parseCreatureSize('大型')).toBe('large');
    expect(parseCreatureSize('Huge')).toBe('huge');
    expect(parseCreatureSize('超巨型')).toBe('gargantuan');
    expect(parseCreatureSize('微型')).toBe('tiny');
    expect(defaultSpanForSize('tiny')).toBe(1);
    expect(defaultSpanForSize('medium')).toBe(1);
    expect(defaultSpanForSize('large')).toBe(2);
    expect(defaultSpanForSize('huge')).toBe(3);
    expect(defaultSpanForSize('gargantuan')).toBe(4);
    expect(shiftCreatureSize('medium', 1)).toBe('large');
    expect(shiftCreatureSize('tiny', -2)).toBe('tiny');
    expect(shiftCreatureSize('gargantuan', 2)).toBe('gargantuan');

    const trex = srdMonsterInput({
      index: 'tyrannosaurus-rex',
      size: 'Huge',
      armor_class: [{ value: 13 }],
      hit_points: 136,
      strength: 25,
      dexterity: 10,
      constitution: 19,
      actions: [
        { name: 'Bite', attack_bonus: 10, desc: 'Melee Weapon Attack: +10 to hit, reach 10 ft., one target.', damage: [{ damage_dice: '4d12+7' }] },
        { name: 'Tail', attack_bonus: 10, desc: 'Melee Weapon Attack: +10 to hit, reach 15 ft., one target.', damage: [{ damage_dice: '3d8+7' }] },
      ],
    });
    expect(trex.size).toBe('huge');
    expect(trex.reach).toBe(15);
  });

  it('多格占地边缘 2D/3D 距离、垂直重叠与通行/擒抱/拖带判定准确', () => {
    const huge = { x: 4, y: 4, z: 0 };
    expect(footprintCells(huge, 3)).toHaveLength(9);
    // 站在巨型生物（4-6, 4-6）东南角外侧 (7,7) 依然是 5 尺贴身
    expect(footprintDistanceFeet(huge, 3, { x: 7, y: 7, z: 0 }, 1)).toBe(5);
    expect(footprintDistanceFeet(huge, 3, { x: 3, y: 5, z: 0 }, 1)).toBe(5);
    expect(footprintDistanceFeet(huge, 3, { x: 8, y: 5, z: 0 }, 1)).toBe(10);
    // 2.5D 垂直高度：地面巨型生物占据 z=[0, 15)，悬停在 z=15 上方的中型单位距其边缘 5 尺且不重叠
    expect(footprintsOverlap2D(huge, 3, { x: 5, y: 5 }, 1)).toBe(true);
    expect(footprintsOverlap3D(huge, 3, { x: 5, y: 5, z: 10 }, 1)).toBe(true);
    expect(footprintsOverlap3D(huge, 3, { x: 5, y: 5, z: 15 }, 1)).toBe(false);
    expect(footprintDistanceFeet(huge, 3, { x: 5, y: 5, z: 15 }, 1)).toBe(5);

    expect(canPassThroughHostile('huge', 'medium')).toBe(true);
    expect(canPassThroughHostile('small', 'large')).toBe(true);
    expect(canPassThroughHostile('large', 'medium')).toBe(false);
    expect(canGrappleTarget('medium', 'large')).toBe(true);
    expect(canGrappleTarget('medium', 'huge')).toBe(false);
    expect(dragNoSpeedPenalty('huge', 'medium')).toBe(true);
    expect(dragNoSpeedPenalty('large', 'medium')).toBe(false);
    expect(formatFootprintCoord({ x: 3, y: 4 }, 1, 'medium')).toBe('(3,4)');
    expect(formatFootprintCoord({ x: 3, y: 4 }, 3, 'huge')).toBe('(3-5,4-6)[巨型]');
  });

  it('变巨术 / 缩小术 / 变形术 overrideSize 动态推导与触及解析正确', () => {
    const base = { size: 'medium' as const, conditions: [] as string[], activeStates: [] as Array<{ name: string; overrideSize?: 'huge'; sizeDelta?: number }> };
    expect(effectiveSizeOf(base)).toBe('medium');
    expect(effectiveSpanOf(base)).toBe(1);

    const enlarged = { ...base, conditions: ['变巨术'], activeStates: [{ name: '变巨术' }] };
    expect(effectiveSizeOf(enlarged)).toBe('large');
    expect(effectiveSpanOf(enlarged)).toBe(2);

    const reduced = { ...base, conditions: ['缩小术'], activeStates: [{ name: '缩小术' }] };
    expect(effectiveSizeOf(reduced)).toBe('small');
    expect(effectiveSpanOf(reduced)).toBe(1);

    const polymorphed = {
      ...base,
      conditions: ['变巨术', '变形术'],
      activeStates: [{ name: '变巨术' }, { name: '变形术', overrideSize: 'huge' as const }],
    };
    expect(effectiveSizeOf(polymorphed)).toBe('huge');
    expect(effectiveSpanOf(polymorphed)).toBe(3);

    expect(weaponReach({ name: '长尾', damage: '3d8', ability: 'str', notes: '触及 15 尺' })).toBe(15);
    expect(weaponReach({ name: '长戟', damage: '1d10', ability: 'str', notes: '触及' })).toBe(10);
  });
});

describe('战斗体型端到端：变形术、多格移动、挤压通行、范围去重与图例渲染', () => {
  it('变形术变巨型霸王龙自动微调靠墙锚点，专注打断后自动还原体型', async () => {
    const t = setupArena(15);
    await t.call('dnd_initiative', { action: 'start', participants: ['法师', '战士', '青年绿龙', '地精斥候'] });
    await t.call('dnd_position', { action: 'terrain', ...ARENA_MAP });
    // 将法师放在东南墙角 (13, 13)，再变形为巨型 3×3
    await t.call('dnd_position', {
      action: 'set',
      placements: [
        { name: '法师', x: 13, y: 13 },
        { name: '战士', x: 2, y: 10 },
        { name: '青年绿龙', x: 8, y: 2 },
        { name: '地精斥候', x: 3, y: 2 },
      ],
    });

    const polyOut = await t.call('dnd_apply', {
      action: 'condition',
      target: '法师',
      add_conditions: ['变形术'],
      override_size: 'huge',
      concentration: true,
      source: '法师',
    });
    expect(polyOut).toContain('巨型');
    expect(polyOut).toContain('自动微调占格');

    const mage = requireCharacter(t.campaign(), '法师');
    expect(effectiveSizeOf(mage)).toBe('huge');
    expect(effectiveSpanOf(mage)).toBe(3);
    const pos = t.campaign().initiative!.positions!['法师']!;
    // 锚点必须自动退到 (11,11)，使 3×3 占格 (11-13, 11-13) 留在 14×14 场内
    expect(pos.x).toBe(11);
    expect(pos.y).toBe(11);

    // 站位距离与字符图/SVG 图例均反映 3×3 与 2×2 占格
    const fighter = requireCharacter(t.campaign(), '战士');
    const dragon = requireCharacter(t.campaign(), '青年绿龙');
    expect(characterReaches(dragon)).toContain(10);
    // 战士站在 (10,13) 时与巨型法师 (11-13,11-13) 边缘距离为 5 尺
    t.service.store.update(t.key, (c) => {
      c.initiative!.positions!['战士'] = { x: 10, y: 13, room: 'arena' };
    });
    expect(actorDistanceFeet(t.campaign().initiative!.positions!['战士']!, fighter, pos, mage)).toBe(5);
    expect(attackRangeNote(t.campaign(), fighter, mage, { weapon: fighter.weapons![0] })).toContain('距离 5 尺');

    const grid = battleGridLines(t.campaign(), (id) => id)?.join('\n');
    expect(grid).toContain('[巨型3×3]');
    expect(grid).toContain('[大型2×2]');

    const c = t.campaign();
    const map = c.battlemaps!['arena']!;
    const tokens = roomTokens(c, 'arena', () => true);
    const svg = buildBattleSvg(map, tokens, '大演武厅', false);
    expect(svg).toContain('巨型3×3');
    expect(svg).toContain('大型2×2');
    expect(mapCaption(c, t.adv, 'battle')).toContain('[巨型3×3]');

    // 移除变形术专注后，自动恢复中型 1×1
    const revertOut = await t.call('dnd_apply', {
      action: 'condition',
      target: '法师',
      remove_conditions: ['变形术'],
    });
    expect(revertOut).toContain('恢复为中型');
    expect(effectiveSizeOf(requireCharacter(t.campaign(), '法师'))).toBe('medium');
    expect(effectiveSpanOf(requireCharacter(t.campaign(), '法师'))).toBe(1);
  });

  it('大型生物默认无法穿过 1 格窄门，开 squeeze=true 后双倍消耗挤压通过并自动管理挤压状态', async () => {
    const t = setupArena(15);
    await t.call('dnd_initiative', { action: 'start', participants: ['青年绿龙', '战士'] });
    await t.call('dnd_position', { action: 'terrain', ...ARENA_MAP });
    // 中隔墙在 y=6，仅 x=6 留出 1 格宽门洞
    await t.call('dnd_position', {
      action: 'set',
      placements: [
        { name: '青年绿龙', x: 5, y: 4 },
        { name: '战士', x: 1, y: 12 },
      ],
    });
    await t.call('dnd_initiative', { action: 'goto', name: '青年绿龙' });

    // 未开启 squeeze 时无法穿过 1 格门洞到达南侧 (5,8)
    await expect(
      t.call('dnd_position', { action: 'move', name: '青年绿龙', x: 5, y: 8 }),
    ).rejects.toThrow(/squeeze|挤压|过不去/);

    // 开启 squeeze=true 后可穿过 (6,6) 窄门，并在穿过中途落脚 (6,6) 时挂上「挤压」状态
    const squeezeIn = await t.call('dnd_position', {
      action: 'move',
      name: '青年绿龙',
      x: 6,
      y: 6,
      squeeze: true,
    });
    expect(squeezeIn).toContain('挤压');
    const dragonSqueezed = requireCharacter(t.campaign(), '青年绿龙');
    expect(dragonSqueezed.conditions).toContain('挤压');

    // 验证「挤压」战斗修正：自己攻击劣势、挨打优势、敏捷豁免劣势
    const atkOut = computeAttackStateMods(t.campaign(), dragonSqueezed, requireCharacter(t.campaign(), '战士'), {
      distanceFt: 5,
      isRanged: false,
    });
    expect(atkOut.disadvReasons.some((r) => r.includes('挤压'))).toBe(true);
    const atkIn = computeAttackStateMods(t.campaign(), requireCharacter(t.campaign(), '战士'), dragonSqueezed, {
      distanceFt: 5,
      isRanged: false,
    });
    expect(atkIn.advReasons.some((r) => r.includes('挤压'))).toBe(true);
    const dexSave = computeSaveStateMods(dragonSqueezed, 'dex', { campaign: t.campaign() });
    expect(dexSave.disadvReasons.some((r) => r.includes('挤压'))).toBe(true);

    // 继续开冲刺离开窄门回到空旷南侧 (5,8)，自动解除「挤压」状态
    const squeezeOut = await t.call('dnd_position', {
      action: 'move',
      name: '青年绿龙',
      x: 5,
      y: 8,
      squeeze: true,
      dash: true,
    });
    expect(squeezeOut).toContain('自动解除「挤压」状态');
    expect(requireCharacter(t.campaign(), '青年绿龙').conditions).not.toContain('挤压');
  });

  it('体型差 ≥ 2 可穿敌格（难行且不可停格），且巨型拖带中型免双倍移动消耗', async () => {
    const t = setupArena(15);
    await t.call('dnd_initiative', { action: 'start', participants: ['法师', '战士', '地精斥候'] });
    // 北侧建一条 3 格宽（y=1..3）走廊，强制巨型 3×3 生物穿行时必须跨过挡在 (5,2) 的小型地精
    await t.call('dnd_position', {
      action: 'terrain',
      width: 14,
      height: 14,
      areas: [
        { kind: 'wall', name: '走廊北墙', x: 0, y: 0, w: 14, h: 1 },
        { kind: 'wall', name: '走廊南墙', x: 0, y: 4, w: 14, h: 1 },
      ],
    });
    await t.call('dnd_position', {
      action: 'set',
      placements: [
        { name: '法师', x: 1, y: 1 },
        { name: '地精斥候', x: 5, y: 2 },
        { name: '战士', x: 1, y: 6 },
      ],
    });
    await t.call('dnd_initiative', { action: 'goto', name: '法师' });
    // 法师变形为巨型 3×3（位于 1-3, 1-3）
    await t.call('dnd_apply', {
      action: 'condition',
      target: '法师',
      add_conditions: ['变形术'],
      override_size: 'huge',
      concentration: true,
      source: '法师',
    });

    // 巨型 vs 小型地精斥候（体型差 3 ≥ 2）：可直接跨过地精所在格 (5,2) 落到 (7,1)（不绕路、穿敌格算难行）
    const crossOut = await t.call('dnd_position', {
      action: 'move',
      name: '法师',
      declared_by: 'P2',
      x: 7,
      y: 1,
      disengage: true,
      dash: true,
    });
    expect(crossOut).toContain('(7-9,1-3)[巨型]');
    expect(crossOut).toContain('穿过体型悬殊敌方空间');

    // 不能直接停在和地精斥候重叠的位置 (4,1)
    await expect(
      t.call('dnd_position', { action: 'move', name: '法师', declared_by: 'P2', x: 4, y: 1, disengage: true, dash: true }),
    ).rejects.toThrow(/地精斥候|落脚|占/);

    // 下一回合：巨型法师拖带贴身的中型战士移动 2 格（10 尺），不触发双倍拖带减速
    await t.call('dnd_position', {
      action: 'set',
      placements: [
        { name: '法师', x: 1, y: 8 },
        { name: '战士', x: 4, y: 9 },
      ],
    });
    await t.call('dnd_initiative', { action: 'goto', name: '法师' });
    const dragOut = await t.call('dnd_position', {
      action: 'move',
      name: '法师',
      declared_by: 'P2',
      x: 1,
      y: 10,
      drag: '战士',
      dm_override: true,
    });
    expect(dragOut).toContain('拖带免双倍移动力惩罚');
    expect(dragOut).toContain('走 10 尺');
  });

  it('多格生物范围法术去重统计、区域伤害单次触发、以及自动阵型多格无重叠排布', async () => {
    const t = setupArena(15);
    await t.call('dnd_initiative', { action: 'start', participants: ['法师', '战士', '青年绿龙', '地精斥候'] });
    await t.call('dnd_position', { action: 'terrain', ...ARENA_MAP });
    // 自动阵型同时排布大型 2×2 敌人与中型 PC，不得重叠或撞墙
    const formOut = await t.call('dnd_position', {
      action: 'set',
      formation: {
        front: ['战士'],
        back: ['法师'],
        enemies: { front: ['青年绿龙'], back: ['地精斥候'] },
      },
    });
    expect(formOut).not.toContain('占格重叠');
    const c0 = t.campaign();
    const dCell = c0.initiative!.positions!['青年绿龙']!;
    const gCell = c0.initiative!.positions!['地精斥候']!;
    expect(footprintsOverlap2D(dCell, 2, gCell, 1)).toBe(false);

    // 固定位置测试多格 AoE 去重与持续区域单次结算
    await t.call('dnd_position', {
      action: 'set',
      placements: [
        { name: '法师', x: 1, y: 1 },
        { name: '战士', x: 1, y: 3 },
        { name: '青年绿龙', x: 6, y: 2 },
        { name: '地精斥候', x: 10, y: 2 },
      ],
    });

    // 2×2 青年绿龙占 (6-7, 2-3)；球心 (5,2) 半径 5 尺覆盖 (6,2) 与 (6,3) 两格，但只统计 1 次
    const areaOut = await t.call('dnd_position', {
      action: 'area',
      shape: 'sphere',
      size: 5,
      x: 5,
      y: 2,
      caster: '法师',
    });
    const matches = areaOut.match(/青年绿龙/g) ?? [];
    expect(matches).toHaveLength(1);

    // 放置 10 尺半径毒雾区域覆盖青年绿龙多格，回合切换进入其回合只触发 1 次区域提醒
    await t.call('dnd_position', {
      action: 'zone',
      name: '毒雾',
      shape: 'sphere',
      size: 10,
      x: 6,
      y: 2,
      caster: '法师',
      damage: '2d8',
      damage_type: '毒素',
      save_ability: 'con',
      save_dc: 15,
      trigger: 'start_or_enter',
    });
    await t.call('dnd_initiative', { action: 'goto', name: '法师' });
    const turnOut = await t.call('dnd_initiative', { action: 'next', declared_by: 'P2' });
    const zoneMentions = turnOut.match(/毒雾/g) ?? [];
    // 若该轮轮到青年绿龙则最多触发 1 次（不会按 4 格重复 4 次）
    expect(zoneMentions.length).toBeLessThanOrEqual(2);
  });
});
