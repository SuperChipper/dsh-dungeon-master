/** dnd_resource。先校验资源与目标，随后记录消耗、动作和实际效果。 */
import {
  type Campaign, type Character, fightingSpiritTempHp, restoreReaction, restoreResource,
  setHexbladeCurse, setResource, useResource, requireResource,
} from '../../../dnd/campaign.ts';
import {
  assertNoPending, findCharacter, hasActiveShield, inInitiative, isOut, pushLog,
  requireCharacter, roomOf,
} from '../../../dnd/combat-state.ts';
import { checkAllAirborneCrashes, grantTempHp, hexbladeKillHeal } from '../../../dnd/combat-effects.ts';
import {
  type TurnActionState, assertTurnActionAllowed, breakConcentration, concentratingOn, defaultStateRounds, ensureTurnState,
  hasCondition, isDefaultConcentrationState, isTransferableState, normalizeCondition, prepareOngoingEffect, recordTurnSpellCast,
  transferConcentration, upsertActiveState,
} from '../../../dnd/conditions.ts';
import { type CustomEffectDef, resolveEffectDef } from '../../../dnd/custom-effects.ts';
import { buildFormulaContext, evalIntFormula } from '../../../dnd/formula.ts';
import { eligibleSpellReactors, holdNotice, hostileSpellcasterHints, parseSlotLevel } from '../../../dnd/pending-attack.ts';
import { abilityModifier, is5r, proficiencyBonus, rulesetOf } from '../../../dnd/rules.ts';
import { inferSpellSaveDc } from '../../../dnd/zones.ts';
import { type StateEffect, holdSpell, settleState, spendAvailableReaction } from './spell-effects.ts';
import { type Exec, type ToolKit, SECRET_NOTE, combatLedgerSuffix, int, str, strList } from './shared.ts';

type Args = Record<string, unknown>;
type Cost = Parameters<typeof recordTurnSpellCast>[4];
type Effects = Record<string, CustomEffectDef>;

export function runResource(kit: ToolKit, args: Args, exec: Exec): string {
  return kit.mutate(exec, (c) => {
    const name = String(args.character ?? '');
    const key = String(args.resource ?? '');
    const resourceName = key.trim();
    const action = String(args.action);
    if (action !== 'transfer' && !resourceName) {
      throw new Error(`dnd_resource ${action} 需要提供 resource 参数`);
    }
    if (/^(反应|reaction)$/i.test(resourceName)) {
      if (action !== 'restore') throw new Error('反应由战斗工具按 0/1 自动记账，在自己下回合开始恢复；不要用 dnd_resource 创建或手动消耗（仅误扣退费时可用 action=restore resource="反应"）。用 dnd_character show 查看');
      if (!c.active || c.initiative === undefined) throw new Error('反应名额只在战斗中记账，当前不在战斗中');
      assertNoPending(c, '恢复反应名额');
      const ch = requireCharacter(c, name);
      const had = restoreReaction(c, ch.name);
      return had ? `已退回 ${ch.name} 本轮的反应名额（1/1）` : `${ch.name} 本轮的反应本来就是可用状态（1/1）`;
    }
    if (!c.active && (action !== 'set' || requireCharacter(c, name).kind !== 'pc')) {
      throw new Error('停团时只能用 dnd_resource set 配置 PC 资源；消耗、恢复和专注转移请开团后操作');
    }
    if (action === 'set') {
      const max = int(args.max);
      if (max === undefined) throw new Error('dnd_resource set 需要 max');
      const reset = args.reset === 'short' || args.reset === 'none' ? args.reset : 'long';
      const r = setResource(c, name, key, max, reset, int(args.current));
      return `${requireCharacter(c, name).name}「${resourceName}」${r.current}/${r.max}`;
    }
    const amount = int(args.amount);
    const globalEffects = kit.service.globalEffects();
    if (action !== 'use' && action !== 'transfer') {
      const r = restoreResource(c, name, key, amount);
      return `${requireCharacter(c, name).name}「${r.key}」${r.before}→${r.resource.current}/${r.resource.max}`;
    }
    if (action === 'transfer' && c.initiative) assertNoPending(c, '转移专注');
    const ch = requireCharacter(c, name);
    const target = str(args.target), targets = strList(args.targets);
    const first = target ?? targets?.[0];
    const raw = str(args.apply_state);
    const concentration = /^(专注|concentration)$/i.test(resourceName);
    const cost = str(args.action_cost) as Cost;
    const force = args.ignore_state_mods === true;
    const drop = () => [...breakConcentration(c, ch.name, '主动解除专注'), ...checkAllAirborneCrashes(c, kit.service.roller, globalEffects)];
    if (action === 'transfer' || concentration) {
      if (action === 'use') {
        if (args.drop_concentration === true) return (drop().join('；') || `${ch.name} 当前没有维持中的专注效果`) + combatLedgerSuffix(c);
        if (!first) throw new Error(`${ch.name} 解除专注请传 drop_concentration=true；若要免费转移「脆弱诅咒/猎人印记」等专注目标，请传 action="transfer" target="新目标名"`);
        if (c.initiative) assertNoPending(c, '转移专注');
      }
      if (!first) throw new Error('转移专注需要传 target="新目标名"');
      const targetCh = requireCharacter(c, first);
      const spellName = raw ?? (concentration ? undefined : str(key));
      const transferCost = cost ?? 'bonus';
      const turn = checkAction(c, ch, transferCost, force);
      const res = transferConcentration(c, ch, targetCh, { spellName, force, globalEffects });
      const warning = recordAction(turn, transferCost, `转移${res.spellName}`, true);
      pushLog(c, `${ch.name} 将「${res.spellName}」专注转移至 ${targetCh.name}`);
      return `${ch.name} 消耗附赠动作将「${res.spellName}」免费转移至「${targetCh.name}」（未消耗法术位，剩余 ${res.roundsLeft} 轮）${warning ? '\n' + warning : ''}${combatLedgerSuffix(c)}`;
    }

    const state = raw && normalizeCondition(raw);
    if (state && args.drop_concentration !== true && isTransferableState(c, state, globalEffects)) {
      assertRecast(c, ch, resourceName, state, first ?? '新目标名');
    }
    const match = requireResource(ch, key);
    const matched = match[0].trim();
    const targetNames = targets ?? (target ? [target] : undefined);
    const bard = /^(诗人激励|诗人激励骰|激励骰|Bardic Inspiration)$/i.test(matched) || state === '诗人激励';
    if (!force && (bard || state === '护盾术')) assertTargets(c, ch, match, state, bard, targetNames);
    const curse = /^(咒剑诅咒|Hexblade'?s Curse)$/i.test(matched) ? curseTarget(c, ch, target) : undefined;

    const result = useResource(c, ch.name, key, amount);
    const base = `${ch.name}「${result.key}」${result.before}→${result.resource.current}/${result.resource.max}`;
    const spentSlot = parseSlotLevel(result.key);
    const slotLevel = int(args.slot_level) ?? spentSlot;
    const flags = classifyUse(c, matched, state, !!curse, bard && !!targetNames?.length);
    const warnings = args.drop_concentration === true ? drop() : [];
    const inferred = cost ?? flags.cost;
    const actionCost = inferred ?? (slotLevel !== undefined && hasCondition(ch, '迟缓术') ? 'action' : undefined);
    const turn = checkAction(c, ch, actionCost, force);
    if (flags.surge) {
      if (turn) {
        turn.surgeAttacks = (turn.surgeAttacks ?? 0) + turn.attacks;
        delete turn.actionUsed;
        turn.attacks = 0;
      }
      return `${base}；动作如潮生效，本回合获得额外一个主动作（主动作与攻击计数已刷新）${combatLedgerSuffix(c)}`;
    }
    const { label } = flags;
    const actionWarning = recordAction(turn, actionCost, label);
    if (actionWarning) warnings.push(actionWarning);
    if (turn && (slotLevel !== undefined || flags.bonusSpell)) {
      const warning = recordTurnSpellCast(turn, ch.name, label, slotLevel ?? 1,
        inferred ?? (slotLevel !== undefined ? 'action' : undefined), { ruleset: rulesetOf(c), spentSlot: spentSlot !== undefined });
      if (warning) warnings.push(warning);
    }

    const special = specialUse(c, ch, args, flags, curse, slotLevel, globalEffects);
    if (special) return [base + special, ...warnings].join('\n') + combatLedgerSuffix(c);
    const hints = slotLevel === undefined ? [] : hostileSpellcasterHints(c, ch, { kind: 'spell', spellName: flags.effect });
    let detail = '';
    if (flags.effect) {
      const prepared = stateEffect(c, ch, args, flags.effect, slotLevel, globalEffects, targetNames ?? [ch.name]);
      const { effect } = prepared;
      const reactors = slotLevel !== undefined && args.drop_concentration !== true
        ? eligibleSpellReactors(c, ch, { spellName: flags.effect }) : [];
      if (reactors.length) {
        const pending = holdSpell(kit, c, exec, {
          attacker: ch.name, target: effect.targets[0] ?? ch.name, reactors, spellName: flags.effect, spellLevel: slotLevel,
          casterSpentSlot: spentSlot !== undefined ? { key: result.key, amount: amount ?? 1 } : undefined,
          effect: { ...effect, warnings: warnings.length ? warnings : undefined },
        });
        return [base, ...warnings, `${ch.name} 正在施放「${flags.effect}」（还没生效） #R${pending.seq}`, holdNotice(pending), SECRET_NOTE].join('\n');
      }
      detail = applyState(c, ch, prepared, kit.service.roller, globalEffects);
    } else if (/^(时间变幻|迷雾逃生|炼狱叱喝|直觉闪避|风暴之怒|偏转飞弹)$/i.test(matched) && spendAvailableReaction(c, ch)) {
      detail = '；已同步记下本轮反应已消耗（0/1）';
    } else if (flags.potion) detail = '（5R 治疗药水消耗附赠动作）';
    return [base + detail, ...warnings, ...hints].join('\n') + combatLedgerSuffix(c);
  }, { allowPaused: true });
}

function checkAction(c: Campaign, ch: Character, cost: Cost, force: boolean) {
  if (c.initiative?.order[c.initiative.turn]?.name !== ch.name) return;
  const turn = ensureTurnState(c);
  if (!force) assertTurnActionAllowed(turn, ch, cost);
  return turn;
}

function recordAction(turn: TurnActionState | undefined, cost: Cost, label: string, transfer = false): string | undefined {
  if (!turn) return;
  if (cost === 'bonus') {
    const previous = turn.bonusUsed;
    turn.bonusUsed = label;
    if (previous !== undefined) return `【动作经济提醒】${turn.actor} 本回合此前已使用过附赠动作（${previous}），每回合通常只有 1 个附赠动作`;
  } else if (cost === 'action') {
    const previous = turn.actionUsed ?? (turn.attacks > 0 ? `已攻击×${turn.attacks}` : undefined);
    turn.actionUsed = label;
    if (previous !== undefined) return `【动作经济提醒】${turn.actor} 本回合此前已使用主动作（${previous}）${transfer ? '' : '，请核对是否有动作如潮或特殊规则支持'}`;
  }
}

/** 原目标倒下或离开交战房间后，同名专注应免费转移。兼容只有目标标记、没有施法者记录的旧卡。 */
function assertRecast(c: Campaign, ch: Character, key: string, state: string, tgtHint: string) {
  const cs = ch.concentrationState;
  const marked = concentratingOn(c, ch.name).filter((x) => normalizeCondition(x.state.name) === state);
  if (!marked.length && (!cs || normalizeCondition(cs.name) !== state)) return;
  if (!cs?.canTransfer && marked.some(({ owner }) => owner.hp > 0 && !isOut(owner)
    && (c.initiative ? inInitiative(c, owner.name) : roomOf(c, owner) === roomOf(c, ch)))) return;
  throw new Error(
    `${ch.name} 仍在维持「${state}」的专注，无需重复消耗「${key}」；`
    + `请改用 dnd_resource action="transfer" character="${ch.name}" target="${tgtHint}" apply_state="${state}" 免费转移目标`
    + `（若确需放弃当前专注并消耗法术位重新施放，请传 drop_concentration=true）`,
  );
}

function assertTargets(
  c: Campaign, ch: Character, [matchedKey, matchedRes]: ReturnType<typeof requireResource>,
  state: string | undefined, bard: boolean, targets?: string[],
) {
  if (bard && targets) {
    for (const tName of targets) {
      const tCh = requireCharacter(c, tName);
      if (tCh.name === ch.name) {
        throw new Error(
          `5e 规则「诗人激励」不能给予施放者本人（${ch.name}），未扣减「${matchedKey}」（仍为 ${matchedRes.current}/${matchedRes.max}）；`
          + '请指定其他队友作为 target（若为 14 级逸闻学院等自用特性请传 ignore_state_mods=true）',
        );
      }
      if (hasCondition(tCh, '诗人激励')) {
        const existingSrc = tCh.activeStates?.find((s) => normalizeCondition(s.name) === '诗人激励')?.source;
        throw new Error(
          `${tCh.name} 身上已经持有「诗人激励」${existingSrc ? `（来自 ${existingSrc}）` : ''}，`
          + `5e 规则同一生物最多同时持有一颗诗人激励骰、不可叠加，未扣减 ${ch.name} 的「${matchedKey}」（仍为 ${matchedRes.current}/${matchedRes.max}）。`
          + '请改选其他未持有的队友（如确需以更高面值替换请传 ignore_state_mods=true）',
        );
      }
    }
  }
  if (state === '护盾术') {
    for (const tName of targets ?? [ch.name]) {
      const tCh = requireCharacter(c, tName);
      if (hasActiveShield(c, tCh)) {
        throw new Error(
          `${tCh.name} 的「护盾术」已在生效中（+5 AC 且免疫魔法飞弹，持续至自己下回合开始），`
          + `无需重复施放，未扣减 ${ch.name} 的「${matchedKey}」（仍为 ${matchedRes.current}/${matchedRes.max}）`,
        );
      }
    }
  }
}

function curseTarget(c: Campaign, ch: Character, target?: string): Character | undefined {
  if (target) return requireCharacter(c, target);
  const foes = c.initiative?.order.map((e) => findCharacter(c, e.name))
    .filter((f): f is Character => !!f && !isOut(f) && (ch.kind === 'monster') !== (f.kind === 'monster')) ?? [];
  if (foes.length > 1) throw new Error('场上不止一个敌方目标，使用「咒剑诅咒」请传 target="目标名" 指定诅咒对象');
  return foes[0];
}

const SMITE = /至圣斩|神圣斩击|divine\s*smite|^smite$/i;

function classifyUse(c: Campaign, key: string, state: string | undefined, curse: boolean, grantBard: boolean) {
  const surge = /^(动作如潮|Action Surge)$/i.test(key);
  const spirit = /^(战斗英姿|Fighting Spirit)$/i.test(key);
  const sacred = /^(神圣武器|Sacred Weapon)$/i.test(key) || state === '神圣武器';
  const rage = /^(狂暴|Rage)$/i.test(key);
  const potion = is5r(c) && /治疗药水|医疗药水|生命药水|红药水|potion\s+of\s+healing|healing\s+potion/i.test(key);
  const smite = is5r(c) && (SMITE.test(key) || SMITE.test(state ?? ''));
  const bonusSpell = ['护盾信仰', '猎人印记', '脆弱诅咒', '神恩'].includes(state ?? '');
  const bonus = spirit || curse || rage || potion || smite || bonusSpell || grantBard || state === '狂暴'
    || state === '诗人激励' || /^(回气|Second Wind)$/i.test(key);
  const effect = state ?? (rage ? '狂暴' : grantBard ? '诗人激励' : undefined);
  const cost: Cost = surge ? 'free' : bonus ? 'bonus' : sacred ? 'action' : undefined;
  return { surge, spirit, sacred, potion, bonusSpell, cost, effect, label: state ?? key, explicit: state !== undefined };
}

function specialUse(
  c: Campaign, ch: Character, args: Args, flags: ReturnType<typeof classifyUse>, curseTarget: Character | undefined,
  slotLevel: number | undefined, globalEffects: Effects,
) {
  if (curseTarget) {
    setHexbladeCurse(c, ch.name, curseTarget.name);
    const prof = proficiencyBonus(ch.level);
    const killHeal = hexbladeKillHeal(ch);
    return `；已对「${curseTarget.name}」施加咒剑诅咒（攻击该目标天然 19-20 重击、命中伤害自动 +${prof}，请勿在 damage 重复填常数；目标死亡恢复 ${killHeal} HP）`;
  }
  if (flags.spirit) {
    const gain = int(args.temp_hp) ?? fightingSpiritTempHp(ch);
    const hpChange = grantTempHp(c, ch.name, gain);
    if (c.initiative !== undefined) {
      c.initiative.fightingSpirit = [...new Set([...(c.initiative.fightingSpirit ?? []), ch.name])];
    }
    return `；获得 ${gain} 点临时 HP（当前临时 HP ${hpChange.tempHp}）${c.initiative !== undefined ? '，本回合武器攻击自动具有优势（含精灵精准三骰取高）' : ''}`;
  }
  if (flags.sacred) {
    const hitBonus = int(args.hit_bonus) ?? Math.max(1, abilityModifier(ch.abilities.cha));
    const rounds = int(args.rounds) ?? 10;
    upsertActiveState(c, ch, { name: '神圣武器', source: ch.name, roundsLeft: rounds, hitBonus });
    return `；已激活「神圣武器」（持续 ${rounds} 轮，攻击检定自动 +${hitBonus}）`;
  }

  const poolDef = resolveEffectDef(flags.label, c.customEffects, globalEffects);
  if (poolDef?.healMod?.poolFormula !== undefined && (!flags.explicit || flags.label === poolDef.name)) {
    const pool = evalIntFormula(poolDef.healMod.poolFormula, buildFormulaContext(ch, { slotLevel }));
    const capHint = poolDef.healMod.capAtHalfMaxHp
      ? `；接下来请用 dnd_apply caster="${ch.name}" preserve_life=true targets=[...] 分配治疗，每名目标最多恢复至有效生命上限的一半`
      : '';
    return `；「${poolDef.name}」治疗池共 ${pool} 点 HP${capHint}`;
  }
}

/** 立即生效和等待法术反制的状态使用相同的目标、持续时间、加值和复豁免参数。 */
function stateEffect(
  c: Campaign, ch: Character, args: Args, name: string, slotLevel: number | undefined, globalEffects: Effects, targets: string[],
) {
  const def = resolveEffectDef(name, c.customEffects, globalEffects);
  const concentration = typeof args.concentration === 'boolean' ? args.concentration : isDefaultConcentrationState(c, name, globalEffects);
  const targetChars = targets.map((n) => requireCharacter(c, n));
  const expires = ['闪避', '护盾术', '吸收元素'].includes(name) ? 'start_of_source_turn' : undefined;
  let rounds = int(args.rounds);
  // 模型惯填的 10 轮不应缩短最少持续一小时的标记。
  if (rounds === undefined || (rounds === 10 && (name === '脆弱诅咒' || name === '猎人印记'))) {
    if (concentration || def?.defaultRounds !== undefined || name === '狂暴' || name === '诗人激励') {
      rounds = defaultStateRounds(name, slotLevel, c, globalEffects);
    } else if (expires) rounds = 1;
  }
  const hazard = def?.aura?.hazard !== undefined;
  const saveDc = int(args.save_dc) ?? (hazard || def?.ongoing?.repeatSave ? inferSpellSaveDc(ch) : undefined);
  const ongoing = prepareOngoingEffect(def, saveDc);
  const effect: StateEffect = {
    kind: 'state', stateName: name, targets: targetChars.map((t) => t.name), concentration, rounds, expires,
    hitBonus: int(args.hit_bonus), acBonus: int(args.ac_bonus), slotLevel, saveDc, ongoing,
    conditions: ongoing && (def?.ongoing?.conditions ?? [name]),
  };
  return { effect, targetChars, hazard };
}

function applyState(
  c: Campaign, ch: Character, { effect, targetChars: targets, hazard }: ReturnType<typeof stateEffect>,
  roller: ToolKit['service']['roller'], globalEffects: Effects,
) {
  const { stateName: name, concentration, rounds, hitBonus, acBonus, slotLevel, saveDc } = effect;
  const { broken } = settleState(c, effect, { caster: ch, targets }, roller, globalEffects);
  const dc = ch.kind === 'monster' ? '' : `·DC${saveDc}`;
  const metaDesc = [
    concentration ? '需专注' : '',
    rounds !== undefined ? `持续${rounds}轮` : '',
    slotLevel !== undefined && hazard ? `${slotLevel}环施放${dc}` : '',
    hitBonus !== undefined ? `命中${hitBonus >= 0 ? '+' : ''}${hitBonus}` : '',
    acBonus !== undefined ? `AC${acBonus >= 0 ? '+' : ''}${acBonus}` : (name === '护盾信仰' || name === '加速术' ? 'AC+2' : ''),
  ].filter(Boolean).join('，');
  const brokenSuffix = broken.length > 0 ? `；${broken.join('；')}` : '';
  return `；已对「${effect.targets.join('、')}」挂载状态「${name}」${metaDesc ? `（${metaDesc}）` : ''}${brokenSuffix}`;
}
