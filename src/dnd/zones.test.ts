import { describe, expect, it } from 'vitest';
import { adventureFromDungeon } from './adventure.ts';
import { createCampaign, upsertCharacter } from './campaign.ts';
import { SUNKEN_BELL } from './dungeons/sunken-bell.ts';
import {
  activeVisualAurasInRoom, createBattleZoneInput, domainNamesAtCell, extraCellCostMultiplier,
  hasActiveDomainsInRoom, isCellHeavilyObscured, isFootprintHeavilyObscured, settleMovementHazards,
  settleTurnBoundaryHazards, stepHazardNamesAt,
} from './zones.ts';

function arena() {
  const c = createCampaign('zones', adventureFromDungeon(SUNKEN_BELL));
  const room = c.currentRoom;
  const at = (x: number) => ({ room, x, y: 2 });
  const source = upsertCharacter(c, { name: '术士', traits: ['冰环', '缓行'], level: 18, size: 'large' }).character;
  const target = upsertCharacter(c, { name: '狼', kind: 'monster', room }).character;
  c.customEffects = {
    冰环: { name: '冰环', aura: {
      radius: 5, radiusAt18: 10, target: 'enemies',
      hazard: { damageDice: '1d4', saveAbility: 'con', damageType: '寒冷' },
    } },
    缓行: { name: '缓行', aura: { radius: 15, target: 'allies', slowFactor: 0.25 } },
  };
  c.initiative = { round: 1, turn: 0, order: [], positions: { 术士: at(1), 狼: at(4) } };
  return { c, room, at, source, target };
}

describe('持续区域与移动光环', () => {
  it('方格和六角格按真实占地判断遮蔽，离地高度超过区域即失效', () => {
    const { c, room, at } = arena();
    const fog = createBattleZoneInput({ name: '烟雾', room, x: 2, y: 3, w: 1, h: 1, height: 5, obscured: 'heavy' });
    c.initiative!.zones = [fog];
    expect(isCellHeavilyObscured(c, at(1))).toBeUndefined();
    expect(isFootprintHeavilyObscured(c, { ...at(1), z: 5 }, 2)).toBe(fog);
    expect(isFootprintHeavilyObscured(c, { ...at(1), z: 10 }, 2)).toBeUndefined();
    c.battlemaps = { [room]: { grid: 'hex', width: 10, height: 10, areas: [] } };
    expect(isFootprintHeavilyObscured(c, at(1), 2)).toBeUndefined();
    expect(isFootprintHeavilyObscured(c, at(2), 2)).toBe(fog);
  });

  it('减速与危害区分阵营和自身，18 级从大型施法者占地边缘扩展半径', () => {
    const { c, room, at, source, target } = arena();
    const ally = upsertCharacter(c, { name: '盟友' }).character;
    expect(domainNamesAtCell(c, source, at(1), room)).toEqual([]);
    expect(domainNamesAtCell(c, ally, at(4), room)).toEqual(['术士的缓行']);
    expect(extraCellCostMultiplier(c, ally, at(4), room)).toBe(4);
    expect(stepHazardNamesAt(c, ally, at(6), at(5), room)).toEqual([]);
    expect(extraCellCostMultiplier(c, target, at(4), room)).toBe(1);
    expect(stepHazardNamesAt(c, target, at(5), at(4), room)).toEqual(['术士的冰环']);
    expect(stepHazardNamesAt(c, target, at(4), at(3), room)).toEqual([]);
    expect(activeVisualAurasInRoom(c, room)).toMatchObject([{ caster: '术士', name: '冰环', radius: 10, span: 2 }]);
    expect(activeVisualAurasInRoom(c, room, () => false)).toEqual([]);
    source.level = 17;
    expect(domainNamesAtCell(c, target, at(4), room)).toEqual([]);
    expect(domainNamesAtCell(c, target, at(3), room)).toEqual(['术士的冰环']);
    source.conditions.push('失能');
    expect(hasActiveDomainsInRoom(c, room)).toBe(false);
    expect(domainNamesAtCell(c, target, at(3), room)).toEqual([]);
  });

  it('路径中途踏入与施法者扫过共用每回合触发记录，回合开始独立结算', () => {
    const { c, at, source, target } = arena();
    const logs = settleMovementHazards(c, target, [at(5), at(4), at(5)], () => 1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('踏入光环');
    expect(logs[0]).not.toMatch(/HP|DC/);
    expect(c.initiative!.auraTriggered).toEqual(['术士:冰环->狼']);
    expect(settleMovementHazards(c, source, [at(0), at(1)], () => 1)).toEqual([]);
    expect(settleTurnBoundaryHazards(c, source.name, target.name, () => 1)).toHaveLength(1);
    expect(target.hp).toBe(8);
  });

  it('同一条路径上，普通区域只在离开后重入时结算，逐步伤害按区内步数累计', () => {
    const { c, room, at, target } = arena();
    const area = { room, x: 5, y: 2, w: 2, h: 1, damage: '1d4' };
    c.initiative!.zones = [
      createBattleZoneInput({ ...area, name: '火坑' }),
      createBattleZoneInput({ ...area, name: '刺丛', perStep: true }),
    ];
    expect(stepHazardNamesAt(c, target, at(5), at(6), room)).toEqual(['刺丛']);
    const path = [at(5), at(6), at(7), at(6)];
    expect(settleMovementHazards(c, target, path, () => 1)).toHaveLength(2);
    expect(target.hp).toBe(7);
    expect(settleMovementHazards(c, target, path, () => 1)).toHaveLength(1);
    expect(target.hp).toBe(5);
  });

  it('施法者转场后不使用旧坐标，移动目标死亡后不再记录下一位施法者的触发', () => {
    const { c, room, at, source, target } = arena();
    source.room = '另一个房间';
    expect(hasActiveDomainsInRoom(c, room)).toBe(false);
    source.room = room;
    upsertCharacter(c, { name: '同伴', traits: ['冰环'] });
    c.initiative!.positions!.同伴 = at(3);
    target.hp = 1;
    const logs = settleMovementHazards(c, target, [at(5), at(4)], () => 1);
    expect(logs).toHaveLength(1);
    expect(target.conditions).toContain('死亡');
    expect(c.initiative!.auraTriggered).toEqual(['术士:冰环->狼']);
  });

  it('先结算踏入区域导致的失能，再判断移动者自己的危害光环能否扫过', () => {
    const { c, room, at, source, target } = arena();
    c.initiative!.zones = [createBattleZoneInput({
      name: '昏睡区', room, x: 2, y: 2, w: 1, h: 1, saveAbility: 'con', saveDc: 15, onFailConditions: ['失能'],
    })];
    const logs = settleMovementHazards(c, source, [at(0), at(1)], () => 1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('失能');
    expect(c.initiative!.auraTriggered).toBeUndefined();
    expect(target.hp).toBe(10);
  });
});
