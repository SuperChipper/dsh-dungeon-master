/** dnd_apply 的直接结算与反应窗口分派。所有目标共用一次事务。 */
import { adjustAnchorOnResize } from '../../../dnd/battlefield.ts';
import { type Campaign, type Character, activateShield, assertCanAct } from '../../../dnd/campaign.ts';
import {
  type ChangeConditionOptions, applyDamage, applyEffectConditions, changeCondition, checkAllAirborneCrashes,
  grantTempHp, heal, parseDefense, saveDamage, wakeFromEffect,
} from '../../../dnd/combat-effects.ts';
import {
  assertNoPending, cellOf, findCharacter, hasActiveShield, pushLog, reactionWindow, requireCharacter,
} from '../../../dnd/combat-state.ts';
import {
  activeEffectDefsFor, assertTurnActionAllowed, breakConcentration, computeDefenseStateMod, concentratingSpellNames,
  defaultStateRounds, effectiveMaxHp, ensureTurnState, hasCondition, isDefaultConcentrationState,
  movementSpeedInfo, normalizeCondition, prepareOngoingEffect, transferConcentration,
} from '../../../dnd/conditions.ts';
import { resolveEffectDef } from '../../../dnd/custom-effects.ts';
import { rollExpression } from '../../../dnd/dice.ts';
import { buildFormulaContext, evalIntFormula } from '../../../dnd/formula.ts';
import { resolveMovement } from '../../../dnd/movement.ts';
import { eligibleSpellReactors, holdNotice, hostileSpellcasterHints } from '../../../dnd/pending-attack.ts';
import { SIZE_NAMES, effectiveSizeOf, effectiveSpanOf, parseCreatureSize } from '../../../dnd/size.ts';
import { holdSpell } from './spell-effects.ts';
import { resolvePending } from './pending-roll.ts';
import { SECRET_NOTE, combatLedgerSuffix, hpLine, int, str, strList, type Exec, type ToolKit } from './shared.ts';

type Args = Record<string, unknown>;

export function runApply(kit: ToolKit, args: Args, exec: Exec): string {
  const { deps, service, recordOf, memberId, sendersOf } = kit;
  return kit.mutate(exec, (c) => {
    const wakeBy = str(args.wake_by);
    if (wakeBy !== undefined) {
      if (Object.keys(args).some((key) => !['wake_by', 'wake_effect', 'target', 'declared_by', 'dm_override'].includes(key))) {
        throw new Error('wake_by 不能与伤害、状态或反应参数混用');
      }
      const actor = requireCharacter(c, wakeBy);
      const target = requireCharacter(c, String(args.target ?? ''));
      assertCanAct(c, actor, { declaredBy: memberId(exec, args.declared_by, 'declared_by'), recentSenders: sendersOf(exec), dmOverride: args.dm_override === true });
      const turn = ensureTurnState(c);
      assertTurnActionAllowed(turn, actor, 'action');
      if (turn?.actor === actor.name && (turn.actionUsed !== undefined || turn.attacks > 0)) {
        throw new Error(`${actor.name} 已用过本回合的主动作`);
      }
      const line = wakeFromEffect(c, actor, target, str(args.wake_effect));
      if (turn?.actor === actor.name) turn.actionUsed = '唤醒';
      return line + combatLedgerSuffix(c);
    }

    const resolving = args.settle === true || args.cancel === true || args.reaction !== undefined
      || args.decline !== undefined || args.ask_reactions !== undefined;
    if (!resolving) return applyDirect(kit, c, args, exec);
    if (args.targets !== undefined) throw new Error('批量 targets 不能和反应/待结算混用；先处理停止点');
    if (c.initiative?.pending === undefined && c.initiative?.movement !== undefined) {
      if (args.ask_reactions !== undefined) throw new Error('移动借机名单由路径和触及范围计算；ask_reactions 只用于待结算骰子');
      if (args.reaction !== undefined) throw new Error('移动借机用 dnd_check type=attack reaction=true 结算，不用 dnd_apply reaction 改数值');
      const text = resolveMovement(c, args, { roller: service.roller, globalEffects: service.globalEffects() });
      if (c.initiative?.movement !== undefined) deps.onPendingAttack?.(recordOf(exec));
      else deps.onTurnChange?.(recordOf(exec));
      return text;
    }
    const { text, reopened } = resolvePending(kit, c, args, exec);
    const remaining = reactionWindow(c);
    if (remaining === undefined && c.initiative !== undefined) deps.onTurnChange?.(recordOf(exec));
    else if (reopened || remaining?.kind === 'move') deps.onPendingAttack?.(recordOf(exec));
    return text;
  });
}

/** 先逐项验证，整批都合法才消耗公共骰。允许批内每人分别受伤或治疗。 */
function parseTargets(c: Campaign, args: Args) {
  const { targets } = args;
  if (targets !== undefined) {
    if (args.target !== undefined) throw new Error('target 和 targets 二选一');
    if (!Array.isArray(targets) || targets.length === 0 || targets.length > 20) throw new Error('targets 要是 1-20 项的数组');
    assertNoPending(c, '批量结算');
  }
  const seen = new Set<string>();
  const resolved = (targets ?? [{ name: args.target }]).map((item: Args | null) => {
    const ch = requireCharacter(c, String(item?.name ?? ''));
    if (seen.has(ch.name)) throw new Error(`targets 重复列出「${ch.name}」，不会重复扣血`);
    seen.add(ch.name);
    const values = { ...args, ...item };
    const amount = (key: string) => {
      const value = values[key];
      if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 0)) throw new Error(`${ch.name} 的 ${key} 要是非负整数`);
      return value;
    };
    const damage = amount('damage'), healing = amount('heal'), temp = amount('temp_hp') ?? 0;
    const defense = parseDefense(values.defense);
    if (values.defense !== undefined && defense === undefined) throw new Error(`${ch.name} 的 defense 不认识`);
    return { ch, values, damage, healing, temp, defense, damageType: str(values.damage_type), add: strList(values.add_conditions) ?? [] };
  });
  if (args.damage !== undefined && args.damage_roll !== undefined) throw new Error('damage 和 damage_roll 二选一');
  if (args.heal !== undefined && args.heal_roll !== undefined) throw new Error('heal 和 heal_roll 二选一');
  const damageRoll = str(args.damage_roll), healRoll = str(args.heal_roll);
  for (const { ch, damage, healing } of resolved) {
    if ((damage ?? damageRoll) !== undefined && (healing ?? healRoll) !== undefined) {
      throw new Error(`不能对同一目标「${ch.name}」同时传 damage 和 heal；请分清本次是受伤还是治疗（若需修正角色卡生命上限请用 dnd_character update）`);
    }
  }
  const roll = damageRoll ? { field: 'damage' as const, label: '伤害', expression: args.damage_roll }
    : healRoll ? { field: 'healing' as const, label: '治疗', expression: args.heal_roll } : undefined;
  return { resolved, roll };
}

type Target = ReturnType<typeof parseTargets>['resolved'][number];

function applyDirect(kit: ToolKit, c: Campaign, args: Args, exec: Exec): string {
  const { resolved, roll } = parseTargets(c, args);
  const { roller } = kit.service;
  const globalEffects = kit.service.globalEffects();
  const casterName = str(args.caster);
  const caster = casterName !== undefined ? requireCharacter(c, casterName) : undefined;
  const spellName = str(args.spell_name), slotLevel = int(args.slot_level);
  const ignore = args.ignore_state_mods === true;
  if (caster && spellName && !ignore) {
    const turn = ensureTurnState(c);
    assertTurnActionAllowed(turn, caster, 'action');
    if (turn?.actor === caster.name && hasCondition(caster, '迟缓术')) turn.actionUsed ??= spellName;
  }

  const lines: string[] = [];
  // 伤害骰和治疗骰已互斥；每个目标仍可用自己的数值覆盖公共结果。
  let shared: { seq: number; detail: string } | undefined;
  if (roll) {
    const { total, detail } = rollExpression(String(roll.expression), roller);
    for (const target of resolved) target[roll.field] ??= total;
    shared = { seq: kit.rollId(c, exec), detail };
    lines.push(`公共${roll.label} ${detail} #R${shared.seq}`);
  }
  const defenseOf = ({ ch, damageType, defense }: Target) => ignore
    ? { defense } : computeDefenseStateMod(ch, damageType, defense, c, globalEffects);
  const hostileCast = c.initiative !== undefined && caster?.kind === 'monster';
  const directSpell = spellName ?? (hostileCast && slotLevel !== undefined && str(args.damage_type) === '力场' ? '魔法飞弹' : undefined);
  if (hostileCast && directSpell) {
    const targets = resolved.flatMap((target) => {
      const damage = target.damage ?? 0;
      if (damage <= 0) return [];
      const { defense } = defenseOf(target);
      return [{ name: target.ch.name, damage, ...(defense && { defense }) }];
    });
    const reactors = targets.length ? eligibleSpellReactors(c, caster, { spellName: directSpell, targets: targets.map((t) => t.name) }) : [];
    if (reactors.length) {
      const pending = holdSpell(kit, c, exec, {
        attacker: caster.name, target: targets[0]!.name, reactors, spellName: directSpell, spellLevel: slotLevel ?? 1,
        effect: { kind: 'magic_missile', targets, damageDetail: shared?.detail, damageType: str(args.damage_type) ?? '力场' },
      }, shared?.seq);
      const damageText = shared ? `伤害 ${shared.detail}（还没扣）` : '（伤害还没扣）';
      return `${caster.name} 施放「${directSpell}」${damageText} #R${pending.seq}\n${holdNotice(pending)}\n${SECRET_NOTE}`;
    }
  }

  const additions = new Set(resolved.flatMap(({ add }) => add.map(normalizeCondition)));
  const concentration = new Set([...additions].filter((name) => caster !== undefined && args.concentration !== false
    && (args.concentration === true || isDefaultConcentrationState(c, name, globalEffects))));
  if (caster && concentration.size
    && concentratingSpellNames(c, caster.name).some((name) => !additions.has(normalizeCondition(name)))) {
    lines.push(...breakConcentration(c, caster.name, '施放新的专注效果'), ...checkAllAirborneCrashes(c, roller, globalEffects));
  }

  const prevSpans = c.initiative && new Map(c.characters.map((ch) => [ch.name, effectiveSpanOf(ch)]));
  const missile = directSpell && /^(?:魔法飞弹|Magic Missile)$/i.test(directSpell);
  const effects = { roller, globalEffects };
  let healedSelf = false;
  for (const target of resolved) {
    const { ch, values, damage = 0, healing = 0, temp, damageType } = target;
    const details: string[] = [];
    const raw = str(values.override_size);
    const overrideSize = parseCreatureSize(raw);
    if (raw && !overrideSize) throw new Error(`未知 override_size「${raw}」；可用 tiny/small/medium/large/huge/gargantuan（微型/小型/中型/大型/巨型/超巨型）`);
    if (damage > 0) {
      if (missile && hasActiveShield(c, ch)) {
        details.push(`${ch.name} 有「护盾术」保护，完全免疫「${directSpell}」伤害`);
      } else {
        const { defense, reason } = defenseOf(target);
        const amount = saveDamage(damage, false, 'half', defense);
        const change = applyDamage(c, ch.name, amount, { crit: args.crit === true, damageType, ...effects });
        details.push(hpLine(change) + (reason !== undefined ? `（${reason} → ${amount}）` : ''));
      }
    }
    if (healing > 0) details.push(applyHealing(ch, healing));
    if (temp > 0) details.push(hpLine(grantTempHp(c, ch.name, temp)));
    if (values.drop_concentration === true) {
      const broken = [...breakConcentration(c, ch.name, '主动解除专注'), ...checkAllAirborneCrashes(c, roller, globalEffects)];
      details.push(broken.join('；') || `${ch.name} 当前没有维持中的专注效果`);
    }
    applyConditions(c, target, { ...effects, caster, slotLevel, concentration, ignore, overrideSize }, details);
    if (details.length === 0) details.push(ch.kind === 'monster' ? `${ch.name} 状态已更新` : `${ch.name} HP ${ch.hp}/${ch.maxHp}`);
    details.push(`状态：${ch.conditions.join('、') || '无'}`);
    lines.push(details.join('；'));
  }
  if (prevSpans) {
    for (const ch of c.characters) {
      const before = prevSpans.get(ch.name), after = effectiveSpanOf(ch);
      if (before === undefined || before === after || cellOf(c, ch) === undefined) continue;
      const note = after > before ? adjustAnchorOnResize(c, ch) : `${ch.name} 体型恢复为${SIZE_NAMES[effectiveSizeOf(ch)]}（${after}×${after}）`;
      if (note !== undefined) lines.push(note);
    }
  }
  if (caster && (spellName || slotLevel !== undefined)) lines.push(...hostileSpellcasterHints(c, caster, { kind: 'spell', spellName }));
  return lines.join('\n') + combatLedgerSuffix(c);

  // 每个目标按当时的施法者状态计算。神佑医者一整批只触发一次。
  function applyHealing(ch: Character, amount: number): string {
    const notes: string[] = [];
    let capHalf = args.preserve_life === true;
    if (caster && !ignore) {
      const ctx = buildFormulaContext(caster, { slotLevel });
      for (const { def } of activeEffectDefsFor(caster, c.customEffects, globalEffects)) {
        const mod = def.healMod;
        if (!mod) continue;
        if (mod.capAtHalfMaxHp) capHalf = true;
        if (slotLevel === undefined || slotLevel < 1) continue;
        const extra = mod.bonusFormula === undefined ? 0 : evalIntFormula(mod.bonusFormula, ctx);
        if (extra > 0) {
          amount += extra;
          notes.push(`${def.name}+${extra}`);
        }
        if (healedSelf || ch === caster || mod.selfHealOnOtherFormula === undefined || caster.conditions.includes('死亡')) continue;
        const gain = evalIntFormula(mod.selfHealOnOtherFormula, ctx);
        if (gain > 0) {
          healedSelf = true;
          lines.push(`【${def.name}】${hpLine(heal(c, caster.name, gain))}`);
        }
      }
    }
    if (capHalf) {
      const half = Math.floor(effectiveMaxHp(ch, c) / 2);
      if (ch.hp + amount > half) {
        amount = Math.max(0, half - ch.hp);
        notes.push(`半血上限 ${half}`);
      }
    }
    const suffix = notes.length ? `（${notes.join('，')}）` : '';
    return amount > 0 ? hpLine(heal(c, ch.name, amount)) + suffix : `${ch.name} 已达治疗上限${suffix}，恢复 0 HP`;
  }
}

/** 转移时优先用指定施法者，其次是当前行动者，其余情况只认唯一来源。 */
function transferSource(c: Campaign, target: Character, name: string, caster?: Character): Character | undefined {
  const maintains = (who: string) => concentratingSpellNames(c, who).includes(name);
  if (caster) return maintains(caster.name) ? caster : undefined;
  const actor = c.initiative?.order[c.initiative.turn]?.name;
  if (actor !== undefined && maintains(actor)) return findCharacter(c, actor);
  const sources = c.characters.filter((ch) => ch.name !== target.name && maintains(ch.name));
  return sources.length === 1 ? sources[0] : undefined;
}

interface ConditionOptions extends Pick<ChangeConditionOptions, 'roller' | 'globalEffects' | 'slotLevel' | 'overrideSize'> {
  caster?: Character;
  concentration: ReadonlySet<string>;
  ignore: boolean;
}

function applyConditions(c: Campaign, { ch, values, add }: Target, options: ConditionOptions, details: string[]) {
  const { caster, slotLevel, concentration, ignore, overrideSize, roller, globalEffects } = options;
  const rounds = int(values.rounds), saveDc = int(values.save_dc);
  let matchedRepeatSave = false;
  for (const cond of add) {
    const name = normalizeCondition(cond);
    if (!ignore && name === '诗人激励' && hasCondition(ch, name)) {
      const source = ch.activeStates?.find((s) => normalizeCondition(s.name) === name)?.source;
      details.push(`【去重拦截】${ch.name} 此前已持有「诗人激励」${source ? `（来自 ${source}）` : ''}，`
        + '5e 规则同一生物不可同时持有多颗（如刚误扣了吟游诗人的次数请用 dnd_resource restore 退回；确需替换传 ignore_state_mods=true）');
      continue;
    }
    if (name === '护盾术') {
      if (!ignore && hasActiveShield(c, ch)) {
        details.push(`【去重拦截】${ch.name} 的「护盾术」已在生效中（+5 AC 且免疫魔法飞弹，持续至自己下回合开始）`);
      } else {
        activateShield(c, ch);
        details.push(`${ch.name} 激活「护盾术」（+5 AC 并免疫魔法飞弹，持续至自己下回合开始）`);
      }
      continue;
    }
    const def = resolveEffectDef(name, c.customEffects, globalEffects);
    const source = def?.transferable === true && transferSource(c, ch, name, caster);
    if (source) {
      const tr = transferConcentration(c, source, ch, { spellName: name, force: ignore, globalEffects });
      pushLog(c, `${source.name} 将「${tr.spellName}」专注转移至 ${ch.name}`);
      details.push(`已将 ${source.name} 的「${tr.spellName}」专注转移至 ${ch.name}（剩 ${tr.roundsLeft} 轮）`);
      continue;
    }
    const missingDc = def?.ongoing?.repeatSave !== undefined && saveDc === undefined;
    const ongoing = missingDc ? undefined : prepareOngoingEffect(def, saveDc);
    if (ongoing?.repeatSave) matchedRepeatSave = true;
    if (missingDc) details.push(`「${def.name}」已按直接挂状态处理。需要自动复豁免时请给原始 save_dc，或用 dnd_check spell_name 一次结算。`);
    const auto = concentration.has(name);
    const roundsLeft = rounds ?? (ongoing && def?.defaultRounds)
      ?? (auto || name === '诗人激励' ? defaultStateRounds(name, slotLevel, c, globalEffects) : undefined);
    const { immune } = applyEffectConditions(c, ch, def?.ongoing?.conditions ?? [cond], {
      source: caster?.name, concentration: auto, replaceConcentration: false, roundsLeft,
      overrideSize, overrideFootprint: int(values.override_footprint), sizeDelta: int(values.size_delta), ongoing, roller, globalEffects,
    });
    if (immune.length) details.push(`免疫「${immune.join('、')}」`);
  }
  if (saveDc !== undefined && add.length && !matchedRepeatSave) {
    details.push(`已传入 save_dc=${saveDc}，但「${add.join('、')}」未匹配到带自动复豁免的效果规则，不会自动回合复豁免；如需自动复豁免，请改传对应效果/法术名（如「人类定身术」「怪物定身术」「迟缓术」，或先用 dnd_rule 注册 ongoing），或用 dnd_check(type="save", spell_name=...) 一次结算。`);
  }

  // 同一步挣脱擒抱并起身时，先解除擒抱，再按更新后的速度收费。
  const prone: string[] = [];
  for (const cond of strList(values.remove_conditions) ?? []) {
    if (normalizeCondition(cond) === '倒地') prone.push(cond);
    else changeCondition(c, ch.name, cond, false, { roller, globalEffects });
  }
  for (const cond of prone) {
    if (!ignore && hasCondition(ch, '倒地')) chargeStand(c, ch, details);
    changeCondition(c, ch.name, cond, false, { roller, globalEffects });
  }
}

function chargeStand(c: Campaign, ch: Character, details: string[]) {
  const state = c.initiative;
  if (!state || state.order[state.turn]?.name !== ch.name || ch.hp <= 0) return;
  const { baseSpeed, zeroSpeed, zeroReasons } = movementSpeedInfo(ch, 30, undefined, c);
  if (zeroSpeed) throw new Error(`${ch.name} 当前速度为 0（${zeroReasons.join('、')}），不能消耗半速起身（若受特殊效果直接扶起请传 ignore_state_mods=true）`);
  const turn = ensureTurnState(c)!;
  if (turn.stoodUp) return;
  const cost = Math.floor(baseSpeed / 2);
  const avail = baseSpeed * (state.dashed?.includes(ch.name) ? 2 : 1);
  const moved = state.moved?.[ch.name] ?? 0;
  if (moved + cost > avail) throw new Error(`${ch.name} 剩余移动力不足以起身（需 ${cost} 尺，本回合已移动 ${moved}/${avail} 尺）`);
  (state.moved ??= {})[ch.name] = moved + cost;
  turn.stoodUp = true;
  details.push(`起身消耗 ${cost} 尺移动力（本回合移动 ${moved + cost}/${avail} 尺）`);
}
