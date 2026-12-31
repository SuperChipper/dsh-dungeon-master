/** 豁免效果共用同一组骰子。立即落账或挂起等反应，挂起时保留每个目标的修正和共用伤害。 */
import {
  type Campaign, type Character, type PendingCheck, type PendingD20, type ReactorOption,
  checkAllAirborneCrashes, describePending, pushCombatLedger, setPendingRoll, useResource,
} from '../../../dnd/campaign.ts';
import {
  assertTurnActionAllowed, breakConcentration, ensureTurnState, hasCondition, isDefaultConcentrationState,
  normalizeCondition, prepareOngoingEffect,
} from '../../../dnd/conditions.ts';
import { resolveEffectDef } from '../../../dnd/custom-effects.ts';
import {
  eligibleSpellReactors, holdNotice, hostileSpellcasterHints, isSpellcasterCharacter, mergeReactors,
  pendingState, rollPassed,
} from '../../../dnd/pending-attack.ts';
import { ABILITY_NAMES, parseAbility } from '../../../dnd/rules.ts';
import {
  DEFENSE_NAMES, type RolledSave, type SaveOutcome, type SaveTarget, applySaveEffect, rollSaveEffect,
} from '../../../dnd/save-effect.ts';
import { HIDDEN_ROLL_NOTE, SECRET_NOTE, type Exec, type ToolKit, advantageOf, combatLedgerSuffix, hpLine, int, recordSpentSlot, str, strList } from './shared.ts';

/** 豁免结果的逐人行：立即结算和落账共用 */
function saveOutcomeLine(o: SaveOutcome): string {
  if (o.skipped !== undefined) return `- ${o.name}：${o.skipped}，跳过`;
  const verdict = o.saved === undefined ? '' : ` → ${o.saved ? '成功' : '失败'}`;
  const nat = o.detail?.startsWith('自动失败') ? '' : (o.natural === 20 ? '（天然 20）' : (o.natural === 1 ? '（天然 1）' : ''));
  const dmg = o.damage === undefined
    ? ''
    : `，${o.defense !== undefined ? `${DEFENSE_NAMES[o.defense]} ` : ''}受 ${o.damage}${o.change !== undefined ? `；${hpLine(o.change)}` : ''}`;
  const cond = o.conditions !== undefined ? `，得「${o.conditions.join('、')}」` : '';
  const immune = o.immuneConditions !== undefined ? `，免疫「${o.immuneConditions.join('、')}」` : '';
  return `- ${o.name} ${o.detail ?? ''}${verdict}${nat}${dmg}${cond}${immune}`;
}

/** 单纯检定只报最终成败。失败的专注豁免会中断专注并处理坠落。 */
export function settleCheck(service: ToolKit['service'], c: Campaign, p: PendingCheck): string[] {
  if (p.damage === undefined && !p.onFail?.length) {
    const lines = [`落账：${pendingState(p)}。按这个结果演。`];
    if (!p.concentrationCheck || p.dc === undefined) return lines;
    for (const r of p.rolls) {
      if (r.total + r.mod >= p.dc) continue;
      const broken = [
        ...breakConcentration(c, r.name, '专注豁免失败'),
        ...checkAllAirborneCrashes(c, service.roller, service.globalEffects()),
      ];
      if (broken.length) lines.push(`专注中断：${broken.join('；')}`);
    }
    return lines;
  }
  const saves = p.rolls.map((r) => ({
    ...r, total: r.total + r.mod,
    detail: r.mod === 0 ? r.detail : `${r.detail}，反应 ${r.mod > 0 ? '+' : ''}${r.mod} = ${r.total + r.mod}`,
  }));
  const outcomes = applySaveEffect(c, saves, {
    dc: p.dc, onFail: p.onFail, concentrationSource: p.concentrationSource, effectSource: p.effectSource,
    ongoing: p.ongoing, failRounds: p.failRounds, globalEffects: service.globalEffects(), roller: service.roller,
    damage: p.damage && Math.max(0, p.damage.total + p.damageMod), damageType: p.damage?.type, onSave: p.damage?.onSave,
  });
  return [`落账：${describePending(p)}`, ...outcomes.map(saveOutcomeLine)];
}

function pendingSaves(saves: RolledSave[]): PendingD20[] {
  return saves.flatMap((s) => s.skipped !== undefined || s.total === undefined ? [] : [{
    name: s.name, natural: s.natural ?? 0, modifier: s.modifier ?? 0, advantage: s.advantage ?? 'none',
    total: s.total, detail: s.detail ?? '', defense: s.defense, autoFailed: s.autoFailed, mod: 0,
  }]);
}

/** 群体豁免的来源可以是施法者或无角色卡的陷阱。单体自掷时不指定来源，由掷骰者花费资源。 */
export function saveEffectText(
  kit: ToolKit, c: Campaign, args: Record<string, unknown>, targets: SaveTarget[],
  origin: Character | string | undefined, exec: Exec, hold: ReactorOption[] | undefined,
): string {
  const { service, rollId, deps, recordOf } = kit;
  const { roller } = service;
  const ability = parseAbility(String(args.ability ?? ''));
  if (ability === undefined) throw new Error(`dnd_check: 豁免要给 ability（如 敏捷），收到 ${String(args.ability ?? '')}`);
  const spendKey = str(args.spend);
  const actor = typeof origin === 'string' ? undefined : origin;
  const source = typeof origin === 'string' ? origin : origin?.name;
  const spender = source ?? targets[0]!.name;
  if (spendKey !== undefined && typeof origin === 'string') throw new Error(`「${spender}」不是角色卡上的人，不能 spend`);
  const dc = int(args.dc);
  const damage = str(args.damage);
  const damageType = str(args.damage_type);
  const onSave = args.on_save === 'none' ? 'none' : 'half';
  const globalEffects = service.globalEffects();
  const spellName = str(args.spell_name);
  const def = spellName === undefined ? undefined
    : resolveEffectDef(spellName, c.customEffects, globalEffects) ?? resolveEffectDef(normalizeCondition(spellName), c.customEffects, globalEffects);
  const ongoing = prepareOngoingEffect(def, dc);
  const explicitConditions = strList(args.on_fail_conditions);
  const conditions = def?.ongoing === undefined ? explicitConditions
    : [...new Map([...(def.ongoing.conditions ?? [def.name]), ...(explicitConditions ?? [])].map((name) => [normalizeCondition(name), name])).values()];
  const onFail = conditions?.length ? conditions : undefined;
  if (onFail && dc === undefined) throw new Error('on_fail_conditions 要给 dc，才能判定谁失败');
  const failRounds = int(args.rounds) ?? (ongoing !== undefined ? def?.defaultRounds : undefined);
  const autoConcOnFail = def?.concentration ?? (onFail ?? []).some((cond) => isDefaultConcentrationState(c, cond, globalEffects));
  const effectSource = actor?.name;
  const concSource = onFail && (args.concentration === true || (args.concentration !== false && autoConcOnFail))
    ? effectSource : undefined;
  if (actor !== undefined && args.reaction !== true && args.ignore_state_mods !== true) {
    const ts = ensureTurnState(c);
    assertTurnActionAllowed(ts, actor, 'action');
    if (ts?.actor === actor.name && hasCondition(actor, '迟缓术')) ts.actionUsed ??= spellName ?? '豁免型能力';
  }
  const spent = spendKey === undefined ? undefined : useResource(c, spender, spendKey);
  const slot = recordSpentSlot(c, spender, spent?.key, spellName, args.reaction === true);
  const spellLevel = int(args.spell_level) ?? slot?.level;
  const spellWarn = slot?.warning;
  const concBroken = concSource !== undefined
    ? [...breakConcentration(c, concSource, '施放新的专注效果'), ...checkAllAirborneCrashes(c, roller, globalEffects)]
    : [];
  const isSpellSave = args.is_spell !== false && actor !== undefined && (
    args.is_spell === true || spellName !== undefined || spellLevel !== undefined || concSource !== undefined || isSpellcasterCharacter(actor)
  );
  const autoSpell = isSpellSave
    ? eligibleSpellReactors(c, actor, { spellName, targets: targets.map((t) => t.name) })
    : [];
  const effect = { dc, onFail, concentrationSource: concSource, effectSource, ongoing, failRounds };
  const rolled = rollSaveEffect(c, {
    ...effect, targets, ability, damage, damageType, onSave, globalEffects, roller,
    advantage: advantageOf(args.advantage), bonus: int(args.bonus), bonusDice: str(args.bonus_dice),
    ignoreStateMods: args.ignore_state_mods === true,
  });
  const id = rollId(c, exec);
  const label = `${ABILITY_NAMES[ability]}豁免`;
  const head = [
    source !== undefined ? `${source}${spellName !== undefined ? `「${spellName}」` : ' 的效果'}：` : '',
    label,
    rolled.damageRoll !== undefined
      ? `，伤害 ${rolled.damageRoll.detail}${damageType ? ` ${damageType}` : ''}（成功${onSave === 'none' ? '无伤' : '减半'}）`
      : '',
    onFail ? `，失败得「${onFail.join('、')}」${concSource !== undefined ? `（${concSource}专注）` : ''}` : '',
    ` #R${id}`,
  ].join('');
  const lines = [head, ...concBroken, ...(spellWarn !== undefined ? [spellWarn] : [])];
  let pending: PendingCheck | undefined;
  // 手动 hold 即使名单为空也要挂起，供 DM 决定 NPC 的反应。
  if (hold !== undefined || autoSpell.length) {
    const rolls = pendingSaves(rolled.saves);
    const first = rolls[0];
    if (!first) throw new Error('没有能掷豁免的目标，不用挂起');
    const attacker = source ?? first.name;
    const damageRoll = rolled.damageRoll;
    pending = {
      kind: 'roll', seq: id, at: Date.now(), attacker, target: first.name, label, rolls,
      ...effect, spellName, spellLevel,
      damage: damageRoll && { total: damageRoll.total, detail: damageRoll.detail, onSave, type: damageType },
      casterSpentSlot: slot && spender === attacker ? { key: slot.key, amount: 1 } : undefined,
      damageMod: 0, reactors: mergeReactors(hold ?? [], autoSpell), declined: [], claimed: [], used: [],
    };
    setPendingRoll(c, pending);
    for (const r of rolls) {
      const passed = rollPassed(pending, r);
      lines.push(`- ${r.name} ${r.detail}${passed === undefined ? '' : ` → ${passed ? '成功' : '失败'}`}（还没落账）`);
    }
    for (const s of rolled.saves) if (s.skipped !== undefined) lines.push(saveOutcomeLine(s));
  } else {
    const outcomes = applySaveEffect(c, rolled.saves, {
      ...effect, damage: rolled.damageRoll?.total, damageType, onSave, globalEffects, roller,
    });
    if (args.secret !== true) {
      const results = outcomes.map((o) => o.skipped !== undefined ? `${o.name}跳过`
        : `${o.name} ${o.detail ?? ''}${o.saved === undefined ? '' : (o.saved ? '成功' : '失败')}`);
      pushCombatLedger(c, `${source !== undefined ? `${source}→` : ''}${label}：${results.join('；')}`, id);
    }
    lines.push(...outcomes.map(saveOutcomeLine));
  }
  if (spent) lines.push(`用掉「${spent.key}」，剩 ${spent.resource.current}/${spent.resource.max}`);
  if (isSpellSave && actor.kind !== 'monster') lines.push(...hostileSpellcasterHints(c, actor, { kind: 'spell', spellName }));
  if (pending) {
    lines.push(holdNotice(pending), SECRET_NOTE);
    deps.onPendingAttack?.(recordOf(exec));
    return lines.join('\n');
  }
  lines.push(args.secret === true ? HIDDEN_ROLL_NOTE : SECRET_NOTE);
  return lines.join('\n') + combatLedgerSuffix(c);
}
