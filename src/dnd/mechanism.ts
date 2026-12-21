/** 公开反馈单独声明，不把触发器 then、判定条件或未尝试的结果当作玩家信息。 */
import type { Condition } from './adventure.ts';
import type { DungeonRoom } from './dungeon.ts';

export interface Mechanism {
  /** 允许 DM 裁定隔门操作的房间；仍须先探索本房，且明确操作者。 */
  remoteFrom?: string[];
  indicators?: Array<{ when?: Condition; text: string }>;
  actions: Array<{
    id: string;
    label: string;
    outcomes: Array<{
      requires?: Condition;
      trigger?: string;
      set?: string[];
      clear?: string[];
      feedback: string;
    }>;
  }>;
}

export function validateMechanism(room: DungeonRoom, check: (cond: Condition | undefined, owner: string) => void, roomIds: Set<string>): void {
  const owner = '房间 ' + room.id + ' 的探索机关';
  const bad = (what: string): never => { throw new Error(owner + '：' + what); };
  const text = (s: string) => typeof s === 'string' && s.trim().length > 0;
  const seen = new Set<string>();
  if (room.points !== undefined && !Array.isArray(room.points)) bad('points 应为数组');
  for (const p of room.points ?? []) {
    if (!text(p?.id) || seen.has(p.id) || !text(p.label) || ![p.x, p.y].every(n => Number.isFinite(n) && n >= 0)) bad('地标无效或重复');
    seen.add(p.id);
    if (p.markerFlag !== undefined) {
      if (!text(p.markerFlag)) bad('markerFlag 无效');
      check(p.markerFlag, owner);
    }
  }
  const m = room.mechanism;
  if (m === undefined) return;
  if (!Array.isArray(m?.actions) || !m.actions.length) bad('缺少 actions');
  if (m.remoteFrom !== undefined && (!Array.isArray(m.remoteFrom) || m.remoteFrom.some(id => !roomIds.has(id) || id === room.id))) bad('remoteFrom 无效');
  if (m.indicators !== undefined && !Array.isArray(m.indicators)) bad('indicators 应为数组');
  for (const indicator of m.indicators ?? []) {
    if (!text(indicator?.text)) bad('缺少公开状态文字');
    check(indicator.when, owner);
  }
  seen.clear();
  for (const a of m.actions) {
    if (!text(a?.id) || seen.has(a.id) || !text(a.label) || !Array.isArray(a.outcomes) || !a.outcomes.length) bad('动作无效或重复');
    seen.add(a.id);
    for (const [index, o] of a.outcomes.entries()) {
      if (!text(o?.feedback)) bad('缺少玩家可见反馈');
      if (o.requires === undefined && index !== a.outcomes.length - 1) bad('无条件结果只能放在最后');
      check(o.requires, owner);
      if (o.trigger !== undefined && !room.triggers?.some(t => t.id === o.trigger)) bad('不存在的本房触发器 ' + o.trigger);
      for (const ids of [o.set, o.clear]) {
        if (ids === undefined) continue;
        if (!Array.isArray(ids)) bad('set/clear 应为数组');
        for (const id of ids) {
          if (!text(id)) bad('无效 flag');
          check(id, owner);
        }
      }
      if (o.set?.some(id => o.clear?.includes(id))) bad('不能同时打开与清除同一个 flag');
    }
  }
}
