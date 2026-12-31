import { chooseReaction } from './pending-attack.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AdventureLibrary } from './adventure.ts';
import { CampaignStore, requireCharacter, upsertCharacter } from './campaign.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { registerDndTools } from '../plugins/dnd/dnd-tools.ts';

type Tool = { name: string; execute(args: unknown, exec: { agent?: unknown }): Promise<{ text: string }> };

function table() {
  const root = mkdtempSync(join(tmpdir(), 'dnd-chain-'));
  const rolls: number[] = [];
  const roller = vi.fn((sides: number) => rolls.shift() ?? Math.min(sides, 4));
  const service = new DndService({ store: new CampaignStore(root), library: new AdventureLibrary(), mapDir: root, roller });
  const key = 'group:G';
  service.start(key, 'sunken-bell', false);
  service.store.update(key, (c) => {
    upsertCharacter(c, { name: '甲', playerId: 'P1', level: 5, maxHp: 40, abilities: { str: 18 }, traits: ['巨武器战斗'], weapons: [{ name: '大剑', damage: '2d6', twoHanded: true }] });
    upsertCharacter(c, { name: '乙', maxHp: 40 });
    upsertCharacter(c, { name: '狼', kind: 'monster', maxHp: 100, ac: 12, room: c.currentRoom });
    requireCharacter(c, '甲').resources = { '1环法术位': { current: 3, max: 3, reset: 'long' } };
    c.initiative = { round: 1, turn: 0, order: [{ name: '甲', init: 20 }, { name: '狼', init: 10 }] };
  });
  const tools = new Map<string, Tool>();
  registerDndTools({ get: () => ({ register: (t: Tool) => tools.set(t.name, t) }) } as never, {
    service, manager: { findByAgent: () => ({ sessionKey: key, recentSenders: [{ id: 'P1', at: Date.now() }] }) } as never,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, sendImage: vi.fn(),
  });
  const call = async (name: string, args: object) => (await tools.get(name)!.execute(args, { agent: {} })).text;
  const campaign = () => service.store.load(key)!;
  const consent = (by: string, skill: string): string => service.store.update(key, (c) => {
    const p = c.initiative!.pending ?? c.initiative!.movement!;
    const existing = p.claimed.find((r) => r.character === by && r.reaction === skill)?.authorization;
    return existing ?? chooseReaction(c, p, c.characters.find((ch) => ch.name === by)!.playerId!, by, skill)!.authorization!;
  }, '测试：玩家本人明确选择');
  const char = (name = '甲') => requireCharacter(campaign(), name);
  const onHit = { name: '至圣斩', damage: '2d8', damage_type: '光耀', spend: '1环法术位' };
  const attack = (extra = {}) => call('dnd_check', { type: 'attack', character: '甲', target: '狼', weapon: '大剑', declared_by: 'P1', on_hit: onHit, ...extra });
  return { consent, service, key, rolls, roller, call, campaign, char, attack, onHit };
}

describe('逐目标祝福骰', () => {
  it('只给指定目标加骰，不影响同一效果里的敌人；省掉单独 dnd_roll', async () => {
    const t = table();
    t.rolls.push(2, 12, 9);
    const text = await t.call('dnd_check', { type: 'save', character: '陷阱', ability: '敏捷', dc: 14, targets: [{ name: '甲', bonus_dice: '1d4' }, { name: '狼' }] });
    expect(text).toContain('甲 d20[12] + 2 = 14（含 1d4[2] = 2） → 成功');
    expect(text).toContain('狼 d20[9] = 9 → 失败');
    expect(t.roller).toHaveBeenCalledTimes(3);
  });

  it('目标可覆盖公共加骰或明确禁用，目标各自掷一次', async () => {
    const t = table();
    t.rolls.push(2, 10, 7, 10, 10);
    const text = await t.call('dnd_check', { type: 'save', character: '陷阱', ability: '体质', bonus_dice: '1d4', targets: [{ name: '甲' }, { name: '乙', bonus_dice: '1d8' }, { name: '狼', bonus_dice: '' }] });
    expect(text).toContain('1d4[2]');
    expect(text).toContain('1d8[7]');
    expect(text.split('\n').find((line) => line.startsWith('- 狼'))).not.toContain('含');
  });
});

function multiattack(t: ReturnType<typeof table>, attacks: unknown[], extra: Record<string, unknown> = {}) {
  return t.call('dnd_check', { type: 'attack', character: '甲', target: '狼', declared_by: 'P1', attacks, ...extra });
}

describe('同一目标的多段攻击', () => {
  it('各自掷命中、独立结算附伤与重击，汇总结果并可按单击撤销', async () => {
    const t = table();
    t.service.store.update(t.key, (c) => { requireCharacter(c, '狼').conditions = ['狂暴']; });
    t.rolls.push(10, 6, 3, 1, 20, 1, 5);
    const text = await multiattack(t, [
      { damage: '1d6+2', damage_type: '挥砍', riders: [{ damage: '1d4', damage_type: '火焰' }] },
      { damage: '1d6' },
      { damage: '1d6+3', damage_type: '雷鸣' },
    ]);
    expect(t.roller.mock.calls.map(([sides]) => sides)).toEqual([20, 6, 4, 20, 20, 6, 6]);
    expect(text).toContain('已结 3/3 击，命中 2 击，伤害合计 16');
    expect(text).toContain('附伤「火焰」1d4[3]');
    expect(text).toContain('伤害 2d6[1,5] + 3 = 9');
    expect(text).not.toMatch(/狼 HP|vs AC/);
    expect(t.char('狼').hp).toBe(84);
    expect(t.campaign().initiative!.turnState!.attacks).toBe(3);
    const roll = /【第 3\/3 击】[^\n]*#(R\d+)/.exec(text)?.[1];
    expect(roll).toBeDefined();
    await t.call('dnd_undo', { action: 'undo', roll });
    expect(t.char('狼').hp).toBe(93);
    expect(t.campaign().initiative!.turnState!.attacks).toBe(2);
  });

  it('同一武器可省略伤害，目标倒下后不掷下一击', async () => {
    const t = table();
    t.service.store.update(t.key, (c) => { requireCharacter(c, '狼').hp = 4; });
    t.rolls.push(10, 4, 4, 20);
    const text = await multiattack(t, [{}, {}], { weapon: '大剑' });
    expect(text).toContain('已结 1/2 击，命中 1 击，伤害合计 12');
    expect(text).toContain('目标已倒下；后续 1 击未掷');
    expect(t.char('狼').hp).toBe(0);
    expect(t.rolls).toEqual([20]);
  });

  it('中途挂起真实反应窗口，待结算这一击和之后的攻击都不提前扣血', async () => {
    const t = table();
    t.service.store.update(t.key, (c) => {
      const target = requireCharacter(c, '乙');
      target.playerId = 'P2';
      target.reactions = [{ name: '护盾术', when: 'attacked', resource: '1环法术位' }];
      target.resources = { '1环法术位': { current: 1, max: 1, reset: 'long' } };
      c.initiative!.order.push({ name: '乙', init: 5 });
    });
    t.rolls.push(1, 15, 4, 20);
    const attacks = [{ damage: '5' }, { damage: '6', riders: [{ damage: '1d6', damage_type: '火焰' }] }, { damage: '7' }];
    const text = await multiattack(t, attacks, { target: '乙' });
    expect(text).toContain('已结 1/3 击，命中 0 击，伤害合计 0');
    expect(text).toMatch(/#R\d+ 待结算，先处理反应窗口；后续 1 击未掷/);
    expect(t.char('乙').hp).toBe(40);
    const pending = t.campaign().initiative!.pending;
    expect(pending).toMatchObject({ target: '乙', riders: [{ damageType: '火焰', rawDamage: 4 }] });
    await expect(multiattack(t, attacks, { target: '乙' })).rejects.toThrow('待结算');
    expect(t.rolls).toEqual([20]);
    const authorization = t.consent('乙', '护盾术');
    await t.call('dnd_apply', { target: '乙', reaction: { by: '乙', name: '护盾术', authorization, ac_mod: 5 }, settle: true });
    expect(t.char('乙').hp).toBe(30);
    expect(t.rolls).toEqual([20]);
  });

  it.each(['状态', '区域'])('命中后在专注%s的豁免处停止', async (effect) => {
    const t = table();
    t.service.store.update(t.key, (c) => {
      if (effect === '区域') {
        c.initiative!.zones = [{ id: 'fog', name: '云雾术', room: c.currentRoom, shape: 'sphere', x: 5, y: 5, radius: 20, source: '狼', concentration: true }];
      } else {
        requireCharacter(c, '狼').activeStates = [{ name: '祝福术', source: '狼', concentration: true }];
      }
    });
    t.rolls.push(12, 20);
    const text = await multiattack(t, [{ damage: '6' }, { damage: '8' }]);
    expect(text).toContain('需过体质专注豁免 DC 10');
    expect(text).toContain('先结算本击触发的专注豁免；后续 1 击未掷');
    expect(t.char('狼').hp).toBe(94);
    expect(t.rolls).toEqual([20]);
  });

  it.each([
    { attacks: [{ damage: '5' }, { damage: '错误' }] },
    { attacks: [{ damage: '5' }, { damage: '60d6' }] },
    { attacks: [{ damage: '5' }, { damage: '5', riders: [{ damage: '5' }] }] },
    { spend: '1环法术位' }, { hold: true }, { reaction: true }, { type: 'save' }, { declared_by: 'P2' },
  ])('拒绝非法批次、越权或需要逐击授权的参数，零掷骰零落盘：%j', async (extra) => {
    const t = table(), before = t.campaign();
    const snapshots = t.service.store.snapshots(t.key);
    await expect(multiattack(t, [{ damage: '5' }, { damage: '5' }], extra)).rejects.toThrow();
    expect(t.campaign()).toEqual(before);
    expect(t.service.store.snapshots(t.key)).toEqual(snapshots);
    expect(t.roller).not.toHaveBeenCalled();
  });
});

describe('普通批量结算', () => {
  it('公共伤害只掷一次，逐目标抗性、临时生命和覆写数值生效，怪物数值保密', async () => {
    const t = table();
    t.service.store.update(t.key, (c) => { requireCharacter(c, '甲').tempHp = 3; });
    t.rolls.push(4, 5);
    const text = await t.call('dnd_apply', { damage_roll: '2d6', damage_type: '火焰', targets: [{ name: '甲', defense: 'resistant' }, { name: '乙', defense: 'immune' }, { name: '狼', damage: 12 }] });
    expect(t.char()).toMatchObject({ hp: 39, tempHp: 0 });
    expect(t.char('乙').hp).toBe(40);
    expect(t.char('狼').hp).toBe(88);
    expect(t.roller).toHaveBeenCalledTimes(2);
    expect(text).toContain('公共伤害');
    expect(text).not.toMatch(/狼 HP|100|88/);
  });

  it('批量治疗/临时生命/状态一次落盘，单次 undo 整批恢复', async () => {
    const t = table();
    t.service.store.update(t.key, (c) => { requireCharacter(c, '甲').hp = 20; requireCharacter(c, '乙').hp = 25; });
    t.rolls.push(3);
    await t.call('dnd_apply', { heal_roll: '1d4+2', temp_hp: 5, add_conditions: ['祝福'], targets: [{ name: '甲' }, { name: '乙', heal: 2 }] });
    expect(t.char()).toMatchObject({ hp: 25, tempHp: 5, conditions: ['祝福'] });
    expect(t.char('乙')).toMatchObject({ hp: 27, tempHp: 5 });
    await t.call('dnd_undo', { action: 'undo' });
    expect(t.char()).toMatchObject({ hp: 20, tempHp: 0, conditions: [] });
    expect(t.char('乙').hp).toBe(25);
  });

  it.each([
    { targets: [{ name: '甲' }, { name: '不存在' }], damage_roll: '2d6' },
    { targets: [{ name: '甲' }, { name: '甲' }], damage: 5 },
    { targets: [{ name: '甲' }, { name: '乙', heal: -5 }], heal_roll: '1d4' },
    { targets: [{ name: '甲' }], target: '甲', damage: 5 },
  ])('非法批量不掷骰、不落盘：%j', async (args) => {
    const t = table(), before = t.campaign();
    await expect(t.call('dnd_apply', args)).rejects.toThrow();
    expect(t.campaign()).toEqual(before);
    expect(t.roller).not.toHaveBeenCalled();
  });
});

describe('同一击立即结算与挂起后结算', () => {
  it('擦伤也计入连击伤害，触发专注豁免时停止后续攻击', async () => {
    const t = table();
    t.service.store.update(t.key, (c) => {
      c.ruleset = '5r';
      requireCharacter(c, '甲').weapons![0]!.mastery = 'graze';
      requireCharacter(c, '狼').activeStates = [{ name: '祝福术', source: '狼', concentration: true }];
    });
    t.rolls.push(1, 20);
    const text = await multiattack(t, [{}, {}], { weapon: '大剑' });
    expect(text).toContain('已结 1/2 击，命中 0 击，伤害合计 4');
    expect(text).toContain('先结算本击触发的专注豁免；后续 1 击未掷');
    expect(t.char('狼').hp).toBe(96);
    expect(t.rolls).toEqual([20]);
  });

  it.each([
    { args: {}, damage: 2 },
    { args: { ignore_state_mods: true }, damage: 4 },
    { args: { ignore_state_mods: true, defense: 'vulnerable' }, damage: 8 },
  ])('狂暴目标的擦伤沿用攻击的防御判定 $args', async ({ args, damage }) => {
    for (const hold of [false, true]) {
      const t = table();
      t.service.store.update(t.key, (c) => {
        c.ruleset = '5r';
        requireCharacter(c, '甲').weapons![0]!.mastery = 'graze';
        requireCharacter(c, '狼').conditions = ['狂暴'];
      });
      t.rolls.push(1);
      const first = await t.attack({ damage_type: '挥砍', hold, ...args });
      if (hold) expect(t.char('狼').hp).toBe(100);
      const result = hold ? await t.call('dnd_apply', { target: '狼', settle: true }) : first;
      expect(result.match(/擦伤\(Graze\)/g)).toHaveLength(1);
      expect(t.char('狼').hp).toBe(100 - damage);
      expect(t.char().resources!['1环法术位']!.current).toBe(3);
      expect(t.roller).toHaveBeenCalledTimes(1);
    }
  });

  it.each([false, true])('武器、附伤、命中追加各结算一次，hold=%s', async (hold) => {
    const t = table();
    t.service.store.update(t.key, (c) => {
      requireCharacter(c, '甲').weapons![0]!.riders = [{ damage: '1d4', damageType: '火焰' }];
    });
    t.rolls.push(12, 3, 4, 2, 5, 6);
    await t.attack({ hold, defense: 'resistant' });
    if (hold) {
      expect(t.char('狼').hp).toBe(100);
      expect(t.char().resources!['1环法术位']!.current).toBe(3);
      expect(t.roller.mock.calls.flat()).toEqual([20, 6, 6, 4]);
      await t.call('dnd_apply', { target: '狼', settle: true });
      await expect(t.call('dnd_apply', { target: '狼', settle: true })).rejects.toThrow(/没有待结算/);
    }
    expect(t.roller.mock.calls.flat()).toEqual([20, 6, 6, 4, 8, 8]);
    expect(t.char('狼').hp).toBe(82); // 武器 11 减半后 5，火焰 2，光耀 11。
    expect(t.char().resources!['1环法术位']!.current).toBe(2);
    expect(t.campaign().initiative?.pending).toBeUndefined();
  });
});

describe('最终命中才追加并消耗', () => {
  it('未命中不扣资源、不掷伤害；普通命中扣一次，伤害各过抗性后合并一次扣血', async () => {
    const t = table();
    t.rolls.push(1);
    await t.attack();
    expect(t.char().resources!['1环法术位']!.current).toBe(3);
    expect(t.char('狼').hp).toBe(100);
    expect(t.roller).toHaveBeenCalledTimes(1);
    t.rolls.push(10, 3, 4, 5, 6);
    const text = await t.attack({ defense: 'resistant', on_hit: { ...t.onHit, defense: 'resistant' } });
    // 武器 3+4+4=11，抗性后 5；光耀 5+6=11，独立抗性后 5。
    expect(t.char('狼').hp).toBe(90);
    expect(t.char().resources!['1环法术位']!.current).toBe(2);
    expect(text).toContain('至圣斩');
    expect(text).not.toContain('狼 HP');
  });

  it('重击追加骰翻倍，巨武器战斗不会重投至圣斩的 1、2', async () => {
    const t = table();
    t.rolls.push(20, 3, 3, 3, 3, 1, 2, 1, 2);
    const text = await t.attack();
    expect(text).toContain('至圣斩 4d8[1,2,1,2] = 6');
    expect(t.char('狼').hp).toBe(78); // 武器 12+4，光耀 6
    expect(t.roller).toHaveBeenCalledTimes(9);
  });

  it('护盾把命中改成未命中，预授权追加不扣；重掷后按最终重击结算', async () => {
    const t = table();
    t.rolls.push(10, 3, 4);
    await t.attack({ hold: true });
    expect(t.char('狼').hp).toBe(100);
    expect(t.char().resources!['1环法术位']!.current).toBe(3);
    expect(t.campaign().initiative!.pending).toMatchObject({ onHit: { name: '至圣斩' } });
    await t.call('dnd_apply', { target: '狼', reaction: { by: '狼', name: '护盾术', ac_mod: 10 }, settle: true });
    expect(t.char('狼').hp).toBe(100);
    expect(t.char().resources!['1环法术位']!.current).toBe(3);
    t.rolls.push(10, 3, 4);
    await t.attack({ hold_for: [{ by: '甲', name: '时间变幻' }] });
    t.rolls.push(20, 3, 3, 3, 3, 4, 4, 4, 4);
    await t.call('dnd_apply', { target: '狼', reaction: { by: '甲', name: '时间变幻', authorization: t.consent('甲', '时间变幻'), reroll: 'd20' }, declared_by: 'P1', settle: true });
    expect(t.char('狼').hp).toBe(68); // 武器 16，光耀16
    expect(t.char().resources!['1环法术位']!.current).toBe(2);
  });

  it('critical_only 只在最终重击触发；没有资源不追加，基础攻击仍结算', async () => {
    const t = table();
    t.rolls.push(10, 3, 4);
    await t.attack({ on_hit: { ...t.onHit, critical_only: true } });
    expect(t.char().resources!['1环法术位']!.current).toBe(3);
    t.service.store.update(t.key, (c) => { requireCharacter(c, '甲').resources!['1环法术位']!.current = 0; });
    t.rolls.push(10, 3, 4);
    expect(await t.attack()).toContain('已用完');
    expect(t.char('狼').hp).toBe(78);
  });

  it('先校验参数和资源名称；反应窗口里不能用批量结算绕过停止点', async () => {
    const t = table();
    for (const on_hit of [{ ...t.onHit, damage: '坏骰子' }, { ...t.onHit, spend: '不存在' }]) {
      await expect(t.attack({ on_hit })).rejects.toThrow();
    }
    expect(t.roller).not.toHaveBeenCalled();
    await t.attack({ hold: true });
    await expect(t.call('dnd_apply', { targets: [{ name: '狼' }], damage: 12 })).rejects.toThrow('待结算');
  });

  it('追加与武器算同一击：倒地 PC 的重击只记两次死亡豁免失败', async () => {
    const t = table();
    t.service.store.update(t.key, (c) => { const pc = requireCharacter(c, '乙'); pc.hp = 0; pc.conditions = ['昏迷']; pc.deathSaves = { successes: 0, failures: 0 }; });
    t.rolls.push(20, 3, 3, 3, 3, 3, 3, 3, 3);
    await t.attack({ target: '乙' });
    expect(t.char('乙').deathSaves?.failures).toBe(2);
    expect(t.char('乙').conditions).not.toContain('死亡');
  });

  it('光耀追加和武器一起落账，不会先为物理部分触发不死坚韧；落账可完整撤销', async () => {
    const t = table();
    t.service.store.update(t.key, (c) => { const wolf = requireCharacter(c, '狼'); wolf.hp = 10; wolf.traits = ['不死坚韧']; });
    t.rolls.push(10, 3, 4);
    await t.attack({ hold: true });
    t.rolls.push(3, 4);
    await t.call('dnd_apply', { target: '狼', settle: true });
    expect(t.char('狼').conditions).toContain('死亡');
    expect(t.roller).toHaveBeenCalledTimes(5);
    await expect(t.call('dnd_apply', { target: '狼', settle: true })).rejects.toThrow('没有待结算');
    await t.call('dnd_undo', { action: 'undo' });
    expect(t.char('狼').hp).toBe(10);
    expect(t.char().resources!['1环法术位']!.current).toBe(3);
    expect(t.campaign().initiative!.pending).toBeDefined();
  });
});
