import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AdventureLibrary } from './adventure.ts';
import { CampaignStore, requireCharacter, upsertCharacter } from './campaign.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { registerCombatTools } from '../plugins/dnd/tools/combat.ts';
import { createToolKit } from '../plugins/dnd/tools/shared.ts';

function table() {
  const root = mkdtempSync(join(tmpdir(), 'dnd-combat-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const key = 'group:test';
  const store = new CampaignStore(root);
  const service = new DndService({ store, library: new AdventureLibrary(), mapDir: root, roller: () => 10 });
  service.start(key, 'sunken-bell', false, { ruleset: '5r' });
  store.update(key, (c) => {
    upsertCharacter(c, { name: '甲', initBonus: 4, maxHp: 20, playerId: 'P1' });
    upsertCharacter(c, { name: '乙', initBonus: 6, maxHp: 18, playerId: 'P2' });
    upsertCharacter(c, { name: '狼', initBonus: 1, kind: 'monster', room: c.currentRoom });
    requireCharacter(c, '甲').resources = { '3环法术位': { current: 2, max: 2, reset: 'long' } };
  });
  type Tool = { name: string; execute(args: object, exec: object): Promise<{ text: string }> };
  const tools = new Map<string, Tool>();
  const ctx = { get: () => ({ register: (tool: Tool) => tools.set(tool.name, tool) }) };
  const record = { sessionKey: key, recentSenders: ['P1', 'P2'].map((id) => ({ id, at: Date.now() })) };
  const onTurnChange = vi.fn(), onBattlePlacement = vi.fn(async () => false);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  registerCombatTools(createToolKit(ctx as never, {
    service, manager: { findByAgent: () => record } as never, logger, sendImage: vi.fn(), onTurnChange, onBattlePlacement,
  })!);
  const call = (tool: string) => async (args: object) => (await tools.get(tool)!.execute(args, { agent: {} })).text;
  return {
    initiative: call('dnd_initiative'), position: call('dnd_position'), campaign: () => store.load(key)!,
    onTurnChange, onBattlePlacement, logger,
  };
}

it('演练中加入先攻不抢走当前回合，当前角色离场时跨轮一次并触发提醒', async () => {
  const { initiative, campaign, onTurnChange } = table();
  await initiative({
    action: 'start', participants: ['甲'], rehearsal: true, rehearsal_hp: { ' 甲 ': 35, 未登记: 0 },
    alerts: [{ at_round: 2, text: '钟响', from_room: '钟楼残殿' }],
  });
  const joined = await initiative({ action: 'join', participants: ['乙'], rehearsal_hp: { 乙: 40 } });
  expect(joined).toContain('排在 甲 前面的 乙 本轮已错过顺位');
  expect(requireCharacter(campaign(), '甲').hp).toBe(35);
  expect(requireCharacter(campaign(), '乙').hp).toBe(40);
  expect(onTurnChange).toHaveBeenCalledTimes(1);
  const left = await initiative({ action: 'leave', name: '甲', participants: ['甲'] });
  expect(left).toContain('钟响（来源房间：nave）');
  expect(left).toContain('进入第 2 轮：▶乙');
  expect(onTurnChange).toHaveBeenCalledTimes(2);
  await initiative({ action: 'end' });
  expect(requireCharacter(campaign(), '甲').hp).toBe(20);
  expect(requireCharacter(campaign(), '乙').hp).toBe(18);
});

it('摆位先落盘再发图，图片发送失败仍保留站位；换位需双方各自授权', async () => {
  const { initiative, position, campaign, onBattlePlacement, logger } = table();
  await initiative({ action: 'start', participants: ['甲', '乙'], bonus: { 甲: 5 } });
  const seen: number[] = [];
  onBattlePlacement.mockImplementation(async () => {
    seen.push(campaign().initiative!.positions!.甲!.x);
    throw new Error('test image failure');
  });
  await position({ action: 'set', placements: [{ name: '甲', x: 2, y: 3 }, { name: '乙', x: 3, y: 3 }] });
  expect(seen).toEqual([2]);
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('test image failure'));
  const swap = { action: 'swap', name: '甲', to: '乙', declared_by: 'P1' };
  await expect(position({ ...swap, ally_dm_override: true })).rejects.toThrow('ally_declared_by');
  await expect(position({ ...swap, ally_declared_by: 'P1' })).rejects.toThrow('本人');
  expect(campaign().initiative!.positions!.甲!.x).toBe(2);
  await position({ ...swap, ally_declared_by: 'P2' });
  expect(campaign().initiative!.positions).toMatchObject({ 甲: { x: 3 }, 乙: { x: 2 } });
  expect(onBattlePlacement).toHaveBeenCalledTimes(1);
});

it('持续区域按实际消耗的法术位记账，非法半径回滚，第二次施法给 5R 提醒', async () => {
  const { initiative, position, campaign } = table();
  await initiative({ action: 'start', participants: ['甲', '狼'] });
  const hazard = { action: 'zone', caster: '甲', name: '烟幕', x: 3, y: 3, spend: '3环法术位' };
  await expect(position({ ...hazard, shape: 'sphere', radius: 7 })).rejects.toThrow('radius');
  expect(requireCharacter(campaign(), '甲').resources!['3环法术位']!.current).toBe(2);
  const first = await position({ ...hazard, shape: 'cube', size: 10 });
  expect(first).not.toContain('5R 施法限制警告');
  expect(campaign().initiative!.zones![0]).toMatchObject({ shape: 'rect', w: 2, h: 2 });
  const second = await position({ ...hazard, name: '寒雾' });
  expect(second).toContain('5R 施法限制警告');
  expect(requireCharacter(campaign(), '甲').resources!['3环法术位']!.current).toBe(0);
});

it('持续区域只在我方施法时显示 DC，怪物和陷阱仍保留实际豁免难度', async () => {
  const { initiative, position, campaign } = table();
  await initiative({ action: 'start', participants: ['甲', '狼'] });
  const zone = { action: 'zone', x: 4, y: 4, save_dc: 17, save_ability: 'con', damage: '1d4' };
  const enemy = await position({ ...zone, name: '毒云', caster: '狼' });
  const trap = await position({ ...zone, name: '陷阱' });
  const ally = await position({ ...zone, name: '冰雾', caster: '甲' });
  for (const text of [enemy, trap]) {
    expect(text).toContain('体质豁免');
    expect(text).not.toMatch(/DC\s*17/);
  }
  expect(ally).toContain('DC17体质豁免');
  expect(campaign().initiative!.zones!.map((z) => z.saveDc)).toEqual([17, 17, 17]);
});
