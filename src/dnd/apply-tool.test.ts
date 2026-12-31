import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AdventureLibrary } from './adventure.ts';
import { CampaignStore, requireCharacter, startInitiative, upsertCharacter } from './campaign.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { registerDndTools } from '../plugins/dnd/dnd-tools.ts';

function table() {
  const root = mkdtempSync(join(tmpdir(), 'dnd-apply-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const key = 'group:apply';
  const roller = vi.fn(() => 4);
  const service = new DndService({ store: new CampaignStore(root), library: new AdventureLibrary(), mapDir: root, roller });
  service.start(key, 'sunken-bell', false);
  service.store.update(key, (c) => {
    upsertCharacter(c, { name: '牧师', maxHp: 20, hp: 8, traits: ['生命门徒', '神佑医者'] });
    upsertCharacter(c, { name: '法师', maxHp: 20, hp: 8, player: '小法', playerId: 'P1', reactions: [{ name: '护盾术' }] });
    upsertCharacter(c, { name: '斥候', maxHp: 20, hp: 1 });
    upsertCharacter(c, { name: '巫妖', kind: 'monster', room: c.currentRoom, maxHp: 90 });
  });
  type Tool = { name: string; execute(args: object, exec: object): Promise<{ text: string }> };
  const tools = new Map<string, Tool>();
  const onPendingAttack = vi.fn(), onTurnChange = vi.fn();
  registerDndTools({ get: () => ({ register: (tool: Tool) => tools.set(tool.name, tool) }) } as never, {
    service, onPendingAttack, onTurnChange, sendImage: vi.fn(),
    manager: { findByAgent: () => ({ sessionKey: key }) } as never,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  });
  const apply = async (args: object) => (await tools.get('dnd_apply')!.execute(args, { agent: {} })).text;
  const campaign = () => service.store.load(key)!;
  const hp = (name: string) => requireCharacter(campaign(), name).hp;
  const combat = () => service.store.update(key, (c) => startInitiative(c, () => 10, ['法师', '牧师', '巫妖']));
  return { apply, roller, campaign, hp, combat, onPendingAttack, onTurnChange };
}

it('dnd_apply 先检查整批及角色别名，再掷公共骰，显式 0 也参与伤害与治疗互斥', async () => {
  const { apply, roller, hp, campaign } = table();
  await expect(apply({ damage_roll: '1d6', targets: [{ name: '法师' }, { name: '小法' }] })).rejects.toThrow('重复列出');
  await expect(apply({ damage_roll: '1d6', targets: [{ name: '法师' }, { name: '牧师', heal: 0 }] })).rejects.toThrow('同时传 damage 和 heal');
  await expect(apply({ settle: true, targets: [] })).rejects.toThrow('不能和反应');
  expect(roller).not.toHaveBeenCalled();
  expect(campaign().rollSeq ?? 0).toBe(0);
  expect(hp('法师')).toBe(8);
});

it('dnd_apply 群疗只掷一次，每人单算加值和半血上限，神佑医者只触发一次', async () => {
  const { apply, roller, hp } = table();
  const text = await apply({
    caster: '牧师', heal_roll: '1d6', slot_level: 2, preserve_life: true,
    targets: [{ name: '斥候' }, { name: '法师', heal: 1 }, { name: '巫妖', heal: 0 }],
  });
  expect(roller).toHaveBeenCalledTimes(1);
  expect(text).toContain('公共治疗 1d6[4] = 4 #R1');
  expect(text).toContain('半血上限 10');
  expect(text).not.toContain('巫妖 HP');
  expect(['牧师', '斥候', '法师', '巫妖'].map(hp)).toEqual([12, 9, 10, 90]);
});

it('dnd_apply 力场飞弹保留同一骰号和逐人防御，等护盾窗口结束才扣血', async () => {
  const { apply, roller, combat, campaign, hp, onPendingAttack, onTurnChange } = table();
  combat();
  const text = await apply({
    caster: '巫妖', damage_roll: '1d6', damage_type: '力场', slot_level: 1,
    targets: [{ name: '法师', defense: 'resistant' }, { name: '牧师', damage: 1, defense: 'vulnerable' }],
  });
  expect(text).toContain('还没扣');
  expect(campaign().initiative?.pending).toMatchObject({ kind: 'spell', spellName: '魔法飞弹', seq: 1 });
  expect(onPendingAttack).toHaveBeenCalledTimes(1);
  expect(['法师', '牧师'].map(hp)).toEqual([8, 8]);
  await apply({ target: '法师', settle: true, decline: ['法师'] });
  expect(['法师', '牧师'].map(hp)).toEqual([6, 6]);
  expect(roller).toHaveBeenCalledTimes(1);
  expect(campaign().rollSeq).toBe(1);
  expect(onTurnChange).toHaveBeenCalledTimes(1);
});
