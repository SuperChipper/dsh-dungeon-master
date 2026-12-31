/** dnd_check。批量攻击先校验全部参数，每一击仍单独提交，便于反应打断与按骰号撤销。 */
import { type Roller, rollD20, rollExpression, rollStateDice } from '../../../dnd/dice.ts';
import {
  type ActOptions, type AttackRoll, type Campaign, type Character, type PendingAttack, type PendingCheck,
  type ReactorOption, type Weapon, armorClass, assertCanAct, assertDeclaredByOwner, assertNoPending, attackModifier,
  checkAllAirborneCrashes, checkModifier, deathSave, findCharacter, findWeapon, hexbladeCurseOn, inInitiative,
  is5r, isDelegated, isDmDelegated, isRangedWeapon, pushCombatLedger, pushLog, requireCharacter, requireInitiative,
  requireResource, setPendingRoll, spendReaction, usesElvenAccuracy, useResource, weaponAttackModifier,
} from '../../../dnd/campaign.ts';
import {
  type CollectedRider, assertTurnActionAllowed, breakConcentration, collectHitRiders, computeAttackStateMods,
  computeCheckStateMods, computeDefenseStateMod, computeSaveStateMods, ensureTurnState, formatStateModSummary,
  hasCondition, hasUsedOncePerTurn, markOncePerTurnUsed, removeActiveState, unhandledCombatPassives,
} from '../../../dnd/conditions.ts';
import { ABILITY_NAMES, type Ability, type Skill, SKILLS, parseAbility, parseSkill, proficiencyBonus, skillLabel } from '../../../dnd/rules.ts';
import { gridOf } from '../../../dnd/grid.ts';
import { attackRangeNote, canReact, cellOf, combatDistanceFeet, combatReachabilityHint, weaponReach } from '../../../dnd/battlefield.ts';
import {
  assertReactionAuthorized, attackOutcome, eligibleReactors, eligibleSpellReactors, holdNotice, hostileSpellcasterHints,
  isPlayerReactor, manualReactors, mergeReactors,
} from '../../../dnd/pending-attack.ts';
import { parseDefense, parseSaveTargets } from '../../../dnd/save-effect.ts';
import {
  type Exec, type ToolKit, HIDDEN_ROLL_NOTE, SECRET_NOTE, advantageOf, attackExpression, combatLedgerSuffix,
  critExpression, int, onHitArg, recordSmiteBonus, recordSpentSlot, rollHitDamage, settleAttack, str, strList,
} from './shared.ts';
import { saveEffectText } from './save-roll.ts';

type Args = Record<string, unknown>;
export const MAX_BATCH_ATTACKS = 6;
export const MAX_BATCH_RIDERS = 3;
const SPEND_REACTION = '单独消耗反应；当前窗口请用带 authorization 的 dnd_apply reaction 处理';
const BATCH_ATTACK_KEYS = ['character', 'type', 'target', 'weapon', 'ability', 'damage_type', 'advantage', 'crit_on', 'bonus', 'declared_by', 'skip_mastery', 'attacks'];

const BARDIC_INSPIRATION_KEY_RE = /^(诗人激励|诗人激励骰|激励骰|Bardic Inspiration)$/i;

/** 掷骰消耗资源：若传「诗人激励」且角色身上持有 [诗人激励] 状态，优先消耗该状态，避免误扣兼职诗人的资源池或要求非诗人建假资源。 */
function spendCheckResource(c: Campaign, ch: Character, args: Args) {
  const spendKey = str(args.spend);
  if (spendKey === undefined) return;
  if (BARDIC_INSPIRATION_KEY_RE.test(spendKey) && hasCondition(ch, '诗人激励')) {
    removeActiveState(ch, '诗人激励');
    pushLog(c, `${ch.name} 消耗了身上的「诗人激励」`);
    return { note: '消耗了身上的「诗人激励」' };
  }
  const spent = useResource(c, ch.name, spendKey);
  return { note: `用掉「${spent.key}」，剩 ${spent.resource.current}/${spent.resource.max}`, key: spent.key };
}

type BatchStrike = {
  damage?: string;
  damageType?: string;
  riders: CollectedRider[];
  result?: { hit: boolean; damage: number; pending: boolean; stop?: string };
};

function batchObject(value: unknown, keys: string[], label: string): Args {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 必须是对象`);
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error(`${label} 只能给 ${keys.join('、')}`);
  return value as Args;
}

function validateBatchDamage(expression: string): void {
  // 校验普通命中和重击，但绝不消耗真正的骰子。
  for (const expr of [expression, critExpression(expression)]) {
    if (!Number.isSafeInteger(rollExpression(expr, (sides) => sides).total)) throw new Error('伤害超出骰子数值范围');
  }
}

// SRD 怪物可能只有卡面攻击数值。无武器列表时保留传入的名称作描述，PC 仍严格查武器。
function attackWeapon(ch: Character, name?: string): Weapon | undefined {
  if (name === undefined || (ch.kind !== 'pc' && !ch.weapons?.length)) return;
  return findWeapon(ch, name);
}

function isDown(ch: Character): boolean {
  return ch.hp <= 0 || hasCondition(ch, '死亡');
}

export function runCheck(kit: ToolKit, args: Args, exec: Exec): string {
  if (args.attacks === undefined) return checkOne(kit, args, exec);
  const { service, recordOf } = kit;
  if (args.type !== 'attack') throw new Error('attacks 只用于 type=attack');
  batchObject(args, BATCH_ATTACK_KEYS, '批量攻击的参数（扣资源、手动挂反应或让玩家另选时请逐击调用）');
  const raw = args.attacks;
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_BATCH_ATTACKS) {
    throw new Error(`attacks 要填 2–${MAX_BATCH_ATTACKS} 项，每项是一次攻击`);
  }
  for (const key of ['weapon', 'ability', 'damage_type'] as const) {
    if (args[key] !== undefined && str(args[key]) === undefined) throw new Error(`${key} 要填非空字符串`);
  }
  if (args.ability !== undefined && parseAbility(String(args.ability)) === undefined) throw new Error('攻击属性不认识');
  const key = recordOf(exec).sessionKey;
  const { campaign: c } = service.require(key);
  requireInitiative(c);
  assertNoPending(c, '批量攻击');
  const actor = requireCharacter(c, String(args.character ?? ''));
  const target = requireCharacter(c, String(args.target ?? ''));
  if (!inInitiative(c, target.name)) throw new Error('批量攻击的目标须在当前先攻表内');
  if (isDown(target)) throw new Error('目标已经倒下，不能批量攻击');
  const weapon = attackWeapon(actor, str(args.weapon));
  const strikes: BatchStrike[] = raw.map((value, i) => {
    const label = `第 ${i + 1} 击`;
    const entry = batchObject(value, ['damage', 'damage_type', 'riders'], label);
    const damage = str(entry.damage), damageType = str(entry.damage_type);
    if (entry.damage !== undefined && damage === undefined) throw new Error(`${label} damage 要填非空骰子表达式`);
    if (entry.damage_type !== undefined && damageType === undefined) throw new Error(`${label} damage_type 要填非空字符串`);
    const expression = attackExpression(actor, weapon, damage);
    if (expression === undefined) throw new Error(`${label}缺伤害公式：传武器或 damage`);
    validateBatchDamage(expression);
    const extras = entry.riders;
    if (extras !== undefined && (!Array.isArray(extras) || extras.length === 0 || extras.length > MAX_BATCH_RIDERS)) {
      throw new Error(`${label} riders 要填 1–${MAX_BATCH_RIDERS} 项`);
    }
    const riders: CollectedRider[] = (extras ?? []).map((value) => {
      const rider = batchObject(value, ['damage', 'damage_type'], `${label}附伤`);
      const expression = str(rider.damage), damageType = str(rider.damage_type);
      if (expression === undefined || damageType === undefined) throw new Error(`${label}附伤要同时给 damage、damage_type`);
      validateBatchDamage(expression);
      return { label: damageType, expression, damageType };
    });
    return { damage, damageType, riders };
  });

  let rolled = 0, settled = 0, hits = 0, damage = 0;
  let stop: string | undefined;
  let failed = false;
  const lines: string[] = [];
  const total = strikes.length;
  for (const [index, strike] of strikes.entries()) {
    try {
      // 独立落盘及骰号，让下一击读取新状态，也让 dnd_undo 能只退最后一击。
      const result = checkOne(kit, { ...args, damage: strike.damage, damage_type: strike.damageType ?? args.damage_type },
        { ...exec, label: `${exec.label ?? 'dnd_check'}（第 ${index + 1}/${total} 击）`, rolls: [] }, strike);
      lines.push(`【第 ${index + 1}/${total} 击】${result}`);
    } catch (error) {
      if (rolled === 0) throw error;
      failed = true;
      stop = `第 ${index + 1} 击异常：${error instanceof Error ? error.message : String(error)}。先核对账本，不要重掷已结算的攻击`;
      break;
    }
    rolled++;
    const result = strike.result!;
    if (!result.pending) {
      settled++;
      if (result.hit) hits++;
      damage += result.damage;
    }
    if (result.stop !== undefined) { stop = result.stop; break; }
  }
  const remaining = rolled === total ? '' : failed
    ? `；还有 ${total - rolled} 击未确认，不会自动继续`
    : `；后续 ${total - rolled} 击未掷，不会自动继续`;
  const summary = `【连击${settled === total ? '完成' : '停止'}】已结 ${settled}/${total} 击，命中 ${hits} 击，伤害合计 ${damage}（抗性、免疫及易伤调整后，扣临时生命前）${stop === undefined ? '' : `；${stop}`}${remaining}。`;
  const final = service.store.load(key);
  const finalActor = final === undefined ? undefined : findCharacter(final, actor.name);
  const splitMoveHint = rolled < total && stop === '目标已倒下' && final !== undefined && finalActor !== undefined
    ? combatReachabilityHint(final, finalActor, service.globalEffects(), { always: true })
    : undefined;
  const splitMoveLine = splitMoveHint !== undefined
    ? `\n【拆分移动提示】${actor.name} 还有 ${total - rolled} 击未掷；${splitMoveHint}。`
    : '';
  return `${lines.join('\n')}\n${summary}${splitMoveLine}\n${SECRET_NOTE}${final === undefined ? '' : combatLedgerSuffix(final)}`;
}

function checkOne(kit: ToolKit, args: Args, exec: Exec, batch?: BatchStrike): string {
  return kit.mutate(exec, (c) => {
    const type = String(args.type);
    if (args.on_hit !== undefined && type !== 'attack') throw new Error('on_hit 只用于攻击');
    const name = String(args.character ?? '');
    const actor = findCharacter(c, name);
    const reaction = args.reaction === true;
    const dmOverride = args.dm_override === true;
    if (dmOverride && str(args.declared_by) === undefined && !reaction && args.use_reaction !== true && !(actor && isDelegated(actor))) {
      throw new Error('dnd_check: dm_override 还要给 declared_by（提出委托的玩家编号，如 U4），并在回复里写明是谁委托的（若角色已打托管标记或为反应覆盖则免填 declared_by）');
    }
    // undefined 表示没有请求挂起，空数组则表示 DM 主动挂起但未点名。
    const holdFor = args.hold === true || args.hold_for !== undefined ? manualReactors(c, args.hold_for) : undefined;
    if (holdFor !== undefined) {
      if (c.initiative === undefined && type === 'attack') throw new Error('攻击待结算只在战斗中用，先用 dnd_initiative start');
      if (args.secret === true) throw new Error('暗骰不能挂起：挂起要把成败告诉玩家，才好决定用不用反应');
      if (type === 'death') throw new Error('死亡豁免不挂起');
      assertNoPending(c, '再挂起一笔');
    }

    const owner = () => ({
      declaredBy: kit.memberId(exec, args.declared_by, 'declared_by'), recentSenders: kit.sendersOf(exec), dmOverride,
    });
    function declare(ch: Character, combatOnly = false): ActOptions {
      if (reaction && c.initiative) c.initiative.rebrief = true;
      const options = { ...owner(), reaction, ignoreStateMods: args.ignore_state_mods === true, combatOnly };
      assertCanAct(c, ch, options);
      return options;
    }

    const targets = type === 'save' ? parseSaveTargets(args.targets) : undefined;
    if (targets?.length) {
      // 群体效果的 character 是来源。角色主动施法需要授权，陷阱等无卡来源不用。
      assertNoPending(c, '结算豁免效果');
      if (actor) {
        const options = declare(actor, true);
        if (args.use_reaction === true) spendDeclaredReaction(c, actor, options);
      }
      return saveEffectText(kit, c, args, targets, actor ?? str(args.character) ?? '效果', exec, holdFor);
    }

    const ch = actor ?? requireCharacter(c, name);
    if (type === 'save' && (str(args.damage) !== undefined || strList(args.on_fail_conditions)?.length)) {
      // 单体带效果的豁免由掷骰者自己承受，仍走统一豁免结算。
      assertNoPending(c, '结算豁免效果');
      return saveEffectText(kit, c, args, [{ name: ch.name, defense: parseDefense(args.defense) }], undefined, exec, holdFor);
    }
    if (type === 'attack') {
      const onHit = onHitArg(args.on_hit);
      let weapon: Weapon | undefined;
      if (onHit) {
        requireResource(ch, onHit.spend);
        weapon = attackWeapon(ch, str(args.weapon));
        if (attackExpression(ch, weapon, str(args.damage)) === undefined) throw new Error('on_hit 要先给 weapon 或基础 damage');
      }
      const attack = prepareAttack(c, ch, args, declare(ch, true), weapon, batch);
      return resolveAttack(kit, c, args, exec, { ch, onHit, ...attack }, holdFor, batch);
    }

    // 豁免和死亡豁免是被动的，除非主动消耗反应，否则不需要宣告。
    const options = type === 'save' || type === 'death' ? undefined : declare(ch);
    if (args.use_reaction === true) {
      assertNoPending(c, SPEND_REACTION);
      spendDeclaredReaction(c, ch, options ?? owner());
    }
    if (type === 'death') {
      const spent = spendCheckResource(c, ch, args);
      const spentNote = spent ? `\n${spent.note}` : '';
      const id = kit.rollId(c, exec);
      const r = deathSave(c, ch.name, kit.service.roller);
      return `${r.name} 死亡豁免 ${r.detail}：${{ success: '成功', failure: '失败', stable: '三次成功，伤势稳定', dead: '死亡', revived: '天然 20，恢复 1 HP 醒来' }[r.outcome]}（成功 ${r.successes}/3，失败 ${r.failures}/3） #R${id}${spentNote}${combatLedgerSuffix(c)}`;
    }
    return resolveCheck(kit, c, args, exec, ch, type, holdFor);
  });
}

function spendDeclaredReaction(c: Campaign, ch: Character, options: ActOptions): void {
  assertDeclaredByOwner(ch, options, '反应');
  spendReaction(c, ch.name);
}

// 明示的额外骰先掷，再按状态顺序投加减骰，最后投 d20。
function rollBonuses(args: Args, bonusDice: string | undefined, autoDice: string[] | undefined, roller: Roller) {
  const extra = bonusDice === undefined ? undefined : rollExpression(bonusDice, roller);
  const auto = rollStateDice(autoDice, roller);
  const bonus = (int(args.bonus) ?? 0) + (extra?.total ?? 0) + auto.total;
  return { bonus, details: auto.details, extraNote: extra ? `（含额外骰 ${extra.detail}）` : '' };
}

function resolveCheck(
  kit: ToolKit, c: Campaign, args: Args, exec: Exec, ch: Character, type: string, holdFor?: ReactorOption[],
): string {
  let ability: Ability | undefined;
  let skill: Skill | undefined;
  if (type === 'skill') {
    skill = parseSkill(String(args.skill ?? ''));
    if (skill === undefined) throw new Error(`dnd_check: 未知技能 ${String(args.skill ?? '')}。可用：${Object.values(SKILLS).map((s) => s.name).join('、')}`);
    ability = SKILLS[skill].ability;
  } else if (type === 'ability' || type === 'save') {
    ability = parseAbility(String(args.ability ?? ''));
    if (ability === undefined) throw new Error(`dnd_check: 未知属性 ${String(args.ability ?? '')}`);
  } else {
    throw new Error(`dnd_check: 未知类型 ${type}`);
  }
  const label = skill !== undefined ? `${skillLabel(skill)}检定` : `${ABILITY_NAMES[ability]}${type === 'save' ? '豁免' : '检定'}`;
  const dc = int(args.dc);
  const spent = spendCheckResource(c, ch, args);
  const spentNote = spent ? `\n${spent.note}` : '';
  const concentration = type === 'save' && args.concentration === true;
  const adv = advantageOf(args.advantage);
  const bonusDice = str(args.bonus_dice);
  const globalEffects = type === 'save' && args.ignore_state_mods !== true ? kit.service.globalEffects() : undefined;
  const vsTags = concentration ? ['concentration'] : [];
  const damageType = str(args.damage_type);
  if (damageType) vsTags.push(damageType);
  const save = globalEffects && computeSaveStateMods(ch, ability, {
    explicitAdvantage: adv, explicitBonusDice: bonusDice, vsTags, campaign: c, globalEffects,
  });
  const check = type !== 'save' && args.ignore_state_mods !== true
    ? computeCheckStateMods(c, ch, ability, { explicitAdvantage: adv }) : undefined;
  const mods = save ?? check;
  const advantage = mods?.advantage ?? adv;
  const suffix = `\n${args.secret === true ? HIDDEN_ROLL_NOTE : SECRET_NOTE}`;

  function breakOnFailure(): string {
    if (!concentration) return '';
    const lines = breakConcentration(c, ch.name, '专注豁免失败');
    if (save) lines.push(...checkAllAirborneCrashes(c, kit.service.roller, globalEffects));
    return lines.length ? `\n${lines.join('；')}` : '';
  }

  // 自动失败不掷骰，也没有可供重掷的窗口。
  if (save?.autoFail) {
    const id = kit.rollId(c, exec);
    return `${ch.name} ${label}：自动失败（${save.autoFailReason ?? '状态限制'}）${dc !== undefined ? ' → 失败' : ''} #R${id}${spentNote}${breakOnFailure()}${suffix}${combatLedgerSuffix(c)}`;
  }

  const { bonus, details, extraNote } = rollBonuses(args, bonusDice, save?.autoDice, kit.service.roller);
  const id = kit.rollId(c, exec);
  const modifier = checkModifier(ch, type, ability, skill) + (bonus + (mods?.flatBonus ?? 0));
  const roll = rollD20(modifier, advantage, kit.service.roller);
  const summary = mods && formatStateModSummary(mods.advReasons, mods.disadvReasons, advantage, [...mods.flatBonusReasons, ...details]);
  const detail = `${roll.detail}${extraNote}${summary ? ` ${summary}` : ''}`;
  const passed = dc === undefined ? undefined : roll.total >= dc;
  const verdict = passed === undefined ? ''
    : ` → ${passed ? '成功' : '失败'}${roll.natural === 20 ? '（天然 20）' : (roll.natural === 1 ? '（天然 1）' : '')}`;
  const lines = [`${ch.name} ${label}：${detail}${verdict} #R${id}${spentNote}`];
  if (passed === false && holdFor === undefined) lines.push(breakOnFailure());
  for (const note of check?.notes ?? []) lines.push(`\n【状态提示】${note}`);
  if (holdFor) {
    const p: PendingCheck = {
      kind: 'roll', seq: id, at: Date.now(), attacker: ch.name, target: ch.name, label,
      rolls: [{ name: ch.name, natural: roll.natural, modifier, advantage, total: roll.total, detail, mod: 0 }],
      dc, concentrationCheck: concentration || undefined,
      damageMod: 0, reactors: holdFor, declined: [], claimed: [], used: [],
    };
    setPendingRoll(c, p);
    kit.deps.onPendingAttack?.(kit.recordOf(exec));
    lines.push(`\n${holdNotice(p)}`);
  }
  return lines.join('') + suffix + combatLedgerSuffix(c);
}

/** 先判定窗口和授权，再扣反应；还击预付过反应，不能再次消耗。 */
function prepareAttack(
  c: Campaign, ch: Character, args: Args, options: ActOptions, weapon?: Weapon, batch?: BatchStrike,
) {
  const { reaction, dmOverride, ignoreStateMods } = options;
  const state = c.initiative;
  if (!reaction && !ignoreStateMods) assertTurnActionAllowed(ensureTurnState(c), ch, 'attack');
  const target = requireCharacter(c, String(args.target ?? ''));
  const movement = state?.movement;
  const standaloneReaction = !reaction && args.use_reaction === true;
  // 待结算攻击优先于被它打断的移动。只有借机攻击能在移动窗口内继续。
  if (state?.pending || !movement) {
    assertNoPending(c, standaloneReaction && !state?.pending ? SPEND_REACTION : '再结算攻击');
  }
  const reactor = movement?.reactors.find((r) => r.character === ch.name);
  if (movement) {
    if (movement.swapWith !== undefined) {
      throw new Error(`先处理 ${movement.target} 与 ${movement.swapWith} 的换位确认窗口（用 dnd_apply target="${movement.target}" settle=true 或 decline=["${movement.swapWith}"]），换位确认不是借机攻击`);
    }
    const matches = movement.target === target.name || state?.mounts?.[target.name] === movement.target;
    if (!reaction || !matches || !reactor || (!dmOverride && movement.declined.includes(ch.name)) || movement.used.some((r) => r.by === ch.name)) {
      throw new Error(`先处理 ${movement.target} 的借机窗口，只能由名单中的角色对移动者（或坐骑上的骑手）进行借机攻击`);
    }
  }
  const weaponName = str(args.weapon);
  const from = cellOf(c, ch), to = cellOf(c, target);
  const distanceFt = from && to && from.room === to.room
    ? combatDistanceFeet(c, from, ch, to, target, gridOf(c.battlemaps?.[from.room])) : undefined;
  if (reaction && state) {
    if (!inInitiative(c, ch.name)) {
      throw new Error(`${ch.name} 不在当前战斗的参战名单（先攻表）里，不能发动反应攻击；如确已中途参战请先调用 dnd_initiative action=join`);
    }
    if (!canReact(ch)) throw new Error(`${ch.name} 现在做不了反应`);
    weapon ??= attackWeapon(ch, weaponName);
    const reach = weapon ? weaponReach(weapon, !!movement) : Math.max(5, ch.reach ?? 5);
    if (movement && reach === undefined) throw new Error('借机攻击必须使用近战武器');
    if ((movement || weapon) && distanceFt !== undefined && reach !== undefined && distanceFt > reach) {
      throw new Error('反应近战攻击够不到目标；借机必须在移动触发处结算，不是走完后隔空攻击');
    }
    const counter = state.counterAttacks?.find((r) => r.by === ch.name && r.target === target.name);
    let name = '借机攻击';
    if (!counter && movement) {
      const claimed = movement.claimed.find((r) => r.character === ch.name
        && typeof r.authorization === 'string' && r.authorization.length > 0
        && (args.authorization === undefined || args.authorization === '' || r.authorization === args.authorization));
      name = claimed?.reaction ?? (isDmDelegated(ch) || dmOverride ? reactor?.reaction : undefined) ?? name;
      assertReactionAuthorized(movement, ch, name, args.authorization, { dmOverride });
      if (dmOverride) movement.declined = movement.declined.filter((n) => n !== ch.name);
    } else if (!counter && isPlayerReactor(ch) && !dmOverride) {
      // 不能绕过窗口，直接用 reaction=true + 玩家编号替本人宣告。
      const blocked = state.reacted?.includes(ch.name);
      throw new Error(blocked ? `${ch.name} 的反应已经用过` : 'PC 反应攻击需要本次借机窗口授权，或已授权的还击；declared_by 不能代替同意（若已托管或需 DM 覆盖，请设 delegate="dm" 或传 dm_override=true）');
    }
    if (args.declared_by !== undefined && !dmOverride) assertDeclaredByOwner(ch, options, '反应攻击');
    if (counter) state.counterAttacks = state.counterAttacks?.filter((r) => r !== counter);
    else spendReaction(c, ch.name);
    if (movement) {
      movement.used.push({ by: ch.name, name, effect: dmOverride && !isDmDelegated(ch) ? 'DM 覆盖授权并消耗反应' : '已宣告并消耗反应' });
      movement.claimed = movement.claimed.filter((r) => r.character !== ch.name);
    }
  } else if (standaloneReaction) spendDeclaredReaction(c, ch, options);
  if (typeof args.target !== 'string') throw new Error('dnd_check: 攻击需要 target');
  if (batch && (!inInitiative(c, target.name) || isDown(target))) throw new Error('战斗或目标状态已变，不能继续批量攻击');
  weapon ??= attackWeapon(ch, weaponName);
  return { target, weapon, label: weapon?.name ?? weaponName, distanceFt };
}

function attackCost(c: Campaign, ch: Character, args: Args, spellName?: string, label?: string) {
  const spent = spendCheckResource(c, ch, args);
  const slot = recordSpentSlot(c, ch.name, spent?.key, spellName ?? label, args.reaction === true);
  const notes = [spent?.note, slot?.warning];
  if (spellName && c.initiative?.order[c.initiative.turn]?.name === ch.name) notes.push(...recordSmiteBonus(c, ch.name, spellName));
  return {
    spellLevel: int(args.spell_level) ?? slot?.level,
    casterSpentSlot: slot && { key: slot.key, amount: 1 },
    spentNote: notes.filter(Boolean).map((n) => `\n${n}`).join(''),
  };
}

type Attack = ReturnType<typeof prepareAttack> & { ch: Character; onHit: ReturnType<typeof onHitArg> };

/** 先掷命中。把反应窗口重掷与结算需要的原始数值单独保留。 */
function rollToHit(kit: ToolKit, c: Campaign, args: Args, exec: Exec, attack: Attack) {
  const { ch, target, weapon, label, distanceFt } = attack;
  const { service, rollId } = kit;
  const { roller } = service;
  const adv = advantageOf(args.advantage);
  const bonusDice = str(args.bonus_dice);
  const ignoreStateMods = args.ignore_state_mods === true;
  const override = str(args.ability);
  const ability = override !== undefined ? parseAbility(override) : (weapon === undefined ? undefined : weapon.ability ?? 'str');
  const attackAbility = ability ?? (ch.attackBonus !== undefined ? undefined : (ch.abilities.dex > ch.abilities.str ? 'dex' : 'str'));
  const damageType = str(args.damage_type);
  const explicitDefense = parseDefense(args.defense);
  const globalEffects = service.globalEffects();
  const isRanged = !!weapon && isRangedWeapon(weapon);
  const hasWeapon = weapon !== undefined || (ch.kind !== 'pc' && override === undefined);
  const spiritAdv = hasWeapon && c.initiative?.fightingSpirit?.includes(ch.name) === true;
  // 魅惑等硬限制必须在扣资源、掷骰前检查。
  const stateMods = ignoreStateMods ? undefined : computeAttackStateMods(c, ch, target, {
    distanceFt, isRanged, hasWeapon, explicitAdvantage: adv, explicitBonusDice: bonusDice, fightingSpirit: spiritAdv, globalEffects,
  });
  const { defense, reason } = ignoreStateMods ? { defense: explicitDefense }
    : computeDefenseStateMod(target, damageType, explicitDefense, c, globalEffects);
  const isCleaveStrike = args.cleave === true;
  if (isCleaveStrike) {
    if (!is5r(c)) throw new Error('cleave 顺劈追击仅在 5R（2024）规则下生效');
    if (weapon?.mastery !== 'cleave') {
      throw new Error(`顺劈追击（cleave=true）需要装备带「顺劈（cleave）」精通词条的武器`);
    }
    if (!ignoreStateMods && hasUsedOncePerTurn(ensureTurnState(c), ch.name, '武器精通:顺劈')) {
      throw new Error(`${ch.name} 本回合已使用过「顺劈（Cleave）」额外攻击（每回合 1 次）`);
    }
  }

  const spellName = str(args.spell_name);
  const { spellLevel, casterSpentSlot, spentNote } = attackCost(c, ch, args, spellName, label);
  const { bonus, details, extraNote } = rollBonuses(args, bonusDice, stateMods?.autoDice, roller);
  if (args.reaction !== true) {
    const ts = ensureTurnState(c);
    if (ts?.actor === ch.name) ts.attacks += 1;
  }
  if (isCleaveStrike) markOncePerTurnUsed(c, ch.name, '武器精通:顺劈');

  const effectiveAdv = stateMods?.advantage ?? (spiritAdv ? (adv === 'disadvantage' ? 'none' : 'advantage') : adv);
  const spiritNote = spiritAdv && adv !== 'advantage' && stateMods === undefined ? '（战斗英姿）' : '';
  const elvenAccuracy = usesElvenAccuracy(ch, attackAbility);
  const modifier = weapon !== undefined ? weaponAttackModifier(ch, weapon, ability) : attackModifier(ch, ability);
  const id = rollId(c, exec);
  const roll = rollD20(modifier + (bonus + (stateMods?.hitBonus ?? 0)), effectiveAdv, roller, { elvenAccuracy });
  if (stateMods?.vexApplied === true) removeActiveState(target, '扰敌', ch.name);
  if (stateMods?.sapApplied === true) removeActiveState(ch, '削弱');
  const cursed = hexbladeCurseOn(c, ch.name, target.name) !== undefined
    || (target.conditions.some((cond) => cond.includes('咒剑诅咒')) && ch.resources?.['咒剑诅咒'] !== undefined);
  const critThreshold = Math.min(Math.max(18, int(args.crit_on) ?? 20), cursed ? 19 : 20, stateMods?.critThreshold ?? 20);
  const naturalCrit = roll.natural >= critThreshold;
  const targetAc = armorClass(c, target, globalEffects);
  const autoCritOnHit = stateMods?.autoCritOnHit === true;
  const mastery = is5r(c) ? weapon?.mastery : undefined;
  const strike: AttackRoll = {
    seq: id, attacker: ch.name, target: target.name, weapon: weapon?.name, onHit: attack.onHit,
    natural: roll.natural, rollDetail: roll.detail, total: roll.total, modifier: roll.modifier,
    advantage: effectiveAdv, ac: targetAc, crit: naturalCrit, autoCritOnHit: autoCritOnHit || undefined,
    elvenAccuracy: elvenAccuracy || undefined, critThreshold: critThreshold < 20 ? critThreshold : undefined,
    attackMod: 0, acMod: 0, damageMod: 0, damageType, defense, spellName, spellLevel, casterSpentSlot,
    mastery, masteryAbility: mastery && attackAbility, skipMastery: (mastery && args.skip_mastery === true) || undefined,
    cleaveStrike: isCleaveStrike || undefined,
  };
  const outcome = attackOutcome(strike);
  const { hit } = outcome;
  const verdict = naturalCrit ? '重击！' : hit ? (autoCritOnHit ? '命中（近距麻痹/昏迷自动重击！）' : '命中')
    : (roll.natural === 1 ? '天然 1，失手' : '未命中');
  const modExtras = [...(stateMods?.hitBonusReasons ?? []), ...details];
  if (hit && autoCritOnHit && stateMods?.autoCritReason !== undefined) modExtras.push(stateMods.autoCritReason);
  if (hit && reason !== undefined) modExtras.push(reason);
  const summary = stateMods && formatStateModSummary(stateMods.advReasons, stateMods.disadvReasons, effectiveAdv, modExtras);
  const detail = `${roll.detail}${spiritNote}${extraNote}${summary ? ` ${summary}` : ''}`;
  const attacker = label ? `${ch.name}（${label}）` : ch.name;
  const ledger = `${attacker}→${target.name}：${detail} → ${verdict}`;
  const lines = [`${attacker} 攻击 ${target.name}：${detail}${target.kind === 'monster' ? '' : ` vs AC ${targetAc}`} → ${verdict} #R${id}${spentNote}`];
  for (const note of stateMods?.notes ?? []) lines.push(`【状态提示】${note}`);

  const isSpellAttack = args.is_spell !== false && (
    args.is_spell === true || spellName !== undefined || spellLevel !== undefined
    || (!weapon && override !== undefined && (attackAbility === 'int' || attackAbility === 'wis' || attackAbility === 'cha'))
  );
  return { strike, outcome, attackAbility, cursed, isRanged, isSpellAttack, ignoreStateMods, lines, ledger, globalEffects };
}

function resolveAttack(
  kit: ToolKit, c: Campaign, args: Args, exec: Exec, attack: Attack, holdFor?: ReactorOption[], batch?: BatchStrike,
): string {
  const { ch, target, weapon } = attack;
  const { service: { roller }, recordOf, deps } = kit;
  const {
    strike, outcome, attackAbility, cursed, isRanged, isSpellAttack, ignoreStateMods,
    lines, ledger, globalEffects,
  } = rollToHit(kit, c, args, exec, attack);
  const { seq: id, advantage: effectiveAdv, damageType, spellName } = strike;
  const { hit, crit } = outcome;
  let extra = str(args.damage);
  const collected = collectHitRiders(c, ch, target, {
    weapon, ability: attackAbility, isRanged, effectiveAdvantage: effectiveAdv, explicitExtraDamage: extra,
    mainDamageType: damageType, ignoreStateMods, globalEffects,
  });
  for (const note of collected.skippedNotes) lines.push(`【防重算】${note}`);
  let curseNote = '';
  if (cursed && (weapon || extra !== undefined || ch.damage !== undefined)) {
    const amount = proficiencyBonus(ch.level);
    if (!extra || !/^\+?\d+$/.test(extra) || Number(extra) !== amount) {
      extra = extra ? `${extra}+${amount}` : String(amount);
    }
    curseNote = `（含咒剑诅咒 +${amount}）`;
  }
  strike.extraDamage = extra;
  const reactors = c.initiative ? mergeReactors(
    eligibleReactors(c, ch, target, outcome),
    isSpellAttack && (hit || holdFor) ? eligibleSpellReactors(c, ch, { spellName, targets: [target.name] }) : [],
    holdFor ?? [],
  ) : [];
  // 天然 1 仍可手动挂起重掷。未命中转命中、普通命中转重击时，落账需要原始附伤公式。
  const hold = holdFor !== undefined || reactors.length > 0;
  if (batch) collected.riders.push(...batch.riders);
  if ((hold || hit) && collected.riders.length) {
    strike.riders = collected.riders.map((r) => ({
      ...r, defense: ignoreStateMods ? undefined : computeDefenseStateMod(target, r.damageType, undefined, c, globalEffects).defense,
    }));
  }
  const rolled = hit ? rollHitDamage(c, strike, ch, weapon, roller) : undefined;
  const notes: string[] = [];
  if (hit) {
    for (const note of collected.conditionalNotes) notes.push(`【条件被动】${note}`);
    const unhandled = ignoreStateMods ? [] : unhandledCombatPassives(ch, c, globalEffects);
    if (unhandled.length) {
      notes.push(`【未注册被动提醒】${ch.name} 有未入引擎的战斗被动：${unhandled.join('、')}（如本击满足条件请核对结算；常驻机制可用 dnd_rule define 注册后自动结算）`);
    }
  }
  let settlement: ReturnType<typeof settleAttack> | undefined;
  if (hold) {
    if (rolled) lines.push(`伤害（还没扣）${rolled.detail}${curseNote}${rolled.riderText ? `；附伤 ${rolled.riderText}` : ''}`);
    pushCombatLedger(c, `${ledger}（待反应）`, id);
    const p: PendingAttack = {
      ...strike, kind: 'attack', at: Date.now(), reactors, declined: [], claimed: [], used: [],
    };
    setPendingRoll(c, p);
    lines.push(...notes, holdNotice(p));
    deps.onPendingAttack?.(recordOf(exec));
  } else {
    settlement = settleAttack(c, strike, roller, globalEffects, { ledger, curseNote, riderText: rolled?.riderText ?? '' });
    lines.push(...settlement.lines, ...notes, ...settlement.mastery);
    if (ch.kind !== 'monster') {
      if (isSpellAttack) lines.push(...hostileSpellcasterHints(c, ch, { kind: 'spell', spellName }));
      if (hit && target.kind === 'monster') {
        lines.push(...hostileSpellcasterHints(c, ch, { kind: 'attack', target, attackTotal: strike.total, targetAc: strike.ac, crit }));
      }
    }
  }
  const rangeNote = attackRangeNote(c, ch, target, { weapon, reaction: args.reaction === true, advantage: effectiveAdv });
  if (rangeNote !== undefined) lines.push(rangeNote);
  if (batch) {
    const stop = hold ? `#R${id} 待结算，先处理反应窗口` : isDown(target) ? '目标已倒下'
      : settlement?.needsConcentrationSave ? '先结算本击触发的专注豁免' : undefined;
    batch.result = { hit, damage: settlement?.damage ?? 0, pending: hold, stop };
    return lines.join('\n');
  }
  return `${lines.join('\n')}\n${SECRET_NOTE}${combatLedgerSuffix(c)}`;
}
