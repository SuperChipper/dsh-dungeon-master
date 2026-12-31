/** 法术反制窗口和施法效果。立即生效与反应结束后落账使用同一份区域或状态参数。 */
import { upsertBattleZone } from '../../../dnd/battlefield.ts';
import { type Campaign, type Character, type PendingSpell, activateShield, setPendingRoll, spendReaction } from '../../../dnd/campaign.ts';
import { applyEffectConditions, checkAllAirborneCrashes } from '../../../dnd/combat-effects.ts';
import { canReact, findCharacter, reactionBlocked } from '../../../dnd/combat-state.ts';
import { breakConcentration, upsertActiveState } from '../../../dnd/conditions.ts';
import type { CustomEffectDef } from '../../../dnd/custom-effects.ts';
import type { Roller } from '../../../dnd/dice.ts';
import { formatZoneSummary } from '../../../dnd/zones.ts';
import type { Exec, ToolKit } from './shared.ts';

type Spell = Pick<PendingSpell, 'attacker' | 'target' | 'reactors' | 'spellName' | 'spellLevel' | 'casterSpentSlot' | 'effect'>;
export type StateEffect = Extract<PendingSpell['effect'], { kind: 'state' }>;

/** 魔法飞弹可复用公共伤害骰的编号，其他法术在开窗时编号。 */
export function holdSpell(kit: ToolKit, c: Campaign, exec: Exec, spell: Spell, seq = kit.rollId(c, exec)): PendingSpell {
  const pending: PendingSpell = { kind: 'spell', seq, at: Date.now(), ...spell, declined: [], claimed: [], used: [] };
  setPendingRoll(c, pending);
  kit.deps.onPendingAttack?.(kit.recordOf(exec));
  return pending;
}

/** 立即施放与反制窗口关闭后共用，区域只在实际生效时落地。 */
export function settleZone(c: Campaign, effect: Extract<PendingSpell['effect'], { kind: 'zone' }>) {
  const { zone, broken, affected } = upsertBattleZone(c, effect.zoneInput);
  const lines = [`已放置持续区域：${formatZoneSummary(zone, c)}`];
  if (affected.length) lines.push(`当前处于区域内的单位：${affected.join('、')}`);
  lines.push(...broken);
  if (effect.spellWarn !== undefined) lines.push(effect.spellWarn);
  return { zone, lines };
}

export function spendAvailableReaction(c: Campaign, ch: Character): boolean {
  if (!c.initiative || !canReact(ch) || reactionBlocked(c, ch.name) !== undefined) return false;
  spendReaction(c, ch.name);
  return true;
}

/** 立即施法的目标刚通过校验。跨窗口结算时按名字重查，已离场的目标可能已不存在。 */
export function settleState(
  c: Campaign, effect: StateEffect, cast: { caster: Character; targets: Character[] } | { attacker: string },
  roller: Roller, globalEffects: Record<string, CustomEffectDef>,
) {
  const direct = 'caster' in cast;
  const source = direct ? cast.caster.name : cast.attacker;
  const { stateName: name, concentration, rounds, expires, hitBonus, acBonus, slotLevel, saveDc, ongoing } = effect;
  const broken = concentration
    ? [...breakConcentration(c, source, `改换专注为「${name}」`), ...checkAllAirborneCrashes(c, roller, globalEffects)]
    : [];
  // 即时回执将免疫提示按目标顺序附在末尾，窗口落账则把免疫者单列到生效名单之前。
  const immune: string[] = direct ? broken : [];
  const applied: string[] = [];
  const options = { source, concentration, roundsLeft: rounds, expires, hitBonus, acBonus, slotLevel, saveDc };
  const targets = direct ? cast.targets : effect.targets.map((n) => findCharacter(c, n));
  for (const target of targets) {
    if (!target) continue;
    if (direct && name === '护盾术') {
      activateShield(c, target);
      if (target.name === source) spendAvailableReaction(c, cast.caster);
    } else if (ongoing) {
      const result = applyEffectConditions(c, target, effect.conditions ?? [name], {
        ...options, ongoing, replaceConcentration: false, globalEffects, roller,
      });
      if (result.applied.length) applied.push(target.name);
      if (result.immune.length) immune.push(`${target.name} 免疫「${result.immune.join('、')}」`);
    } else {
      const up = upsertActiveState(c, target, { name, ...options }, { replaceConcentration: false, globalEffects });
      broken.push(...up.broken);
      if (up.immune) immune.push(`${target.name} 免疫「${name}」`);
      else applied.push(target.name);
    }
  }
  broken.push(...checkAllAirborneCrashes(c, roller, globalEffects));
  return { applied, immune, broken };
}
