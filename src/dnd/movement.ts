/** 移动与借机的停止点：路径计算不代替玩家决定，也不把剩余路程提前落盘。 */
import { type Campaign, type Character, type PendingMovement, nextRollId } from './campaign.ts';
import { isDmDelegated, isOut, movementOption, pushLog, requireCharacter, requireInitiative } from './combat-state.ts';
import { type MoveGridOptions, type MoveRequest, DEFAULT_SPEED, moveOnGrid, moveResultText } from './battlefield.ts';
import { hasCondition, movementSpeedInfo } from './conditions.ts';
import { assertWindowClosed, declineReaction } from './pending-attack.ts';

function stopped(ch: Character, ignoreStateMods = false): boolean {
  if (ch.hp <= 0 || isOut(ch)) return true;
  const base = Math.max(ch.speed ?? DEFAULT_SPEED, ch.flySpeed ?? 0, hasCondition(ch, '飞行术') ? 60 : 0);
  return ignoreStateMods ? base <= 0 : movementSpeedInfo(ch, base).zeroSpeed;
}

export function beginMovement(c: Campaign, name: string, request: MoveRequest, options: MoveGridOptions = {}): string {
  const ch = requireCharacter(c, name);
  if (request.teleport === true) {
    if (ch.hp <= 0 || isOut(ch)) throw new Error(`${name} 现在已倒下或死亡，无法瞬移`);
  } else if (stopped(ch, request.ignoreStateMods)) {
    throw new Error(`${name} 现在不能移动（速度为 0、失去意识或被限制移动），先结算对应状态`);
  }
  const result = moveOnGrid(c, name, { ...request, interrupt: request.teleport !== true }, options);
  const pending = result.opportunity ?? result.swapConsent;
  if (pending) {
    const participants = 'reactors' in pending
      ? { reactors: pending.reactors }
      : { swapWith: pending.ally, reactors: [movementOption(requireCharacter(c, pending.ally), '同意换位')] };
    const movement: PendingMovement = {
      kind: 'move', seq: nextRollId(c), at: Date.now(), attacker: result.name, target: result.name,
      ...participants,
      declined: [], claimed: [], used: [], resume: pending.resume,
    };
    requireInitiative(c).movement = movement;
  }
  return moveResultText(result);
}

export function resolveMovement(
  c: Campaign,
  args: { target?: unknown; decline?: unknown; settle?: unknown; cancel?: unknown; dm_override?: unknown },
  options: MoveGridOptions = {},
): string {
  const state = requireInitiative(c);
  if (state.pending !== undefined) throw new Error('借机攻击还没落账，先用 dnd_apply 处理攻击的反应和 settle，再继续移动');
  const p = state.movement;
  if (p === undefined) throw new Error('现在没有待结算的移动');
  const target = requireCharacter(c, String(args.target ?? ''));
  if (target.name !== p.target) throw new Error(`待结算移动的是 ${p.target}`);
  const dmOverride = args.dm_override === true;
  const dashRefundNote = p.resume.dash === true && state.dashed?.includes(p.target) !== true
    ? '（尚未进入冲刺阶段，冲刺动作未消耗）'
    : '';
  if (args.cancel === true) {
    delete state.movement;
    const cancelled = `${p.target} 取消${p.swapWith !== undefined ? `与 ${p.swapWith} 的换位请求` : '剩余移动'}`;
    pushLog(c, cancelled);
    return `${cancelled}，停在当前格；已经花掉的移动力和反应不退${dashRefundNote}。`;
  }
  if (Array.isArray(args.decline)) {
    for (const name of args.decline) declineReaction(p, requireCharacter(c, String(name)).name, { dmOverride });
  }
  if (args.settle !== true) {
    return p.swapWith !== undefined
      ? `还在等 ${p.swapWith} 确认是否同意与 ${p.target} 交换站位；答复后 dnd_apply target=${p.target} settle=true 结算（DM 托管或覆盖可带 dm_override=true 直接结算）。`
      : `${p.target} 仍停在借机触发处；全部答复且借机落账后 dnd_apply target=${p.target} settle=true 继续移动。`;
  }
  if (p.swapWith !== undefined && !p.declined.includes(p.swapWith) && !p.used.some((u) => u.by === p.swapWith)) {
    const swapCh = requireCharacter(c, p.swapWith);
    if (dmOverride || isDmDelegated(swapCh)) {
      p.claimed = p.claimed.filter((r) => r.character !== p.swapWith);
      p.used.push({
        by: p.swapWith,
        name: '同意换位',
        effect: isDmDelegated(swapCh) ? 'DM 托管同意交换站位' : 'DM 覆盖同意交换站位',
        consumedReaction: false,
      });
    }
  }
  assertWindowClosed(p);
  delete state.movement;
  if (p.swapWith !== undefined) {
    if (p.declined.includes(p.swapWith)) {
      pushLog(c, `${p.swapWith} 未同意与 ${p.target} 交换站位`);
      return `${p.swapWith} 未同意交换站位，${p.target} 停留在当前格${dashRefundNote}。`;
    }
    if (!p.used.some((u) => u.by === p.swapWith)) {
      throw new Error(`尚未收到 ${p.swapWith} 玩家本人同意换位的确认，不能执行换位`);
    }
  }
  if (stopped(target, p.resume.ignoreStateMods)) {
    return `${p.target} 在${p.swapWith !== undefined ? '换位前' : '借机后'}无法继续移动，停在当前格${dashRefundNote}。`;
  }
  return beginMovement(c, p.target, p.resume, options);
}
