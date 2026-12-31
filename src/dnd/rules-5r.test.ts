import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AdventureLibrary } from './adventure.ts';
import {
  CampaignStore,
  createCampaign,
  deathSave,
  is5r,
  isBloodied,
  parseRuleset,
  parseWeaponMastery,
  requireCharacter,
  rest,
  rulesetLabel,
  rulesetOf,
  setRuleset,
  startInitiative,
  summarize,
  upsertCharacter,
  weaponDamage,
  woundLabel,
} from './campaign.ts';
import {
  computeAttackStateMods,
  computeCheckStateMods,
  computeSaveStateMods,
  effectiveMaxHp,
  hasCondition,
  isDefaultConcentrationState,
  movementSpeedInfo,
  turnLedgerLine,
  upsertActiveState,
} from './conditions.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { registerDndTools } from '../plugins/dnd/dnd-tools.ts';
import { chooseReaction } from './pending-attack.ts';
import { greatWeaponRoller, rollAttackDamage } from '../plugins/dnd/tools/shared.ts';
import { requireSrdMonsterInput } from '../plugins/dnd/tools/srd-data.ts';
import type { SrdFetcher } from './srd-lookup.ts';
import { armorClass, reactionBlocked } from './campaign.ts';
import { canReact } from './battlefield.ts';

type Tool = { name: string; execute(args: unknown, exec: { agent?: unknown }): Promise<{ text: string }> };

function create5rArena(ruleset: '5e' | '5r' = '5r') {
  const root = mkdtempSync(join(tmpdir(), `dnd-${ruleset}-`));
  const rolls: number[] = [];
  const roller = vi.fn((sides: number) => rolls.shift() ?? Math.min(sides, 10));
  const service = new DndService({ store: new CampaignStore(root), library: new AdventureLibrary(), mapDir: root, roller });
  const key = `group:G_${ruleset.toUpperCase()}`;
  service.start(key, 'sunken-bell', false, { ruleset });
  service.store.update(key, (c) => {
    upsertCharacter(c, {
      name: '亚瑟',
      player: '甲',
      playerId: 'P1',
      className: '圣武士',
      level: 5,
      maxHp: 44,
      ac: 18,
      speed: 30,
      hitDie: 'd10',
      abilities: { str: 18, dex: 12, con: 14, int: 10, wis: 12, cha: 16 },
      skills: ['athletics', 'perception'],
      saves: ['wis', 'cha'],
      traits: ['巨武器战斗'],
      weapons: [
        { name: '巨剑', damage: '2d6', twoHanded: true, mastery: 'graze' },
        { name: '细剑', damage: '1d8', ability: 'dex', mastery: 'vex' },
        { name: '长剑', damage: '1d8', mastery: 'sap' },
        { name: '长弓', damage: '1d8', ability: 'dex', ranged: true, mastery: 'slow' },
        { name: '战锤', damage: '1d8', mastery: 'topple' },
        { name: '巨锤', damage: '2d6', twoHanded: true, mastery: 'push' },
        { name: '巨斧', damage: '1d12', twoHanded: true, mastery: 'cleave' },
        { name: '弯刀', damage: '1d6', ability: 'dex', mastery: 'nick' },
      ],
      reactions: [
        { name: '护盾术', when: 'attacked' },
        { name: '导引打击', when: 'attacking', resource: '引导神力' },
      ],
      resources: {
        '1环法术位': { current: 4, max: 4, reset: 'long' },
        '2环法术位': { current: 2, max: 2, reset: 'long' },
        '3环法术位': { current: 2, max: 2, reset: 'long' },
        引导神力: { current: 1, max: 1, reset: 'short' },
        治疗药水: { current: 2, max: 2, reset: 'none' },
        种族免费施法: { current: 1, max: 1, reset: 'long' },
      },
    });
    upsertCharacter(c, {
      name: '艾琳',
      player: '乙',
      playerId: 'P2',
      className: '法师',
      level: 5,
      maxHp: 30,
      ac: 14,
      speed: 30,
      hitDie: 'd6',
      abilities: { str: 8, dex: 14, con: 12, int: 18, wis: 12, cha: 10 },
      saves: ['int', 'wis'],
      reactions: [
        { name: '法术反制', when: 'foe_casts', range: 60 },
        { name: '护盾术', when: 'attacked' },
      ],
      resources: {
        '1环法术位': { current: 4, max: 4, reset: 'long' },
        '3环法术位': { current: 2, max: 2, reset: 'long' },
      },
    });
    upsertCharacter(c, {
      name: '兽人战士',
      kind: 'monster',
      level: 3,
      maxHp: 40,
      ac: 14,
      speed: 30,
      abilities: { str: 16, dex: 12, con: 14, int: 8, wis: 10, cha: 10 },
      attackBonus: 5,
      damage: '1d12+3',
      room: c.currentRoom,
    });
    upsertCharacter(c, {
      name: '哥布林巫师',
      kind: 'monster',
      level: 5,
      maxHp: 36,
      ac: 13,
      speed: 30,
      abilities: { str: 8, dex: 14, con: 10, int: 16, wis: 12, cha: 10 },
      attackBonus: 5,
      damage: '1d6+2',
      room: c.currentRoom,
      resources: {
        '3环法术位': { current: 2, max: 2, reset: 'long' },
      },
    });
  });

  const tools = new Map<string, Tool>();
  const now = Date.now();
  registerDndTools({ get: () => ({ register: (t: Tool) => tools.set(t.name, t) }) } as never, {
    service,
    manager: {
      findByAgent: () => ({
        sessionKey: key,
        recentSenders: [
          { id: 'P1', at: now },
          { id: 'P2', at: now },
        ],
      }),
    } as never,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    sendImage: vi.fn(),
  });

  const call = async (name: string, args: Record<string, unknown>) => (await tools.get(name)!.execute(args, { agent: {} })).text;
  const campaign = () => service.store.load(key)!;
  const ch = (name: string) => requireCharacter(campaign(), name);
  const startCombat = async (participants = ['亚瑟', '艾琳', '兽人战士', '哥布林巫师'], extra: Record<string, unknown> = {}) => {
    await call('dnd_initiative', { action: 'start', participants, ...extra });
  };
  return { root, rolls, roller, service, key, tools, call, campaign, ch, startCombat };
}

describe('D&D 5R ruleset contract & dnd_rule(action="ruleset")', () => {
  it('parses rulesets and weapon masteries in English and Chinese', () => {
    expect(parseRuleset('5e')).toBe('5e');
    expect(parseRuleset('2014')).toBe('5e');
    expect(parseRuleset('5r')).toBe('5r');
    expect(parseRuleset('2024')).toBe('5r');
    expect(parseRuleset('onednd')).toBe('5r');
    expect(parseRuleset('unknown')).toBeUndefined();
    expect(rulesetLabel('5e')).toBe('5e（2014）');
    expect(rulesetLabel('5r')).toBe('5R（2024）');

    expect(parseWeaponMastery('cleave')).toBe('cleave');
    expect(parseWeaponMastery('顺劈')).toBe('cleave');
    expect(parseWeaponMastery('graze')).toBe('graze');
    expect(parseWeaponMastery('擦伤')).toBe('graze');
    expect(parseWeaponMastery('nick')).toBe('nick');
    expect(parseWeaponMastery('迅击')).toBe('nick');
    expect(parseWeaponMastery('push')).toBe('push');
    expect(parseWeaponMastery('推击')).toBe('push');
    expect(parseWeaponMastery('sap')).toBe('sap');
    expect(parseWeaponMastery('削弱')).toBe('sap');
    expect(parseWeaponMastery('slow')).toBe('slow');
    expect(parseWeaponMastery('缓速')).toBe('slow');
    expect(parseWeaponMastery('topple')).toBe('topple');
    expect(parseWeaponMastery('击倒')).toBe('topple');
    expect(parseWeaponMastery('vex')).toBe('vex');
    expect(parseWeaponMastery('扰敌')).toBe('vex');
    expect(parseWeaponMastery('invalid')).toBeUndefined();
  });

  it('defaults legacy campaigns without ruleset to 5e and blocks switching during active combat', async () => {
    const adv = new AdventureLibrary().get('sunken-bell')!;
    const legacy = createCampaign('g:legacy', adv, 1000);
    expect(legacy.ruleset).toBeUndefined();
    expect(rulesetOf(legacy)).toBe('5e');
    expect(is5r(legacy)).toBe(false);
    expect(summarize(legacy, adv)).not.toContain('[5R]');

    const switched = setRuleset(legacy, '5r');
    expect(switched).toEqual({ before: '5e', after: '5r', changed: true });
    expect(is5r(legacy)).toBe(true);
    expect(summarize(legacy, adv)).toContain('[5R]');

    const arena = create5rArena('5e');
    const view1 = await arena.call('dnd_rule', { action: 'ruleset' });
    expect(view1).toContain('5e（2014）');

    const sw = await arena.call('dnd_rule', { action: 'ruleset', ruleset: '5r' });
    expect(sw).toContain('5e（2014） → 5R（2024）');
    expect(arena.campaign().ruleset).toBe('5r');

    // Active combat blocks ruleset switching
    arena.rolls.push(15, 10, 8, 5);
    await arena.startCombat();
    await expect(arena.call('dnd_rule', { action: 'ruleset', ruleset: '5e' })).rejects.toThrow(/战斗中/);
  });
});

describe('D&D 5R core mechanics (Surprised, Invisible, Exhaustion, Long Rest, Grappled, GWF, Divine Favor, Potion, Bloodied)', () => {
  it('5R Surprised grants disadvantage on initiative without skipping R1 or blocking reactions; Invisible grants advantage and cancels with Surprised', async () => {
    const arena = create5rArena('5r');
    // Put 艾琳 invisible
    arena.service.store.update(arena.key, (c) => {
      upsertActiveState(c, requireCharacter(c, '艾琳'), { name: '隐形' });
    });
    // 亚瑟 (surprised -> disadv: rolls 18, 4 -> 4 + 1 = 5)
    // 艾琳 (invisible -> adv: rolls 3, 17 -> 17 + 2 = 19)
    // 兽人战士 (normal -> roll 12 -> 12 + 1 = 13)
    // 哥布林巫师 (invisible + surprised -> cancels to normal: roll 10 -> 10 + 2 = 12)
    arena.service.store.update(arena.key, (c) => {
      upsertActiveState(c, requireCharacter(c, '哥布林巫师'), { name: '隐形' });
    });
    arena.rolls.push(18, 4, 3, 17, 12, 10);
    const out = await arena.call('dnd_initiative', {
      action: 'start',
      participants: ['亚瑟', '艾琳', '兽人战士', '哥布林巫师'],
      surprised: ['亚瑟', '哥布林巫师'],
    });
    expect(out).toContain('受惊劣势');
    expect(out).toContain('隐形优势');
    expect(out).toContain('隐形优势+受惊劣势抵消');
    expect(out).toContain('不再跳过第 1 轮');
    const c = arena.campaign();
    expect(c.initiative?.surprised).toBeUndefined();
    expect(c.initiative?.order.map((e) => e.name)).toEqual(['艾琳', '兽人战士', '哥布林巫师', '亚瑟']);
    // Surprised character is NOT blocked from reacting in 5R
    expect(reactionBlocked(c, '亚瑟')).toBeUndefined();
  });

  it('5e Surprised still skips R1 and blocks reactions (zero regression)', () => {
    const adv = new AdventureLibrary().get('sunken-bell')!;
    const c = createCampaign('g:5e-surp', adv);
    upsertCharacter(c, { name: '战士', abilities: { dex: 10 }, maxHp: 20 });
    upsertCharacter(c, { name: '盗贼', abilities: { dex: 10 }, maxHp: 20 });
    const seq = [18, 10];
    startInitiative(c, () => seq.shift() ?? 10, ['战士', '盗贼'], undefined, {}, ['战士']);
    expect(c.initiative?.surprised).toEqual(['战士']);
    expect(reactionBlocked(c, '战士')).toContain('受惊');
  });

  it('5R Exhaustion applies -2*level to all d20 rolls, -5*level to speed, keeps full maxHp at L4 and speed>0 at L5, kills at L6', async () => {
    const arena = create5rArena('5r');
    arena.service.store.update(arena.key, (c) => {
      upsertActiveState(c, requireCharacter(c, '亚瑟'), { name: '力竭:4' });
    });
    const c4 = arena.campaign();
    const arthur = requireCharacter(c4, '亚瑟');
    // L4 in 5R: maxHp NOT halved (still 44!), speed = 30 - 20 = 10
    expect(effectiveMaxHp(arthur, c4)).toBe(44);
    expect(arthur.hp).toBe(44);
    expect(movementSpeedInfo(arthur, 30, undefined, c4).baseSpeed).toBe(10);
    // Works even when movementSpeedInfo is called without campaign (battlefield.ts path)
    expect(movementSpeedInfo(arthur, 30).baseSpeed).toBe(10);

    // Attack / Save / Ability check mods: -8 flat, NO disadvantage
    const atkMods = computeAttackStateMods(c4, arthur, requireCharacter(c4, '兽人战士'));
    expect(atkMods.advantage).toBe('none');
    expect(atkMods.hitBonus).toBe(-8);

    const saveMods = computeSaveStateMods(arthur, 'con', { campaign: c4 });
    expect(saveMods.advantage).toBe('none');
    expect(saveMods.flatBonus).toBe(-8);

    const chkMods = computeCheckStateMods(c4, arthur, 'str');
    expect(chkMods.advantage).toBe('none');
    expect(chkMods.flatBonus).toBe(-8);

    // Skill check via dnd_check applies -8
    arena.rolls.push(15); // str +4, prof +3, exh -8 => 15 - 1 = 14
    const skillText = await arena.call('dnd_check', { character: '亚瑟', type: 'skill', skill: '运动', dc: 15, declared_by: 'P1' });
    expect(skillText).toContain('力竭:4(-8)');
    expect(skillText).toContain('失败');

    // Initiative applies -8
    arena.rolls.push(15, 10); // 亚瑟: 15 + 1 - 8 = 8
    await arena.startCombat(['亚瑟', '兽人战士']);
    expect(arena.campaign().initiative?.order.find((e) => e.name === '亚瑟')?.init).toBe(8);

    // L5: speed = 30 - 25 = 5 (NOT zero!)
    arena.service.store.update(arena.key, (c) => {
      upsertActiveState(c, requireCharacter(c, '亚瑟'), { name: '力竭:5' });
    });
    expect(movementSpeedInfo(arena.ch('亚瑟'), 30, undefined, arena.campaign()).baseSpeed).toBe(5);
    expect(movementSpeedInfo(arena.ch('亚瑟'), 30, undefined, arena.campaign()).zeroSpeed).toBe(false);

    // Death save applies -2*level (-4 at L2): natural 12 - 4 = 8 -> failure
    arena.service.store.update(arena.key, (c) => {
      const a = requireCharacter(c, '亚瑟');
      upsertActiveState(c, a, { name: '力竭:2' });
      a.hp = 0;
    });
    const ds = deathSave(arena.campaign(), '亚瑟', () => 12);
    expect(ds.outcome).toBe('failure');
    expect(ds.detail).toContain('力竭:2 -4');

    // L6 kills immediately
    arena.service.store.update(arena.key, (c) => {
      const a = requireCharacter(c, '亚瑟');
      a.hp = 44;
      upsertActiveState(c, a, { name: '力竭:6' });
    });
    expect(arena.ch('亚瑟').conditions).toContain('死亡');
    expect(arena.ch('亚瑟').hp).toBe(0);
  });

  it('syncs bare legacy conditions=["力竭:5"] on setRuleset(5r) and startInitiative so movementSpeedInfo without campaign uses 5R math', () => {
    const adv = new AdventureLibrary().get('sunken-bell')!;
    const c = createCampaign('g:legacy-exh', adv, 1000);
    upsertCharacter(c, { name: '旧旅人', speed: 30, maxHp: 30 });
    const traveler = requireCharacter(c, '旧旅人');
    traveler.conditions = ['力竭:5'];
    expect(traveler.activeStates).toBeUndefined();
    // 5e default: L5 exhaustion locks speed to 0
    expect(movementSpeedInfo(traveler, 30)).toMatchObject({ baseSpeed: 0, zeroSpeed: true });

    // Switch to 5R: syncs bare condition into activeStates with ruleset:'5r'
    setRuleset(c, '5r');
    expect(movementSpeedInfo(traveler, 30)).toMatchObject({ baseSpeed: 5, zeroSpeed: false });

    // Switch back to 5e: clears ruleset tag so 2014 zero-speed resumes
    setRuleset(c, '5e');
    expect(movementSpeedInfo(traveler, 30)).toMatchObject({ baseSpeed: 0, zeroSpeed: true });

    // Inherited legacy character entering 5R combat directly via startInitiative also syncs
    const c5r = createCampaign('g:direct-5r', adv, 1000, '5r');
    upsertCharacter(c5r, { name: '旧战士', speed: 30, maxHp: 30 });
    const legacyFighter = requireCharacter(c5r, '旧战士');
    legacyFighter.conditions = ['力竭:5'];
    startInitiative(c5r, () => 10, ['旧战士']);
    expect(movementSpeedInfo(legacyFighter, 30)).toMatchObject({ baseSpeed: 5, zeroSpeed: false });
  });

  it('5R Long Rest restores ALL hit dice and lowers exhaustion by 1; 5e Long Rest restores half', () => {
    const adv = new AdventureLibrary().get('sunken-bell')!;
    const c5r = createCampaign('g:rest-5r', adv, 1000, '5r');
    upsertCharacter(c5r, { name: '战士', level: 5, maxHp: 40, hitDie: 'd10' });
    const w5r = requireCharacter(c5r, '战士');
    w5r.hitDiceUsed = 5;
    w5r.hp = 10;
    upsertActiveState(c5r, w5r, { name: '力竭:2' });
    const res5r = rest(c5r, 'long');
    expect(w5r.hitDiceUsed).toBe(0);
    expect(res5r[0]!.lines.join(' ')).toContain('全部回满');
    expect(res5r[0]!.lines.join(' ')).toContain('力竭减轻为 1 级');

    const c5e = createCampaign('g:rest-5e', adv, 1000, '5e');
    upsertCharacter(c5e, { name: '战士', level: 5, maxHp: 40, hitDie: 'd10' });
    const w5e = requireCharacter(c5e, '战士');
    w5e.hitDiceUsed = 5;
    rest(c5e, 'long');
    expect(w5e.hitDiceUsed).toBe(3); // 5 - floor(5/2) = 3
  });

  it('5R Grappled imposes disadvantage attacking non-grappler and normal attacking grappler', () => {
    const arena = create5rArena('5r');
    arena.service.store.update(arena.key, (c) => {
      upsertActiveState(c, requireCharacter(c, '亚瑟'), { name: '擒抱', source: '兽人战士' });
    });
    const c = arena.campaign();
    const vsGrappler = computeAttackStateMods(c, requireCharacter(c, '亚瑟'), requireCharacter(c, '兽人战士'));
    expect(vsGrappler.advantage).toBe('none');
    const vsOther = computeAttackStateMods(c, requireCharacter(c, '亚瑟'), requireCharacter(c, '哥布林巫师'));
    expect(vsOther.advantage).toBe('disadvantage');
    expect(vsOther.disadvReasons.some((r) => r.includes('擒抱'))).toBe(true);

    // Unbound grappled source emits reminder note
    arena.service.store.update(arena.key, (c2) => {
      const a = requireCharacter(c2, '亚瑟');
      a.activeStates = [];
      a.conditions = ['擒抱'];
    });
    const unbound = computeAttackStateMods(arena.campaign(), arena.ch('亚瑟'), arena.ch('哥布林巫师'));
    expect(unbound.notes.some((n) => n.includes('未记擒抱源'))).toBe(true);
  });

  it('5R Great Weapon Fighting treats 1 and 2 as 3 without rerolling (5e still rerolls)', () => {
    const arena = create5rArena('5r');
    const arthur = arena.ch('亚瑟');
    const gs = arthur.weapons!.find((w) => w.name === '巨剑')!;
    const seq5r = [1, 2, 1]; // 2d6 weapon dice (1->3, 2->3) + extra 1d6 (stays 1, NOT floored)
    const floor = greatWeaponRoller(() => seq5r.shift()!, 2, '5r');
    expect(floor.roller(6)).toBe(3);
    expect(floor.roller(6)).toBe(3);
    expect(floor.roller(6)).toBe(1);
    expect(floor.changes).toEqual(['1→3', '2→3']);

    const dmgSeq = [1, 2, 1];
    const res5r = rollAttackDamage(arthur, gs, '2d6+4+1d6', false, () => dmgSeq.shift()!, '5r');
    expect(res5r.total).toBe(3 + 3 + 4 + 1);
    expect(res5r.detail).toContain('5R 巨武器战斗 1/2 算 3');
    expect(dmgSeq.length).toBe(0); // consumed exact 3 rolls, no rerolls

    // 5e still rerolls 1/2
    const dmgSeq5e = [1, 6, 2, 5];
    const res5e = rollAttackDamage(arthur, gs, '2d6+4', false, () => dmgSeq5e.shift()!, '5e');
    expect(res5e.total).toBe(6 + 5 + 4);
    expect(res5e.detail).toContain('巨武器战斗重投');

    // Explicit ranged + twoHanded weapon (e.g. heavy crossbow) must NOT trigger GWF
    const heavyCrossbow = { name: '重弩', damage: '1d10', ability: 'dex' as const, ranged: true, twoHanded: true };
    const bowSeq = [1];
    const bowRes = rollAttackDamage(arthur, heavyCrossbow, '1d10+1', false, () => bowSeq.shift()!, '5r');
    expect(bowRes.total).toBe(2);
    expect(bowRes.detail).not.toContain('巨武器战斗');
  });

  it('5R Divine Favor is non-concentration, Healing Potion uses bonus action, and Bloodied is annotated at <= half HP', async () => {
    const arena = create5rArena('5r');
    arena.rolls.push(20, 15, 10, 5);
    await arena.startCombat();

    // Verify Divine Favor is non-concentration in 5R (does not break existing Bless concentration!)
    expect(isDefaultConcentrationState(arena.campaign(), '神恩')).toBe(false);
    await arena.call('dnd_resource', { action: 'use', character: '亚瑟', resource: '1环法术位', apply_state: '祝福术' });
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P1' });
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P2' });
    await arena.call('dnd_initiative', { action: 'next' });
    await arena.call('dnd_initiative', { action: 'next' });
    const dfOut = await arena.call('dnd_resource', { action: 'use', character: '亚瑟', resource: '1环法术位', apply_state: '神恩' });
    expect(dfOut).not.toContain('专注中断');
    expect(hasCondition(arena.ch('亚瑟'), '祝福术')).toBe(true);
    expect(hasCondition(arena.ch('亚瑟'), '神恩')).toBe(true);

    // Next turn: drink healing potion -> uses bonus action in 5R
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P1' });
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P2' });
    await arena.call('dnd_initiative', { action: 'next' });
    await arena.call('dnd_initiative', { action: 'next' });
    const potOut = await arena.call('dnd_resource', { action: 'use', character: '亚瑟', resource: '治疗药水' });
    expect(potOut).toContain('5R 治疗药水消耗附赠动作');
    expect(arena.campaign().initiative?.turnState?.bonusUsed).toBe('治疗药水');

    // Bloodied annotation at <= floor(maxHp / 2)
    const dmgOut = await arena.call('dnd_apply', { target: '亚瑟', damage: 22 });
    expect(dmgOut).toContain('重伤（Bloodied）');
    expect(isBloodied(arena.ch('亚瑟'), arena.campaign())).toBe(true);
    const ledger = turnLedgerLine(arena.campaign(), { armorClass, canReact, reactionBlocked });
    expect(ledger).toContain('重伤（Bloodied）');

    await arena.call('dnd_apply', { target: '兽人战士', damage: 20 });
    expect(woundLabel(arena.ch('兽人战士'), arena.campaign())).toContain('重伤（Bloodied）');
  });
});

describe('D&D 5R spell slot limit, Divine Smite & Counterspell', () => {
  it('soft-warns on 2nd spell slot per turn (including own-turn reaction & Divine Smite), never warns on slotless cast', async () => {
    const arena = create5rArena('5r');
    arena.rolls.push(20, 15, 10, 5);
    await arena.startCombat();

    // 1st cast with slot (no warning)
    const cast1 = await arena.call('dnd_resource', { action: 'use', character: '亚瑟', resource: '1环法术位', apply_state: '神恩' });
    expect(cast1).not.toContain('5R 施法限制警告');

    // Slotless cast (no warning)
    const freeCast = await arena.call('dnd_resource', { action: 'use', character: '亚瑟', resource: '种族免费施法', apply_state: '妖火', target: '兽人战士' });
    expect(freeCast).not.toContain('5R 施法限制警告');

    // 2nd cast with slot via Divine Smite on_hit -> soft warning for BOTH bonus action & 2nd spell slot!
    arena.rolls.push(18, 4, 4, 5, 5);
    const smiteAtk = await arena.call('dnd_check', {
      character: '亚瑟',
      type: 'attack',
      target: '兽人战士',
      weapon: '长剑',
      declared_by: 'P1',
      on_hit: { name: '至圣斩', damage: '2d8', damage_type: '光耀', spend: '1环法术位' },
    });
    expect(smiteAtk).toContain('5R 施法限制警告');
    expect(smiteAtk).toContain('动作经济提醒');
    expect(arena.ch('亚瑟').resources!['1环法术位']!.current).toBe(2); // soft warning still resolves!

    // Fresh turn: Divine Smite alone consumes bonus action and sets spellSlotCast
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P1' });
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P2' });
    await arena.call('dnd_initiative', { action: 'next' });
    await arena.call('dnd_initiative', { action: 'next' });
    arena.rolls.push(18, 4, 5, 5);
    const cleanSmite = await arena.call('dnd_check', {
      character: '亚瑟',
      type: 'attack',
      target: '兽人战士',
      weapon: '长剑',
      declared_by: 'P1',
      on_hit: { name: '至圣斩', damage: '2d8', damage_type: '光耀', spend: '1环法术位' },
    });
    expect(cleanSmite).not.toContain('5R 施法限制警告');
    expect(arena.campaign().initiative?.turnState?.bonusUsed).toBe('至圣斩');
    expect(arena.campaign().initiative?.turnState?.spellSlotCast).toBe('至圣斩');

    // Own-turn reaction spell using a spell slot warns on 2nd slot
    const ownTurnRx = await arena.call('dnd_resource', {
      action: 'use',
      character: '亚瑟',
      resource: '1环法术位',
      action_cost: 'reaction',
    });
    expect(ownTurnRx).toContain('5R 施法限制警告');

    // Unnamed on_hit (defaults to 命中追加) with spell slot + radiant damage also tracks 5R Smite bonus & slot warning
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P1' });
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P2' });
    await arena.call('dnd_initiative', { action: 'next' });
    await arena.call('dnd_resource', { action: 'use', character: '亚瑟', resource: '2环法术位', apply_state: '神恩' });
    arena.rolls.push(18, 4, 5, 5);
    const unnamedSmite = await arena.call('dnd_check', {
      character: '亚瑟',
      type: 'attack',
      target: '哥布林巫师',
      weapon: '长剑',
      declared_by: 'P1',
      on_hit: { damage: '2d8', damage_type: '光耀', spend: '2环法术位' },
    });
    expect(unnamedSmite).toContain('5R 施法限制警告');
    expect(unnamedSmite).toContain('动作经济提醒');
  });

  it('5R Counterspell uses target CON save (with state mods) and auto-refunds casterSpentSlot on failure', async () => {
    const arena = create5rArena('5r');
    // Put 艾琳 and 哥布林巫师 in combat; give 哥布林巫师 1 level of 5R exhaustion (-2 to CON save)
    arena.service.store.update(arena.key, (c) => {
      upsertActiveState(c, requireCharacter(c, '哥布林巫师'), { name: '力竭:1' });
    });
    // 哥布林巫师 goes first (init 20), 艾琳 second (init 10)
    arena.rolls.push(10, 20);
    await arena.startCombat(['艾琳', '哥布林巫师']);

    // 哥布林巫师 casts Fireball spending 3环法术位 -> auto-holds for 艾琳 Counterspell!
    arena.rolls.push(3, 3, 3, 3, 3, 3, 3, 3, 10); // 8d6 damage + 艾琳 DEX save
    const castOut = await arena.call('dnd_check', {
      character: '哥布林巫师',
      type: 'save',
      ability: 'dex',
      dc: 14,
      spell_name: '火球术',
      spend: '3环法术位',
      damage: '8d6',
      damage_type: '火焰',
      targets: [{ name: '艾琳' }],
    });
    expect(castOut).toContain('法术反制');
    expect(arena.ch('哥布林巫师').resources!['3环法术位']!.current).toBe(1);
    expect(arena.campaign().initiative?.pending?.casterSpentSlot).toEqual({ key: '3环法术位', amount: 1 });

    // 艾琳's spell DC = 8 + 3 (prof L5) + 4 (INT 18) = 15.
    // 哥布林巫师 CON 10 (+0), 5R Exhaustion L1 (-2). Roll 16 -> 16 - 2 = 14 < 15 -> FAILS!
    arena.rolls.push(16);
    const counterOut = await arena.call('dnd_apply', {
      target: '哥布林巫师',
      reaction: { by: '艾琳', name: '法术反制', slot_level: 3, dm_override: true },
      settle: true,
    });
    expect(counterOut).toContain('5R 法术反制（DC 15）');
    expect(counterOut).toContain('力竭:1(-2)');
    expect(counterOut).toContain('失败，原法术失效');
    expect(counterOut).toContain('已自动退还 哥布林巫师 的「3环法术位」（1→2/2）');
    // Slot was refunded!
    expect(arena.ch('哥布林巫师').resources!['3环法术位']!.current).toBe(2);
    // 艾琳 took no damage
    expect(arena.ch('艾琳').hp).toBe(30);
  });

  it('5R Counterspell prompts not to deduct slot when caster did not pre-spend, and lets spell succeed on passed CON save', async () => {
    const arena = create5rArena('5r');
    arena.rolls.push(10, 20);
    await arena.startCombat(['艾琳', '哥布林巫师']);

    // Cast without spend
    arena.rolls.push(4, 4, 4, 12);
    await arena.call('dnd_check', {
      character: '哥布林巫师',
      type: 'save',
      ability: 'dex',
      dc: 14,
      spell_name: '燃烧之手',
      spell_level: 1,
      damage: '3d6',
      damage_type: '火焰',
      targets: [{ name: '艾琳' }],
    });

    // Save fails (roll 5 vs custom save_dc 16)
    arena.rolls.push(5);
    const outFail = await arena.call('dnd_apply', {
      target: '哥布林巫师',
      reaction: { by: '艾琳', name: '法术反制', save_dc: 16, dm_override: true },
      settle: true,
    });
    expect(outFail).toContain('请勿扣除');
    expect(arena.ch('艾琳').hp).toBe(30);

    // Next round: save succeeds -> spell is NOT countered!
    await arena.call('dnd_initiative', { action: 'next' });
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P2' });
    arena.rolls.push(4, 4, 4, 5); // 12 fire dmg, 艾琳 fails DEX save
    await arena.call('dnd_check', {
      character: '哥布林巫师',
      type: 'save',
      ability: 'dex',
      dc: 14,
      spell_name: '燃烧之手',
      spell_level: 1,
      damage: '3d6',
      damage_type: '火焰',
      targets: [{ name: '艾琳' }],
    });
    arena.rolls.push(18); // CON save 18 >= 15 -> passes!
    const outPass = await arena.call('dnd_apply', {
      target: '哥布林巫师',
      reaction: { by: '艾琳', name: '法术反制', dm_override: true },
      settle: true,
    });
    expect(outPass).toContain('成功，未被反制');
    expect(arena.ch('艾琳').hp).toBe(18);
  });
});

describe('D&D 5R Weapon Mastery (all 8 properties + pending reaction timing + 5e ignore)', () => {
  it('Graze deals ability mod on miss (including natural 1), respects defense & skip_mastery, and fires AFTER Shield turns hit into miss', async () => {
    const arena = create5rArena('5r');
    arena.rolls.push(20, 15, 10, 5);
    await arena.startCombat();

    // 1. Natural 1 miss with Graze greatsword (STR +4) -> deals 4 damage!
    arena.rolls.push(1);
    const nat1Out = await arena.call('dnd_check', {
      character: '亚瑟',
      type: 'attack',
      target: '兽人战士',
      weapon: '巨剑',
      damage_type: '挥砍',
      declared_by: 'P1',
    });
    expect(nat1Out).toContain('擦伤(Graze)');
    expect(arena.ch('兽人战士').hp).toBe(36); // 40 - 4

    // 2. Miss with resistance (opens Guided Strike window because natural 2 != 1 -> Graze must NOT fire before settle!)
    arena.rolls.push(2);
    const resHold = await arena.call('dnd_check', {
      character: '亚瑟',
      type: 'attack',
      target: '兽人战士',
      weapon: '巨剑',
      damage_type: '挥砍',
      defense: 'resistant',
      declared_by: 'P1',
    });
    expect(resHold).toContain('待结算');
    expect(arena.ch('兽人战士').hp).toBe(36); // NOT grazed yet before settle!
    const resOut = await arena.call('dnd_apply', {
      target: '兽人战士',
      decline: ['亚瑟'],
      settle: true,
    });
    expect(resOut).toContain('抗性 → 2');
    expect(arena.ch('兽人战士').hp).toBe(34);

    // 3. skip_mastery=true skips Graze (natural 1 settles immediately)
    arena.rolls.push(1);
    const skipOut = await arena.call('dnd_check', {
      character: '亚瑟',
      type: 'attack',
      target: '兽人战士',
      weapon: '巨剑',
      skip_mastery: true,
      declared_by: 'P1',
    });
    expect(skipOut).not.toContain('擦伤(Graze)');
    expect(arena.ch('兽人战士').hp).toBe(34);

    // 4. Pending window: hit turned into MISS by Shield -> triggers Graze ONLY upon settle!
    // Give 兽人战士 a weapon with Graze and attack 艾琳 (AC 14, has Shield!)
    arena.service.store.update(arena.key, (c) => {
      requireCharacter(c, '兽人战士').weapons = [{ name: '重剑', damage: '2d6', mastery: 'graze' }];
    });
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P1' });
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P2' });
    // 兽人战士 STR 16 (+3), prof +2 => +5. Roll 10 => 15 >= AC 14 (HIT! Opens Shield window for 艾琳)
    arena.rolls.push(10, 4, 4);
    const holdOut = await arena.call('dnd_check', {
      character: '兽人战士',
      type: 'attack',
      target: '艾琳',
      weapon: '重剑',
      damage_type: '挥砍',
    });
    expect(holdOut).toContain('待结算');
    expect(arena.ch('艾琳').hp).toBe(30); // Not damaged yet!

    // 艾琳 uses Shield (+5 AC -> 19) -> turns 15 into MISS -> settle triggers Graze (3 damage)!
    const grant = arena.service.store.update(arena.key, (c) => chooseReaction(c, c.initiative!.pending!, 'P2', '艾琳', '护盾术')!);
    const settleOut = await arena.call('dnd_apply', {
      target: '艾琳',
      reaction: { by: '艾琳', name: '护盾术', authorization: grant.authorization },
      settle: true,
    });
    expect(settleOut).toContain('未命中');
    expect(settleOut).toContain('擦伤(Graze)');
    expect(arena.ch('艾琳').hp).toBe(27); // 30 - 3 (STR +3)
  });

  it('Guided Strike turning miss into hit fires Vex on settle (not before), Vex grants advantage on next attack and expires at end of attacker next turn', async () => {
    const arena = create5rArena('5r');
    arena.rolls.push(20, 10);
    await arena.startCombat(['亚瑟', '兽人战士']);

    // 亚瑟 attacks with Vex 细剑 (DEX +1, prof +3 = +4). Roll 5 => 9 vs AC 14 (MISS! Opens Guided Strike window!)
    arena.rolls.push(5);
    const missHold = await arena.call('dnd_check', {
      character: '亚瑟',
      type: 'attack',
      target: '兽人战士',
      weapon: '细剑',
      declared_by: 'P1',
    });
    expect(missHold).toContain('待结算');
    expect(hasCondition(arena.ch('兽人战士'), '扰敌')).toBe(false); // NOT triggered before settle!

    // Use Guided Strike (+10 -> 19 HIT!) and settle -> Vex applies!
    const grant = arena.service.store.update(arena.key, (c) => chooseReaction(c, c.initiative!.pending!, 'P1', '亚瑟', '导引打击')!);
    arena.rolls.push(5); // damage 1d8
    const settleHit = await arena.call('dnd_apply', {
      target: '兽人战士',
      reaction: { by: '亚瑟', name: '导引打击', attack_mod: '+10', authorization: grant.authorization },
      settle: true,
    });
    expect(settleHit).toContain('扰敌(Vex)');
    expect(hasCondition(arena.ch('兽人战士'), '扰敌')).toBe(true);

    // End Round 1 亚瑟 turn -> 扰敌 MUST STILL persist into Round 2 亚瑟 turn!
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P1' });
    expect(hasCondition(arena.ch('兽人战士'), '扰敌')).toBe(true);
    await arena.call('dnd_initiative', { action: 'next' });
    expect(hasCondition(arena.ch('兽人战士'), '扰敌')).toBe(true);

    // 亚瑟 attacks 兽人战士 in Round 2 -> gets Vex advantage and consumes it!
    // Use longsword (Sap) so it won't re-apply Vex
    arena.rolls.push(4, 16, 6); // adv: 4 vs 16 -> 16 hits!
    const advAtk = await arena.call('dnd_check', {
      character: '亚瑟',
      type: 'attack',
      target: '兽人战士',
      weapon: '长剑',
      declared_by: 'P1',
    });
    expect(advAtk).toContain('扰敌(优)');
    expect(hasCondition(arena.ch('兽人战士'), '扰敌')).toBe(false); // consumed!
    expect(hasCondition(arena.ch('兽人战士'), '削弱')).toBe(true); // Sap applied!

    // End Round 2 亚瑟 turn -> 兽人战士 attacks with Sap disadvantage and consumes Sap
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P1' });
    arena.rolls.push(19, 3); // disadv -> 3 misses!
    const sapAtk = await arena.call('dnd_check', {
      character: '兽人战士',
      type: 'attack',
      target: '亚瑟',
    });
    expect(sapAtk).toContain('削弱(劣)');
    expect(hasCondition(arena.ch('兽人战士'), '削弱')).toBe(false);
  });

  it('Slow (-10ft non-stacking), Topple (CON save -> Prone, skips if prone/immune/skip_mastery), Push (size check + hint, no forced move), Cleave (strips +mod, 1/turn), Nick (ledger without bonus)', async () => {
    const arena = create5rArena('5r');
    arena.service.store.update(arena.key, (c) => {
      const orc = requireCharacter(c, '兽人战士');
      orc.maxHp = 120;
      orc.hp = 120;
      const gob = requireCharacter(c, '哥布林巫师');
      gob.maxHp = 100;
      gob.hp = 100;
    });
    arena.rolls.push(20, 10, 5);
    await arena.startCombat(['亚瑟', '兽人战士', '哥布林巫师']);

    // Slow (长弓)
    arena.rolls.push(15, 5);
    const slowOut = await arena.call('dnd_check', { character: '亚瑟', type: 'attack', target: '兽人战士', weapon: '长弓', declared_by: 'P1' });
    expect(slowOut).toContain('缓速(Slow)');
    expect(movementSpeedInfo(arena.ch('兽人战士'), 30, undefined, arena.campaign()).baseSpeed).toBe(20);
    // Hitting again does NOT stack -10ft
    arena.rolls.push(15, 4);
    await arena.call('dnd_check', { character: '亚瑟', type: 'attack', target: '兽人战士', weapon: '长弓', declared_by: 'P1' });
    expect(movementSpeedInfo(arena.ch('兽人战士'), 30, undefined, arena.campaign()).baseSpeed).toBe(20);

    // Topple with skip_mastery=true skips CON save
    arena.rolls.push(15, 4);
    const toppleSkip = await arena.call('dnd_check', { character: '亚瑟', type: 'attack', target: '兽人战士', weapon: '战锤', skip_mastery: true, declared_by: 'P1' });
    expect(toppleSkip).not.toContain('击倒(Topple)');
    expect(hasCondition(arena.ch('兽人战士'), '倒地')).toBe(false);

    // Topple (战锤): DC = 8 + 4(STR) + 3(prof) = 15. Orc CON +2, roll 10 => 12 < 15 -> Prone!
    arena.rolls.push(15, 5, 10);
    const toppleOut = await arena.call('dnd_check', { character: '亚瑟', type: 'attack', target: '兽人战士', weapon: '战锤', declared_by: 'P1' });
    expect(toppleOut).toContain('击倒(Topple)');
    expect(toppleOut).toContain('DC 15');
    expect(toppleOut).toContain('陷入「倒地」');
    expect(hasCondition(arena.ch('兽人战士'), '倒地')).toBe(true);

    // Topple on already prone target -> auto-skips save!
    arena.rolls.push(15, 15, 4);
    const toppleAgain = await arena.call('dnd_check', { character: '亚瑟', type: 'attack', target: '兽人战士', weapon: '战锤', declared_by: 'P1' });
    expect(toppleAgain).toContain('已处于倒地，自动跳过');

    // Topple on prone-immune target -> auto-skips save!
    arena.service.store.update(arena.key, (c) => {
      requireCharacter(c, '哥布林巫师').conditionImmunities = ['倒地'];
    });
    arena.rolls.push(15, 4);
    const toppleImmune = await arena.call('dnd_check', { character: '亚瑟', type: 'attack', target: '哥布林巫师', weapon: '战锤', declared_by: 'P1' });
    expect(toppleImmune).toContain('免疫倒地，自动跳过');
    expect(hasCondition(arena.ch('哥布林巫师'), '倒地')).toBe(false);

    // Push (巨锤): medium target -> prints push hint, does NOT move position
    arena.rolls.push(15, 15, 4, 4);
    const pushOut = await arena.call('dnd_check', { character: '亚瑟', type: 'attack', target: '兽人战士', weapon: '巨锤', declared_by: 'P1' });
    expect(pushOut).toContain('推击(Push)');
    expect(pushOut).toContain('推离至多 10 尺');
    expect(pushOut).toContain('不自动强移');

    // Push on Huge target -> rejected
    arena.service.store.update(arena.key, (c) => {
      requireCharacter(c, '哥布林巫师').size = 'huge';
    });
    arena.rolls.push(15, 4, 4);
    const pushHuge = await arena.call('dnd_check', { character: '亚瑟', type: 'attack', target: '哥布林巫师', weapon: '巨锤', declared_by: 'P1' });
    expect(pushHuge).toContain('超过大型');

    // Cleave (巨斧): first hit prompts Cleave; cleave=true strips +4 STR mod and enforces 1/turn
    expect(weaponDamage(arena.ch('亚瑟'), arena.ch('亚瑟').weapons!.find((w) => w.name === '巨斧')!, { omitPositiveAbilityMod: true })).toBe('1d12');
    arena.rolls.push(15, 6); // 6+4=10
    const cleavePrompt = await arena.call('dnd_check', { character: '亚瑟', type: 'attack', target: '哥布林巫师', weapon: '巨斧', declared_by: 'P1' });
    expect(cleavePrompt).toContain('顺劈(Cleave)');

    const hpBefore = arena.ch('哥布林巫师').hp;
    arena.rolls.push(15, 5); // cleave=true -> only 5 (NO +4 STR mod!)
    const cleaveFollow = await arena.call('dnd_check', { character: '亚瑟', type: 'attack', target: '哥布林巫师', weapon: '巨斧', cleave: true, declared_by: 'P1' });
    expect(cleaveFollow).not.toContain('+4');
    expect(arena.ch('哥布林巫师').hp).toBe(hpBefore - 5);
    await expect(arena.call('dnd_check', { character: '亚瑟', type: 'attack', target: '哥布林巫师', weapon: '巨斧', cleave: true, declared_by: 'P1' }))
      .rejects.toThrow(/已使用过「顺劈/);

    // Nick (弯刀): writes to turn ledger without consuming bonus action
    arena.rolls.push(15, 4);
    const nickOut = await arena.call('dnd_check', { character: '亚瑟', type: 'attack', target: '哥布林巫师', weapon: '弯刀', declared_by: 'P1' });
    expect(nickOut).toContain('迅击(Nick)');
    expect(nickOut).toContain('迅击(不占附赠)');
    expect(arena.campaign().initiative?.turnState?.nickUsed).toBe(true);
    expect(arena.campaign().initiative?.turnState?.bonusUsed).toBeUndefined();

    // Slow expires at start of attacker's next turn
    await arena.call('dnd_initiative', { action: 'next', declared_by: 'P1' }); // -> 兽人战士
    expect(hasCondition(arena.ch('兽人战士'), '缓速')).toBe(true);
    await arena.call('dnd_initiative', { action: 'next' }); // -> 哥布林巫师
    await arena.call('dnd_initiative', { action: 'next' }); // -> 亚瑟 (Round 2)
    expect(hasCondition(arena.ch('兽人战士'), '缓速')).toBe(false);
  });

  it('supports configuring weapon mastery in Chinese via dnd_character and displays it on sheet', async () => {
    const arena = create5rArena('5r');
    const out = await arena.call('dnd_character', {
      action: 'update',
      name: '亚瑟',
      weapons: [{ name: '月刃大剑', damage: '2d6', two_handed: true, mastery: '擦伤' }],
    });
    expect(out).toContain('精通:擦伤');
    expect(arena.ch('亚瑟').weapons?.[0]?.mastery).toBe('graze');
  });

  it('ignores Weapon.mastery completely in 5e campaigns', async () => {
    const arena5e = create5rArena('5e');
    arena5e.rolls.push(20, 10);
    await arena5e.startCombat(['亚瑟', '兽人战士']);
    arena5e.rolls.push(1); // Natural 1 miss with Graze weapon -> NO Graze in 5e!
    const out = await arena5e.call('dnd_check', { character: '亚瑟', type: 'attack', target: '兽人战士', weapon: '巨剑', declared_by: 'P1' });
    expect(out).not.toContain('擦伤');
    expect(arena5e.ch('兽人战士').hp).toBe(40);
  });
});

describe('5R SRD monster creation bridge (offline fetcher)', () => {
  it('creates 5R monster input via lookupSrdForRuleset and marks fallback when 2024 fails', async () => {
    const mock2024Fetcher: SrdFetcher = async (url) => {
      if (url.includes('open5e.com/v2/creatures')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            results: [{
              key: 'srd-2024_goblin-warrior',
              name: 'Goblin',
              armor_class: 15,
              hit_points: 10,
              ability_scores: { str: 8, dex: 15, con: 10, int: 10, wis: 8, cha: 8 },
              actions: [{ name: 'Scimitar', desc: 'Melee Attack Roll: +4 to hit, reach 5 ft. Hit: 5 (1d6 + 2) Slashing damage.' }],
              size: { name: 'Small' },
              speed: { walk: 30 },
            }],
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const res = await requireSrdMonsterInput('地精', '5r', { fetcher: mock2024Fetcher });
    expect(res.fallbackFrom5r).toBe(false);
    expect(res.input.ac).toBe(15);
    expect(res.input.maxHp).toBe(10);
    expect(res.input.attackBonus).toBe(4);
    expect(res.input.damage).toBe('1d6+2');
  });
});
