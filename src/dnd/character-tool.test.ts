import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AdventureLibrary } from './adventure.ts';
import { CampaignStore, requireCharacter, upsertCharacter } from './campaign.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { registerDndTools } from '../plugins/dnd/dnd-tools.ts';
import { computeExpected5eSlots } from '../plugins/dnd/tools/character.ts';

function table() {
  const root = mkdtempSync(join(tmpdir(), 'dnd-character-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const service = new DndService({ store: new CampaignStore(root), library: new AdventureLibrary(), mapDir: root });
  const key = 'group:test';
  service.start(key, 'sunken-bell', false);
  type Tool = { name: string; execute(args: object, exec: object): Promise<{ text: string }> };
  const tools = new Map<string, Tool>();
  const onPendingAttack = vi.fn();
  registerDndTools({ get: () => ({ register: (tool: Tool) => tools.set(tool.name, tool) }) } as never, {
    service, sendImage: vi.fn(), onPendingAttack,
    manager: { findByAgent: () => ({ sessionKey: key }) } as never,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  });
  const call = async (name: string, args: object) => (await tools.get(name)!.execute(args, { agent: {} })).text;
  const campaign = () => service.store.load(key)!;
  const card = (name: string) => requireCharacter(campaign(), name);
  return { service, key, call, campaign, card, onPendingAttack };
}

it('兼职未注明等级不猜测分配，括号内的分隔符和数字不参与等级计算', () => {
  expect(computeExpected5eSlots('战士/奇械师', 5)).toBeUndefined();
  expect(computeExpected5eSlots('奇械师（1期/2期）3 / 圣武士3', 6)).toEqual({ standard: { 1: 4, 2: 2 } });
});

it('契约升环保留已消耗次数，生命骰补差，未涉及的资源不变', async () => {
  const t = table();
  t.service.store.update(t.key, (c) => upsertCharacter(c, {
    name: '甲', className: '邪术师', level: 4,
    resources: {
      '契约法术位（2环）': { max: 2, current: 1, reset: 'short' },
      '生命骰 d8': { max: 4, current: 2, reset: 'long' },
      药水: { max: 3, current: 0, reset: 'none' },
    },
  }));
  const text = await t.call('dnd_character', { action: 'update', name: '甲', level: 5 });
  expect(text).toContain('契约法术位（2环）→契约法术位（3环） 1/2→1/2');
  expect(t.card('甲').resources).toEqual({
    '契约法术位（3环）': { max: 2, current: 1, reset: 'short' },
    '生命骰 d8': { max: 5, current: 3, reset: 'long' },
    药水: { max: 3, current: 0, reset: 'none' },
  });
});

it('批量更新各自保留旧备注和当前生命，显式的 0、false、空数组清除旧覆盖', async () => {
  const t = table();
  t.service.store.update(t.key, (c) => {
    for (const name of ['甲', '乙']) upsertCharacter(c, {
      name, notes: `${name}的背景；删去`, hp: name === '甲' ? 5 : 0, maxHp: 8, skills: ['stealth'], flySpeed: 60, hover: true,
    });
  });
  await t.call('dnd_character', {
    action: 'update', names: ['甲', '乙'], remove_notes: ['删去'], append_notes: '新增\n新增',
    max_hp_change: 4, skills: [], fly_speed: 0, hover: false,
  });
  for (const name of ['甲', '乙']) {
    const ch = t.card(name);
    expect(ch).toMatchObject({ notes: `${name}的背景\n新增`, maxHp: 12, hp: name === '甲' ? 9 : 0, skills: [] });
    expect(ch.flySpeed).toBeUndefined();
    expect(ch.hover).toBeUndefined();
  }
});

it.each([true, false])('资源施法统一应用标记持续时间与加值，等待法术反制为 %s', async (hold) => {
  const t = table();
  t.service.store.update(t.key, (c) => {
    upsertCharacter(c, { name: '敌法师', kind: 'monster', room: c.currentRoom, resources: {
      '3环法术位': { max: 2, current: 2, reset: 'long' },
    } });
    upsertCharacter(c, { name: '甲', playerId: 'P1', reactions: hold ? [{ name: '法术反制', when: 'foe_casts' }] : [] });
    c.initiative = { round: 1, turn: 0, order: [{ name: '敌法师', init: 20 }, { name: '甲', init: 10 }] };
  });
  await t.call('dnd_resource', {
    action: 'use', character: '敌法师', resource: '3环法术位', apply_state: '猎人印记', target: '甲', rounds: 10, hit_bonus: 2,
  });
  expect(t.onPendingAttack).toHaveBeenCalledTimes(hold ? 1 : 0);
  if (hold) {
    expect(t.card('甲').activeStates).toBeUndefined();
    expect(t.campaign().initiative?.pending).toMatchObject({
      casterSpentSlot: { key: '3环法术位', amount: 1 }, effect: { rounds: 4800, slotLevel: 3, hitBonus: 2 },
    });
    await t.call('dnd_apply', { target: '甲', decline: ['甲'], settle: true });
  }
  expect(t.card('甲').activeStates).toMatchObject([{ name: '猎人印记', roundsLeft: 4800, hitBonus: 2, concentration: true }]);
  expect(t.card('敌法师').resources!['3环法术位']!.current).toBe(1);
});

it('怪物的光环保留结算 DC，例行施法回执只报环级', async () => {
  const t = table();
  t.service.store.update(t.key, (c) => upsertCharacter(c, {
    name: '敌牧师', kind: 'monster', room: c.currentRoom, resources: {
      '3环法术位': { max: 1, current: 1, reset: 'long' },
    },
  }));
  const text = await t.call('dnd_resource', {
    action: 'use', character: '敌牧师', resource: '3环法术位', apply_state: '灵体卫士', save_dc: 17,
  });
  expect(text).toContain('3环施放');
  expect(text).not.toMatch(/DC|17/);
  expect(t.card('敌牧师').activeStates).toMatchObject([{ name: '灵体卫士', saveDc: 17 }]);
});

it('更新摘要报告清空的列表，完整卡片不显示空项，生命骰只展示带骰型的一份', async () => {
  const t = table();
  t.service.store.update(t.key, (c) => upsertCharacter(c, {
    name: '甲', skills: ['stealth'], weapons: [{ name: '长剑', damage: '1d8' }],
    resources: { 生命骰: { max: 2, current: 2, reset: 'long' }, '生命骰 d8': { max: 2, current: 1, reset: 'long' } },
  }));
  const result = await t.call('dnd_character', { action: 'update', name: '甲', skills: [], weapons: [], reactions: [] });
  expect(result).toContain('熟练技能：无\n武器：无\n反应：无');
  const full = await t.call('dnd_character', { action: 'show', name: '甲' });
  expect(full).not.toMatch(/熟练技能：|武器：|反应：/);
  for (const text of [result, full]) {
    expect(text).toContain('生命骰 d8 1/2');
    expect(text.match(/生命骰/g)).toHaveLength(1);
  }
});
