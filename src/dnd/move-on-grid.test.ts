import { describe, expect, it } from 'vitest';
import { adventureFromDungeon } from './adventure.ts';
import { moveOnGrid, setBattleMap, setPositions, upsertBattleZone } from './battlefield.ts';
import { createCampaign, startInitiative, upsertCharacter } from './campaign.ts';
import { SUNKEN_BELL } from './dungeons/sunken-bell.ts';

function corridor(allySize: 'medium' | 'large' = 'medium') {
  const c = createCampaign('group:test', adventureFromDungeon(SUNKEN_BELL));
  const { character: mover } = upsertCharacter(c, { name: '甲', initBonus: 5 });
  upsertCharacter(c, { name: '乙', size: allySize });
  upsertCharacter(c, { name: '狼', kind: 'monster', room: c.currentRoom });
  startInitiative(c, () => 10);
  setBattleMap(c, c.currentRoom, { width: 7, height: 2 });
  return { c, mover };
}

describe('移动落点与借机中断', () => {
  it('从空中下降接近队友时，寻路从真实高度判断第一步是否离开地面敌人的触及', () => {
    const { c, mover } = corridor();
    mover.flySpeed = 30;
    upsertCharacter(c, { name: '熊', kind: 'monster', room: c.currentRoom });
    setBattleMap(c, c.currentRoom, { width: 9, height: 8, areas: [
      { x: 3, y: 1, h: 2, kind: 'wall' }, { x: 2, y: 4, w: 4, kind: 'difficult' },
    ] });
    setPositions(c, [
      { name: '甲', x: 1, y: 3, z: 10 }, { name: '乙', x: 6, y: 5 },
      { name: '狼', x: 1, y: 2 }, { name: '熊', x: 4, y: 4 },
    ]);
    upsertBattleZone(c, { name: '火', shape: 'rect', x: 3, y: 3, w: 1, h: 2, damage: '1d4', obscured: 'heavy' });
    const move = moveOnGrid(c, '甲', { swap: '乙', interrupt: true, enterHazards: true });
    expect(move).toMatchObject({ to: { x: 5, y: 5 }, feet: 25, swapConsent: { ally: '乙' } });
    expect(move.opportunity).toBeUndefined();
  });

  it.each([false, true])('贴着大型队友接近目标时，以占格边缘计算距离（teleport=%s）', (teleport) => {
    const { c } = corridor('large');
    setPositions(c, [{ name: '甲', x: 0, y: 0 }, { name: '乙', x: 1, y: 0 }, { name: '狼', x: 6, y: 0 }]);
    // 乙占满走廊的第 1、2 列，只有第 3 列既比起点更近，又仍贴着乙。
    const move = moveOnGrid(c, '甲', { to: '狼', keepAdjacent: '乙', teleport });
    expect(move).toMatchObject({ to: { x: 3 }, feet: 15, totalFeet: teleport ? 0 : 15 });
  });

  it.each([2, 4])('贴身或需要先走近的换位都要校验最终落点（队友 x=%i）', (x) => {
    const { c } = corridor();
    setPositions(c, [{ name: '甲', x: 1, y: 1 }, { name: '乙', x, y: 1 }, { name: '狼', x: 0, y: 0 }]);
    expect(() => moveOnGrid(c, '甲', { swap: '乙', swapApproved: true, keepAdjacent: '狼' })).toThrow(/不再贴着 狼/);
    expect(c.initiative?.positions).toMatchObject({ 甲: { x: 1 }, 乙: { x } });
  });

  it('拖带途中借机暂停，按实际路段移动两人，恢复后才结算下一格的陷阱', () => {
    const { c, mover } = corridor();
    setPositions(c, [{ name: '甲', x: 1, y: 1 }, { name: '乙', x: 0, y: 1 }, { name: '狼', x: 1, y: 0 }]);
    upsertBattleZone(c, { name: '陷阱', shape: 'rect', x: 3, y: 0, w: 1, h: 2, damage: '1d4' });
    const pause = moveOnGrid(c, '甲', { x: 4, y: 1, drag: '乙', interrupt: true, enterHazards: true });
    expect(pause).toMatchObject({ to: { x: 2 }, dragged: { to: { x: 1, y: 1 } }, totalFeet: 10 });
    expect(pause.opportunity?.reactors).toMatchObject([{ character: '狼', reaction: '借机攻击' }]);
    expect(mover.hp).toBe(mover.maxHp);
    const finish = moveOnGrid(c, '甲', pause.opportunity!.resume, { roller: () => 2 });
    expect(finish).toMatchObject({ to: { x: 4 }, dragged: { to: { x: 3 } }, totalFeet: 30 });
    expect(mover.hp).toBe(mover.maxHp - 2);
  });

  it('换位途中在借机暂停格被区域击倒，撤销借机且不再请求换位同意', () => {
    const { c, mover } = corridor();
    mover.hp = 1;
    setPositions(c, [{ name: '甲', x: 1, y: 1 }, { name: '乙', x: 4, y: 1 }, { name: '狼', x: 1, y: 0 }]);
    upsertBattleZone(c, { name: '陷阱', shape: 'rect', x: 2, y: 0, w: 1, h: 2, damage: '1d4' });
    const move = moveOnGrid(c, '甲', { swap: '乙', interrupt: true, enterHazards: true }, { roller: () => 1 });
    expect(move).toMatchObject({ to: { x: 2 }, totalFeet: 5 });
    expect(mover.hp).toBe(0);
    expect(move.opportunity).toBeUndefined();
    expect(move.swapConsent).toBeUndefined();
    expect(c.initiative?.positions?.乙).toMatchObject({ x: 4, y: 1 });
  });
});
