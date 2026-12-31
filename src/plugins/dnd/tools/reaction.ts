/** 一次已声明的反应。先核对授权，再耗资源、改骰，最后登记反应名额。 */
import {
  type Campaign, type Character, type PendingAttack, type PendingD20, type PendingRoll,
  activateShield, assertDeclaredByOwner, hasActiveShield, is5r, pushLog, requireCharacter, restoreResource, spendReaction, useResource,
} from '../../../dnd/campaign.ts';
import { describePending } from '../../../dnd/combat-state.ts';
import { upsertActiveState } from '../../../dnd/conditions.ts';
import { rollD20, signedRoll } from '../../../dnd/dice.ts';
import {
  assertReactionAuthorized, availableSpellSlots, consumesReaction, findReactor, hostileSpellcasterHints,
  isAbsorbElementsReaction, isCounterspellReaction, isPlayerReactor, isShieldReaction, minReactionSpellSlot,
  parseSlotLevel, reactionGrant, reactionsOf, refreshReactors, sameReactionName, tracksSpellSlots,
} from '../../../dnd/pending-attack.ts';
import { ABILITY_NAMES, type Ability, abilityModifier, parseAbility, proficiencyBonus } from '../../../dnd/rules.ts';
import { type Exec, type ToolKit, int, recordSpentSlot, rollConstitutionSave, str } from './shared.ts';

type Args = Record<string, unknown>;

export function parseReaction(args: Args) {
  if (args.reaction === undefined) return;
  const raw = args.reaction as Args;
  const name = str(raw.name) ?? '反应';
  return {
    raw, name, by: String(raw.by ?? ''), declaredBy: args.declared_by,
    dmOverride: args.dm_override === true || raw.dm_override === true,
    counterspell: raw.counterspell === true || isCounterspellReaction(name),
  };
}

type Reaction = NonNullable<ReturnType<typeof parseReaction>>;

/** 明确指定的资源不能换。卡上默认环位用完才尝试升环，未登记法术位的卡允许手动记账。 */
function reactionResource(ch: Character, rx: Reaction, key: string | undefined, amount: number): string | undefined {
  const explicit = str(rx.raw.spend);
  if (explicit !== undefined) return explicit;
  const min = minReactionSpellSlot(rx.name);
  if (key !== undefined) {
    const resource = ch.resources?.[key];
    if (min === undefined || (resource && resource.current >= amount)) return key;
    if (resource) {
      const level = parseSlotLevel(key);
      return level === undefined ? key : availableSpellSlots(ch, Math.max(level, min))[0]?.key ?? key;
    }
  }
  const requested = int(rx.raw.slot_level);
  const level = requested ?? min;
  if (level === undefined) return;
  const slots = availableSpellSlots(ch, level);
  const slot = requested === undefined ? slots[0] : slots.find((s) => s.level === level);
  if (slot) return slot.key;
  if (tracksSpellSlots(ch)) throw new Error(`${ch.name} 没有可用的 ${level} 环及以上法术位`);
}

function castingAbility(ch: Character, raw: Args): Ability {
  const explicit = str(raw.spell_ability);
  if (explicit !== undefined) {
    const ability = parseAbility(explicit);
    if (!ability) throw new Error(`未知施法属性「${explicit}」`);
    return ability;
  }
  const cls = `${ch.className ?? ''} ${ch.notes ?? ''}`;
  if (/法师|奇械师|wizard|artificer/i.test(cls)) return 'int';
  if (/牧师|德鲁伊|游侠|cleric|druid|ranger/i.test(cls)) return 'wis';
  if (/术士|邪术师|吟游诗人|诗人|圣武士|sorcerer|warlock|bard|paladin/i.test(cls)) return 'cha';
  let best: Ability = 'int';
  for (const ab of ['wis', 'cha'] as const) {
    if (ch.abilities[ab] > ch.abilities[best]) best = ab;
  }
  return best;
}

function counterspell(
  kit: ToolKit, c: Campaign, p: PendingRoll, reactor: Character, raw: Args, spentSlot: number | undefined, exec: Exec,
): string {
  if (p.countered) throw new Error(`${describePending(p)}已经被 ${p.counteredBy} 反制了`);
  const { service, rollId } = kit;
  if (is5r(c)) {
    const caster = requireCharacter(c, p.attacker);
    const ab = castingAbility(reactor, raw);
    const dc = int(raw.save_dc) ?? (8 + proficiencyBonus(reactor.level) + abilityModifier(reactor.abilities[ab]));
    const id = rollId(c, exec);
    const { saved, saveDesc } = rollConstitutionSave(c, caster, dc, ['法术反制', 'counterspell'], service.roller, service.globalEffects());
    const dcLabel = reactor.kind === 'monster' ? '' : `（DC ${dc}）`;
    const prefix = `5R 法术反制${dcLabel}：${caster.name} 体质豁免 ${saveDesc} → `;
    if (saved) return `${prefix}成功，未被反制，法术继续生效 #R${id}`;
    p.countered = true;
    p.counteredBy = reactor.name;
    let slotNote = `按 5R 规则不消耗 ${caster.name} 的法术位（本次未预扣，请勿扣除）`;
    if (p.casterSpentSlot) {
      const refunded = restoreResource(c, caster.name, p.casterSpentSlot.key, p.casterSpentSlot.amount);
      p.casterSlotRefunded = true;
      slotNote = `已自动退还 ${caster.name} 的「${refunded.key}」（${refunded.before}→${refunded.resource.current}/${refunded.resource.max}）`;
    }
    return `${prefix}失败，原法术失效；${slotNote} #R${id}`;
  }

  // 5e 同环及以下自动反制，不需要施法属性检定。
  const slot = int(raw.slot_level) ?? spentSlot ?? 3;
  if (p.spellLevel === undefined || p.spellLevel <= slot) {
    p.countered = true;
    p.counteredBy = reactor.name;
    return `${slot} 环法术反制自动成功，${describePending(p)}失效`;
  }
  const ab = castingAbility(reactor, raw);
  const jack = /诗人|bard/i.test(reactor.className ?? '') && reactor.level >= 2 ? Math.floor(proficiencyBonus(reactor.level) / 2) : 0;
  const id = rollId(c, exec);
  const roll = rollD20(abilityModifier(reactor.abilities[ab]) + jack, 'none', service.roller);
  const ok = roll.total >= 10 + p.spellLevel;
  if (ok) {
    p.countered = true;
    p.counteredBy = reactor.name;
  }
  return `${ABILITY_NAMES[ab]}检定 ${roll.detail}（${ok ? '反制成功，目标法术失效' : '未达反制要求，法术继续生效'} #R${id}）`;
}

/** 只换 d20，保留原修正和已用反应。重击状态可能改变，攻击的旧伤害与附伤一起作废。 */
function rerollD20(kit: ToolKit, c: Campaign, d20: PendingAttack | PendingD20, exec: Exec): string {
  const attack = 'kind' in d20;
  if (!attack && d20.autoFailed !== undefined) throw new Error('自动失败的豁免没有骰子可重掷');
  const modifier = d20.modifier ?? d20.total - d20.natural;
  const r = rollD20(modifier, d20.advantage, kit.service.roller, { elvenAccuracy: attack && d20.elvenAccuracy });
  const id = kit.rollId(c, exec);
  const old = attack ? d20.rollDetail : d20.detail;
  d20.natural = r.natural;
  d20.total = r.total;
  if (attack) {
    d20.rollDetail = r.detail;
    d20.crit = r.natural >= (d20.critThreshold ?? 20);
    delete d20.rawDamage;
    delete d20.damageDetail;
    for (const rider of d20.riders ?? []) {
      delete rider.rawDamage;
      delete rider.detail;
    }
  } else {
    d20.detail = r.detail;
  }
  return `${attack ? '' : d20.name + ' '}重掷 #R${id}：${old} 作废 → ${r.detail}`;
}

export function applyReaction(
  kit: ToolKit, c: Campaign, p: PendingRoll, d20: PendingAttack | PendingD20 | undefined, rx: Reaction, exec: Exec,
) {
  const { name, raw, dmOverride } = rx;
  const { service, memberId, sendersOf } = kit;
  const reactor = findReactor(c, p, rx.by, name, { dmOverride });
  const def = reactionsOf(reactor).find((r) => sameReactionName(r.name, name));
  assertReactionAuthorized(p, reactor, name, raw.authorization, { dmOverride });
  if (rx.declaredBy !== undefined && !dmOverride) {
    assertDeclaredByOwner(reactor, { declaredBy: memberId(exec, rx.declaredBy, 'declared_by'), recentSenders: sendersOf(exec) }, '反应');
  }
  const usedDmOverride = dmOverride && isPlayerReactor(reactor) && !reactionGrant(p, reactor.name, name);
  const shield = isShieldReaction(name);
  if (shield && hasActiveShield(c, reactor)) {
    throw new Error(`${reactor.name} 的「护盾术」已在生效中（+5 AC 且免疫魔法飞弹，持续至自己下回合开始），无需重复施放，未扣减法术位与反应`);
  }
  const spendAmount = Math.max(1, int(raw.spend_amount) ?? def?.cost ?? 1);
  const key = reactionResource(reactor, rx, def?.resource, spendAmount);
  const spent = key === undefined ? undefined : useResource(c, reactor.name, key, spendAmount);
  const slot = recordSpentSlot(c, reactor.name, spent?.key, name, true);

  const effects: string[] = [];
  if (rx.counterspell) effects.push(counterspell(kit, c, p, reactor, raw, slot?.level, exec));
  const reroll = str(raw.reroll);
  if (reroll) {
    if (!d20) throw new Error('当前待结算窗口不支持重掷 d20');
    if (reroll.toLowerCase() !== 'd20') throw new Error('reroll 只支持 "d20"：整颗 d20 重掷，必须用新结果');
    effects.push(rerollD20(kit, c, d20, exec));
  }
  const attackMod = str(raw.attack_mod);
  if (attackMod) {
    if (!d20) throw new Error('当前待结算窗口不支持 attack_mod');
    const r = signedRoll(attackMod, service.roller);
    if ('kind' in d20) d20.attackMod += r.total;
    else d20.mod += r.total;
    effects.push(`${'kind' in d20 ? '攻击' : `${d20.name} 的骰`} ${r.detail}`);
  }
  const acMod = int(raw.ac_mod) ?? (shield && p.kind === 'attack' ? 5 : undefined);
  if (acMod !== undefined) {
    if (p.kind !== 'attack') throw new Error('ac_mod 只对攻击有用；豁免/检定用 attack_mod 加减那一骰');
    p.acMod += acMod;
    if (shield && reactor.name === p.target && acMod === 5) activateShield(c, reactor);
    effects.push(`AC ${acMod >= 0 ? '+' : ''}${acMod}`);
  }
  if (shield && p.kind === 'spell' && p.effect.kind === 'magic_missile') {
    p.shieldedTargets = [...new Set([...(p.shieldedTargets ?? []), reactor.name])];
    activateShield(c, reactor);
    effects.push('护盾术完全挡下魔法飞弹并 +5 AC 至下回合开始');
  }
  if (isAbsorbElementsReaction(name)) {
    upsertActiveState(c, reactor, { name: '吸收元素', source: reactor.name, roundsLeft: 1, expires: 'start_of_source_turn' });
    effects.push('吸收元素生效至下回合开始');
  }
  const damageMod = str(raw.damage_mod);
  if (damageMod) {
    if (p.kind === 'spell') throw new Error('法术反制窗口不支持 damage_mod');
    if (p.kind === 'roll' && !p.damage) throw new Error('这笔没有伤害，damage_mod 用不上');
    const r = signedRoll(damageMod, service.roller);
    p.damageMod += r.total;
    effects.push(`伤害 ${r.detail}`);
  }

  const counter = def?.counter === true && p.kind === 'attack';
  const effect = effects.join('，') || (counter ? '反手打回去' : '无数值变化');
  const state = c.initiative;
  const consumed = state !== undefined && consumesReaction(c, p, reactor.name, name);
  p.used.push({
    by: reactor.name, name, effect,
    ...(spent && { spendKey: spent.key, spendAmount }),
    ...(consumed && { consumedReaction: true }),
  });
  p.claimed = p.claimed.filter((o) => o.character !== reactor.name);
  if (consumed) {
    spendReaction(c, reactor.name);
    if (counter) (state.counterAttacks ??= []).push({ by: reactor.name, target: p.attacker, name });
  }
  pushLog(c, `${reactor.name} 用「${name}」（${effect}${usedDmOverride ? '，DM覆盖授权' : ''}）`);
  const spentSuffix = spent ? `，用掉「${spent.key}」${spent.before}→${spent.resource.current}/${spent.resource.max}` : '';
  const overrideSuffix = usedDmOverride ? '（DM 覆盖授权，请在回复中简要说明原因）' : '';
  const lines = [`${reactor.name} 用「${name}」：${effect}${spentSuffix}${overrideSuffix}`];
  if (slot?.warning) lines.push(slot.warning);
  if (rx.counterspell && reactor.kind !== 'monster') lines.push(...hostileSpellcasterHints(c, reactor, { kind: 'spell', spellName: name }));
  if (counter) {
    lines.push(`${name} 是一次新的攻击，不改这笔的数字：这笔落账之后，用 dnd_check character=${reactor.name} type=attack target=${p.attacker} reaction=true 结算还击（还击不打中也不影响这笔）。`);
  }
  const fresh = reroll && p.kind === 'attack' ? refreshReactors(c, p) : [];
  if (fresh.length) {
    p.at = Date.now();
    lines.push(`按新结果 ${fresh.map((r) => `${r.character}·${r.reaction}`).join('、')} 也能反应了，窗口重开，先问他们。`);
  }
  return { lines, reopened: fresh.length > 0 };
}
