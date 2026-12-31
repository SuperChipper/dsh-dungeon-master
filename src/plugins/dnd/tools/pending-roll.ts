/** 反应窗口依次处理点名、答复、补掷伤害、受伤后反应，最后才把结果写入战斗账本。 */
import {
  type Campaign, type PendingAttack, type PendingRoll, type PendingSpell,
  clearPendingRoll, findWeapon, restoreReaction, restoreResource,
} from '../../../dnd/campaign.ts';
import { DEFENSE_NAMES, applyDamage, saveDamage } from '../../../dnd/combat-effects.ts';
import {
  describePending, findCharacter, hasActiveShield, pushCombatLedger, pushLog, requireCharacter,
} from '../../../dnd/combat-state.ts';
import {
  assertWindowClosed, canTriggerDamagedReaction, declineReaction, isDamagedReaction, isPlayerReactor, manualReactors,
  mergeReactors, pendingHit, pendingState, reactionGrant, reactionsOf, requirePending, unlockDamagedReactors, waitingOn,
} from '../../../dnd/pending-attack.ts';
import { is5r } from '../../../dnd/rules.ts';
import { settleState, settleZone } from './spell-effects.ts';
import { applyReaction, parseReaction } from './reaction.ts';
import { settleCheck } from './save-roll.ts';
import {
  SECRET_NOTE, type Exec, type ToolKit, combatLedgerSuffix, hpLine, rollHitDamage, settleAttack, strList,
} from './shared.ts';

type Args = Record<string, unknown>;
type Service = ToolKit['service'];

/** 攻击和直接法术按目标对账，群体豁免按掷骰人对账。反制可指定施法者。 */
function pendingTarget(p: PendingRoll, name: string, counterspell: boolean) {
  if (p.kind === 'roll') {
    const entry = p.rolls.find((r) => r.name === name) ?? (name === p.attacker ? p.rolls[0] : undefined);
    if (!entry) throw new Error(`待结算这笔掷骰的是 ${p.rolls.map((r) => r.name).join('、')}，没有 ${name}：target 填被改的那个掷骰人`);
    return entry;
  }
  if (p.kind === 'attack') {
    if (name !== p.target && !(counterspell && name === p.attacker)) throw new Error(`待结算这笔打的是 ${p.target}，不是 ${name}`);
    return p;
  }
  if (name !== p.target && name !== p.attacker) {
    throw new Error(`待结算这笔施放的是 ${p.attacker}（目标 ${p.target}），不是 ${name}`);
  }
}

function askReactions(c: Campaign, p: PendingRoll, args: Args, dmOverride: boolean) {
  if (args.reaction !== undefined || args.decline !== undefined || args.settle === true || args.cancel === true) {
    throw new Error('ask_reactions 只添加询问，不能同时消费反应或关闭窗口');
  }
  const options = manualReactors(c, args.ask_reactions);
  if (options.length === 0) throw new Error('ask_reactions 至少指定一个 {by,name}');
  if (options.some((o) => p.used.some((u) => u.by === o.character) || (!dmOverride && p.declined.includes(o.character)))) {
    throw new Error('已拒绝或已结算的反应不能由 DM 重新询问覆盖；改选要由本人发起（确需覆盖已拒用状态请传 dm_override=true）');
  }
  if (dmOverride) {
    const reopenNames = new Set(options.map((o) => o.character));
    p.declined = p.declined.filter((n) => !reopenNames.has(n));
  }
  const count = p.reactors.length;
  p.reactors = mergeReactors(p.reactors, options);
  return { text: `已添加反应询问：${options.map((o) => `${o.character}·${o.reaction}`).join('、')}。原骰子保持不变，先等本人明确选择；系统会提供 authorization，不能替他同意。`, reopened: p.reactors.length > count };
}

/** 不允许结算一个玩家的反应时顺带替其他还未表态的玩家拒绝。 */
function declineReactions(c: Campaign, p: PendingRoll, value: unknown, by: string | undefined, dmOverride: boolean) {
  const peers = (strList(value) ?? []).map((name) => requireCharacter(c, name));
  const actor = !dmOverride && peers.length && by ? findCharacter(c, by) : undefined;
  if (isPlayerReactor(actor)) {
    const skipped = peers.filter((ch) => ch !== actor && !p.declined.includes(ch.name) && isPlayerReactor(ch));
    if (skipped.length) {
      const names = skipped.map((ch) => ch.name).join('、');
      throw new Error(
        `多个反应可共存叠加：正在结算 ${actor.name} 的反应，不能在同一次调用里顺手替尚未表态的 ${names} decline；`
        + `请先只结算 ${actor.name}（不要传 decline 与 settle），播报改后局面后等 ${names} 本人决定。`,
      );
    }
  }
  for (const ch of peers) declineReaction(p, ch.name, { dmOverride });
}

/** 补掷未命中转命中、或者重掷后已作废的伤害。 */
function rollMissingDamage(service: Service, c: Campaign, p: PendingAttack): string {
  const attacker = requireCharacter(c, p.attacker);
  const weapon = p.weapon === undefined ? undefined : findWeapon(attacker, p.weapon);
  const damage = rollHitDamage(c, p, attacker, weapon, service.roller);
  if (!damage) return '命中，但没有伤害表达式：落账后用 dnd_roll 掷伤害（重击骰子翻倍）再 dnd_apply 扣血。';
  const { detail, riderText, crit } = damage;
  return `现在命中${crit ? '（重击）' : ''}，伤害 ${detail}${riderText ? `；附伤 ${riderText}` : ''}`;
}

function waitingNotice(p: PendingRoll, waiting: string[], reacted: boolean) {
  if (!waiting.length) return { text: `都答复了：报完结果就 dnd_apply target=${p.target} settle=true 落账。`, reopened: false };
  const claimedWaiting = waiting.map((name) => reactionGrant(p, name)).filter((r) => r !== undefined);
  const unclaimedWaiting = waiting.filter((name) => !claimedWaiting.some((r) => r.character === name));
  const unclaimedRealPlayers = unclaimedWaiting.filter((name) =>
    p.reactors.some((r) => r.character === name && r.npc !== true && r.dmManaged !== true),
  );
  const reopened = reacted && unclaimedRealPlayers.length > 0;
  if (reopened) p.at = Date.now();
  const parts: string[] = [`还没落账：还在等 ${waiting.join('、')}。`];
  if (claimedWaiting.length > 0) {
    parts.push(`其中 ${claimedWaiting.map((r) => `${r.character}·${r.reaction}(authorization="${r.authorization}")`).join('、')} 本人已授权，可直接接着调用 dnd_apply 结算，不必再等。`);
  }
  if (unclaimedRealPlayers.length > 0) {
    parts.push(`其余可共存反应（${unclaimedRealPlayers.join('、')}）请播报改后局面后停下等本人回应（系统会补发仅含剩余反应的按钮），切勿替其 decline。`);
  }
  if (p.kind === 'attack' && !pendingHit(p) && unclaimedWaiting.length > 0) {
    parts.push('（注：当前攻击已变为未命中，仅限命中触发的反应通常不再需要，等对方确认不用即可）');
  }
  return { text: parts.join(''), reopened };
}

/** 已提前消费过受伤反应时，若攻击最终无效，退还资源与反应名额。 */
function refundDamagedReactions(c: Campaign, p: PendingAttack, lines: string[]) {
  p.used = p.used.filter((u) => {
    const ch = findCharacter(c, u.by);
    const def = ch && reactionsOf(ch).find((r) => r.name === u.name);
    if (!isDamagedReaction({ name: u.name, when: def?.when })) return true;
    if (u.spendKey !== undefined && ch) restoreResource(c, ch.name, u.spendKey, u.spendAmount ?? 1);
    if (u.consumedReaction) restoreReaction(c, u.by);
    lines.push(`本次未造成伤害，已自动退回 ${u.by} 的「${u.name}」${u.spendKey !== undefined ? `资源（${u.spendKey}）与` : ''}反应名额。`);
    return false;
  });
}

function settleSpell(service: Service, c: Campaign, p: PendingSpell, usedNote: string, lines: string[]) {
  if (p.effect.kind === 'zone') {
    const { zone, lines: placed } = settleZone(c, p.effect);
    pushCombatLedger(c, `${p.attacker}→放置区域「${zone.name}」${usedNote}`, p.seq);
    lines.push(...placed);
    return;
  }
  if (p.effect.kind === 'magic_missile') {
    const mm = p.effect;
    const shielded = new Set(p.shieldedTargets ?? []);
    const appliedSummary: string[] = [];
    for (const entry of mm.targets) {
      const tCh = findCharacter(c, entry.name);
      if (shielded.has(entry.name) || (tCh !== undefined && hasActiveShield(c, tCh))) {
        lines.push(`${entry.name} 有「护盾术」保护，完全免疫「${p.spellName}」伤害`);
        appliedSummary.push(`${entry.name}护盾免疫`);
        continue;
      }
      if (tCh === undefined || tCh.conditions.includes('死亡')) continue;
      const finalDmg = saveDamage(entry.damage, false, 'half', entry.defense);
      const change = applyDamage(c, tCh.name, finalDmg, { damageType: mm.damageType, roller: service.roller, globalEffects: service.globalEffects() });
      lines.push(`${hpLine(change)}${entry.defense !== undefined ? `（${DEFENSE_NAMES[entry.defense]}）` : ''}`);
      appliedSummary.push(`${tCh.name}受${finalDmg}`);
    }
    pushCombatLedger(c, `${p.attacker}→「${p.spellName}」落账：${appliedSummary.join('、')}${usedNote}`, p.seq);
    return;
  }

  const st = p.effect;
  const { applied, immune, broken } = settleState(c, st, { attacker: p.attacker }, service.roller, service.globalEffects());
  lines.push(...immune);
  pushCombatLedger(c, `${p.attacker}→「${st.stateName}」生效(${applied.join('、')})${usedNote}`, p.seq);
  lines.push(`「${st.stateName}」生效，已挂载至「${applied.join('、')}」`, ...broken, ...(st.warnings ?? []));
}

function settle(service: Service, c: Campaign, p: PendingRoll, reacted: boolean, lines: string[]) {
  assertWindowClosed(p);
  clearPendingRoll(c);
  if (p.kind === 'attack' && !canTriggerDamagedReaction(p)) refundDamagedReactions(c, p, lines);
  const summary = p.used.map((u) => `${u.by}「${u.name}」${u.effect}`).join('；');
  const usedNote = summary ? `（反应明细：${summary}）` : '';
  if (summary && !reacted) lines.push(`本笔反应汇总：${summary}（回复群聊时务必报出反应骰点数，勿漏报）`);
  if (p.countered) {
    pushCombatLedger(c, `${describePending(p)}被 ${p.counteredBy} 反制失效${usedNote}`, p.seq);
    const slotMsg = is5r(c)
      ? (p.casterSlotRefunded === true ? '5R 规则：已自动退还目标法术位' : '5R 规则：不消耗施法者法术位，请勿扣除')
      : '施法者已消耗的法术位不退还';
    lines.push(`${describePending(p)}已被 ${p.counteredBy} 反制失效，没有产生任何效果（${slotMsg}）。`);
  } else if (p.kind === 'spell') {
    settleSpell(service, c, p, usedNote, lines);
  } else if (p.kind === 'roll') {
    lines.push(...settleCheck(service, c, p));
  } else {
    const result = settleAttack(c, p, service.roller, service.globalEffects(), { usedNote });
    lines.push(...result.lines, ...result.mastery);
  }
  lines.push(c.initiative ? '继续结算这个回合；这一只行动完了再 next。' : '待结算已落账，继续探索叙述。', SECRET_NOTE);
  return lines.join('\n') + combatLedgerSuffix(c);
}

export function resolvePending(kit: ToolKit, c: Campaign, args: Args, exec: Exec): { text: string; reopened: boolean } {
  const p = requirePending(c);
  const target = requireCharacter(c, String(args.target ?? ''));
  const rx = parseReaction(args);
  const d20 = pendingTarget(p, target.name, rx?.counterspell === true);
  const dmOverride = rx?.dmOverride ?? (args.dm_override === true);
  if (args.ask_reactions !== undefined) return askReactions(c, p, args, dmOverride);
  if (args.cancel === true) {
    clearPendingRoll(c);
    const cancelled = `${describePending(p)}作废`;
    pushLog(c, cancelled);
    return { text: `${cancelled}，没有落账。已经花掉的资源不退：整件事不该发生的话用 dnd_undo roll=R${p.seq}。`, reopened: false };
  }

  declineReactions(c, p, args.decline, rx?.by, dmOverride);
  const { lines, reopened } = rx ? applyReaction(kit, c, p, d20, rx, exec) : { lines: [], reopened: false };
  const waiting = waitingOn(p);
  if (p.kind === 'attack' && !p.countered) {
    if (pendingHit(p) && p.rawDamage === undefined) lines.push(rollMissingDamage(kit.service, c, p));
    // 命中阶段的最后一个答复即使带了 settle，也不能跳过新解锁的受伤后反应。
    const postDamage = waiting.length ? [] : unlockDamagedReactors(c, p);
    if (postDamage.length) {
      p.at = Date.now();
      lines.push(pendingState(p));
      lines.push(`命中已确认，现在询问受伤后反应：${postDamage.map((r) => `${r.character}·${r.reaction}`).join('、')}。先停下等本人答复，再 settle=true 落账。`);
      lines.push(SECRET_NOTE);
      return { text: lines.join('\n'), reopened: true };
    }
  }
  if (args.settle === true) return { text: settle(kit.service, c, p, !!rx, lines), reopened };
  const notice = waitingNotice(p, waiting, !!rx);
  lines.push(pendingState(p), notice.text, SECRET_NOTE);
  return { text: lines.join('\n'), reopened: reopened || notice.reopened };
}
