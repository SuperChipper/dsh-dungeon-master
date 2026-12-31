import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AdventureLibrary } from './adventure.ts';
import { CampaignStore, requireCharacter, upsertCharacter } from './campaign.ts';
import { upsertActiveState } from './conditions.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { runCheck } from '../plugins/dnd/tools/check.ts';
import { createToolKit } from '../plugins/dnd/tools/shared.ts';

function table(...rolls: number[]) {
  const root = mkdtempSync(join(tmpdir(), 'dnd-check-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const roller = vi.fn((sides: number) => rolls.shift() ?? sides);
  const service = new DndService({
    store: new CampaignStore(join(root, 'campaigns')), library: new AdventureLibrary(), mapDir: root, roller,
  });
  const sessionKey = 'group:test';
  service.start(sessionKey, 'sunken-bell', false);
  service.store.update(sessionKey, (c) => {
    upsertCharacter(c, {
      name: '甲', playerId: 'P1',
      weapons: [{ name: '火剑', damage: '1d8', riders: [{ damage: '1d6', damageType: '火焰' }] }],
    });
    upsertCharacter(c, { name: '狼', kind: 'monster', ac: 13, maxHp: 30, room: c.currentRoom });
    c.initiative = { round: 1, turn: 0, order: [{ name: '甲', init: 20 }, { name: '狼', init: 5 }] };
  });
  const onPendingAttack = vi.fn();
  const record = { sessionKey, recentSenders: [{ id: 'P1', at: Date.now() }] };
  const kit = createToolKit({ get: () => ({ register: vi.fn() }) } as never, {
    service, manager: { findByAgent: () => record } as never,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, sendImage: vi.fn(), onPendingAttack,
  })!;
  const check = (args: Record<string, unknown>) => runCheck(kit, { character: '甲', declared_by: 'P1', ...args }, { agent: {} });
  const campaign = () => service.store.load(sessionKey)!;
  const state = (name: string, concentration = false) => service.store.update(sessionKey, (c) => {
    upsertActiveState(c, requireCharacter(c, '甲'), { name, source: '甲', concentration });
  });
  return { check, state, campaign, onPendingAttack, roller };
}

describe('dnd_check 单骰与挂起', () => {
  const save = { type: 'save', ability: '敏捷', concentration: true, dc: 15, hold: true, bonus_dice: '1d6' };
  const attack = { type: 'attack', target: '狼', weapon: '火剑' };

  it('被动豁免不查宣告人，主动扣反应则在掷骰前核验归属', () => {
    const t = table(12);
    const args = { type: 'save', ability: '体质', declared_by: 'P2' };
    expect(() => t.check({ ...args, use_reaction: true })).toThrow(/反应只能由他本人宣告/);
    expect(t.roller).not.toHaveBeenCalled();
    expect(t.check(args)).toContain('d20[12]');
    expect(t.campaign().initiative?.reacted).toBeUndefined();
  });

  it('显式骰、祝福骰、d20 按顺序掷，挂起时保留修正并等待最终结果再断专注', () => {
    const t = table(3, 2, 4);
    t.state('祝福术', true);
    const text = t.check(save);
    expect(t.roller.mock.calls.flat()).toEqual([6, 4, 20]);
    const c = t.campaign();
    expect(c.initiative?.pending).toMatchObject({
      kind: 'roll', concentrationCheck: true, rolls: [{ natural: 4, modifier: 5, total: 9, mod: 0 }],
    });
    expect(text).toMatch(/含额外骰 1d6\[3\].*\+1d4\[2\].*失败/);
    expect(requireCharacter(c, '甲').concentrationState?.name).toBe('祝福术');
    expect(t.onPendingAttack).toHaveBeenCalledTimes(1);
  });

  it('麻痹导致自动失败时即使显式挂起也不消耗骰子、不打开窗口', () => {
    const t = table();
    t.state('祝福术', true);
    t.state('麻痹');
    expect(t.check(save)).toContain('自动失败');
    expect(t.roller).not.toHaveBeenCalled();
    expect(t.onPendingAttack).not.toHaveBeenCalled();
    expect(t.campaign().initiative?.pending).toBeUndefined();
    expect(requireCharacter(t.campaign(), '甲').concentrationState).toBeUndefined();
  });

  it.each([false, true])('命中的武器附伤只掷一次，hold=%s', (hold) => {
    const t = table(14, 5, 2);
    const text = t.check({ ...attack, hold });
    expect(text).not.toMatch(/vs AC|狼 HP/);
    expect(t.roller.mock.calls.flat()).toEqual([20, 8, 6]);
    const c = t.campaign();
    expect(requireCharacter(c, '狼').hp).toBe(hold ? 30 : 23);
    if (hold) expect(c.initiative?.pending).toMatchObject({
      kind: 'attack', rawDamage: 5, riders: [{ damageType: '火焰', rawDamage: 2 }],
    });
    else expect(c.initiative?.pending).toBeUndefined();
  });

  it('手动挂起天然 1 时只存附伤公式，不提前掷伤害', () => {
    const t = table(1);
    t.check({ ...attack, hold: true });
    expect(t.roller.mock.calls.flat()).toEqual([20]);
    expect(t.campaign().initiative?.pending).toMatchObject({
      kind: 'attack', natural: 1, riders: [{ expression: '1d6', damageType: '火焰' }],
    });
  });
});
