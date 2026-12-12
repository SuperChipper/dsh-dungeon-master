/** 伤害、治疗与状态变化。坠落和伤害可能相互触发，统一在此结算。 */
import { randomUUID } from 'node:crypto';
import type { BattleCell, Campaign, Character, InitiativeState } from './campaign.ts';
import {
  assertNoPending, canReact, cellOf, findCharacter, isBloodied, isOut, pushCombatLedger, pushLog, requireCharacter, roomOf, woundLabel,
} from './combat-state.ts';
import {
  type ActiveState, type PreparedOngoingEffect, INCAPACITATING_CONDITIONS, ZERO_SPEED_CONDITIONS,
  activeEffectDefsFor, breakConcentration, computeDefenseStateMod, concentratingSpellNames, effectiveMaxHp, effectiveStates,
  exhaustionLevel, hasCondition, immuneToCondition, isIncapacitated, movementSpeedInfo, normalizeCondition, notifyConcentrationTargetDown,
  ongoingEffects, removeActiveState, removeOngoingEffect, syncConcentrationAfterRemoval, upsertActiveState,
} from './conditions.ts';
import type { CustomEffectDef } from './custom-effects.ts';
import { cryptoRoller, rollD20, rollExpression, type Roller } from './dice.ts';
import { buildFormulaContext, evalIntFormula } from './formula.ts';
import { gridOf } from './grid.ts';
import { abilityModifier, is5r } from './rules.ts';
import { actorDistanceFeet } from './size.ts';

export type Defense = 'resistant' | 'immune' | 'vulnerable';

const DEFENSE_ALIASES: Record<string, Defense> = {
  resistant: 'resistant', resistance: 'resistant', 抗性: 'resistant', 抗: 'resistant',
  immune: 'immune', immunity: 'immune', 免疫: 'immune',
  vulnerable: 'vulnerable', vulnerability: 'vulnerable', 易伤: 'vulnerable',
};

export const DEFENSE_NAMES: Record<Defense, string> = { resistant: '抗性', immune: '免疫', vulnerable: '易伤' };

export function parseDefense(value: unknown): Defense | undefined {
  return typeof value === 'string' ? DEFENSE_ALIASES[value.trim().toLowerCase()] : undefined;
}

/** 豁免成功减半（或无伤），再按抗性/免疫/易伤调整 */
export function saveDamage(total: number, saved: boolean, onSave: 'half' | 'none', defense?: Defense): number {
  let dmg = Math.max(0, Math.trunc(total));
  if (saved) dmg = onSave === 'none' ? 0 : Math.floor(dmg / 2);
  if (defense === 'immune') return 0;
  if (defense === 'resistant') return Math.floor(dmg / 2);
  if (defense === 'vulnerable') return dmg * 2;
  return dmg;
}

function setCondition(ch: Character, condition: string, on: boolean): boolean {
  const has = ch.conditions.includes(condition);
  if (on && !has) ch.conditions.push(condition);
  if (!on && has) ch.conditions = ch.conditions.filter((x) => x !== condition);
  return has !== on;
}

export interface HpChange {
  name: string;
  before: number;
  after: number;
  maxHp: number;
  tempHp: number;
  /** 伤害被临时 HP 吸收的部分 */
  absorbed: number;
  /** 新增的状态，如 昏迷、死亡 */
  events: string[];
  /** 受击后仍在维持专注时，这次伤害要求的豁免；不写入角色或团档。 */
  concentrationDc?: number;
  /** 怪物/NPC：给玩家听的伤势描述（不报数字） */
  wound?: string;
  /** 5R 重伤（Bloodied）：0 < hp <= floor(effMax / 2) */
  bloodied?: boolean;
}

function woundOf(ch: Character, c?: Campaign): { wound?: string } {
  return ch.kind === 'pc' ? {} : { wound: woundLabel(ch, c) };
}

export interface DamageOptions {
  /** 重击：不死坚韧不生效 */
  crit?: boolean;
  /** 伤害类型，如 光耀 */
  damageType?: string;
  roller?: Roller;
  /** 全局扩展规则表（用于检查全局注册的 Boss 神话/转阶段 phaseShift 钩子） */
  globalEffects?: Record<string, CustomEffectDef>;
}

export const UNDEAD_FORTITUDE = '不死坚韧';

const PHASE_CLEAR_DEBUFFS: ReadonlySet<string> = new Set([
  '倒地', '束缚', '擒抱', '麻痹', '中毒', '目盲', '耳聋', '恐慌', '魅惑', '石化', '震慑', '迟缓术', '失能', '昏迷', '妖火', '灾祸术',
]);

function applyPhaseShiftCleanup(c: Campaign, ch: Character): void {
  for (const eff of ongoingEffects(ch)) {
    removeOngoingEffect(c, ch, eff.id);
  }
  if (ch.activeStates !== undefined) {
    const kept = ch.activeStates.filter((s) => s.source === ch.name && !PHASE_CLEAR_DEBUFFS.has(normalizeCondition(s.name)));
    if (kept.length > 0) ch.activeStates = kept;
    else delete ch.activeStates;
  }
  ch.conditions = ch.conditions.filter((cond) => !PHASE_CLEAR_DEBUFFS.has(normalizeCondition(cond)));
}

/**
 * 伤害：先扣临时 HP；怪物到 0 死亡，PC 到 0 昏迷，溢出伤害 ≥ 最大 HP 即死。
 * 有「不死坚韧」的怪物被打到 0 时（非光耀、非重击）自动过体质豁免 DC 5+伤害，成功留 1 HP。
 * 若挂载了 dnd_rule 的 phaseShift（神话二阶段/半血转阶段），按配置触发并记次。
 */
export function applyDamage(c: Campaign, name: string, amount: number, options: DamageOptions = {}): HpChange {
  const ch = requireCharacter(c, name);
  if (isOut(ch)) throw new Error(`${ch.name} 已经死亡`);
  const dmg = Math.max(0, Math.trunc(amount));
  const before = ch.hp;
  const absorbed = Math.min(ch.tempHp, dmg);
  ch.tempHp -= absorbed;
  const rest = dmg - absorbed;
  const overflow = rest - ch.hp;
  ch.hp = Math.max(0, ch.hp - rest);
  const events: string[] = [];
  if (dmg > 0) {
    for (const effect of ongoingEffects(ch)) {
      if (!effect.endOnDamage) continue;
      removeOngoingEffect(c, ch, effect.id);
      events.push(`受伤解除「${effect.name}」`);
    }
  }
  // Boss 神话特性 / 半血转阶段钩子（zero_hp 在死亡与不死坚韧前拦截，half_hp 在首次跨过半血时触发，不吞伤害）
  if (rest > 0 && before > 0) {
    const effHalf = Math.floor(effectiveMaxHp(ch, c) / 2);
    for (const { def } of activeEffectDefsFor(ch, c.customEffects, options.globalEffects)) {
      const ps = def.phaseShift;
      if (ps === undefined) continue;
      const used = ch.phaseTriggers?.[def.name] ?? 0;
      if (used >= (ps.uses ?? 1)) continue;
      const trigger = ps.trigger ?? 'zero_hp';
      const hitZero = trigger === 'zero_hp' && ch.hp === 0;
      const hitHalf = trigger === 'half_hp' && before > effHalf && ch.hp <= effHalf && ch.hp > 0;
      if (!hitZero && !hitHalf) continue;

      (ch.phaseTriggers ??= {})[def.name] = used + 1;
      const ctx = buildFormulaContext(ch);
      const phaseParts: string[] = [];
      const shouldClear = ps.clearConditions ?? (trigger === 'zero_hp');
      if (shouldClear) {
        applyPhaseShiftCleanup(c, ch);
        phaseParts.push('清除负面状态');
      }
      const restore = ps.restoreHpFormula ?? (hitZero ? 'max_hp' : undefined);
      if (restore !== undefined) {
        const nextHp = Math.max(1, evalIntFormula(restore, ctx));
        ch.maxHp = Math.max(ch.maxHp, nextHp);
        if (hitZero || nextHp > ch.hp) {
          ch.hp = nextHp;
          phaseParts.push(hitZero ? '二阶段觉醒' : '恢复生命');
        }
      }
      if (ps.tempHpFormula !== undefined) {
        const tempGain = Math.max(0, evalIntFormula(ps.tempHpFormula, ctx));
        if (tempGain > 0) {
          ch.tempHp = Math.max(ch.tempHp, tempGain);
          phaseParts.push(`获得临时护盾`);
        }
      }
      if (ps.addStates?.length) {
        for (const stName of ps.addStates) {
          upsertActiveState(c, ch, { name: stName, source: ch.name }, { replaceConcentration: false, globalEffects: options.globalEffects });
        }
        phaseParts.push(`挂载[${ps.addStates.join('、')}]`);
      }
      const label = trigger === 'zero_hp' ? `神话转阶段「${def.name}」` : `半血转阶段「${def.name}」`;
      const detail = phaseParts.length > 0 ? `（${phaseParts.join('、')}）` : '';
      const note = ps.note ? `：${ps.note}` : '';
      events.push(`${label}${detail}${note}`);
      if (hitZero) break;
    }
  }
  if (ch.hp === 0 && before > 0 && rest > 0 && ch.kind !== 'pc' && ch.traits?.includes(UNDEAD_FORTITUDE)
    && options.crit !== true && !/光耀|radiant/i.test(options.damageType ?? '')) {
    const dc = 5 + rest;
    const save = rollD20(abilityModifier(ch.abilities.con), 'none', options.roller ?? cryptoRoller);
    if (save.total >= dc) {
      ch.hp = 1;
      events.push(`${UNDEAD_FORTITUDE}：体质豁免 ${save.detail} 成功，撑住了`);
    } else {
      events.push(`${UNDEAD_FORTITUDE}：体质豁免 ${save.detail} 失败`);
    }
  }
  if (ch.hp === 0 && rest > 0) {
    const effMax = effectiveMaxHp(ch, c);
    if (ch.kind !== 'pc' || overflow >= effMax) {
      if (setCondition(ch, '死亡', true)) events.push('死亡');
    } else if (before > 0) {
      if (setCondition(ch, '昏迷', true)) events.push('昏迷');
      setCondition(ch, '倒地', true);
      setCondition(ch, '稳定', false);
    } else {
      // 已经昏迷的 PC 再受伤：记一次死亡豁免失败（重击由调用方再记一次）
      events.push(...addDeathFailures(ch, 1));
    }
  }
  const bloodied = isBloodied(ch, c);
  if (bloodied && before > Math.floor(effectiveMaxHp(ch, c) / 2)) {
    events.push('进入重伤（Bloodied）');
  }
  let concentrationDc: number | undefined;
  if (dmg > 0) {
    if (ch.hp === 0 || isIncapacitated(ch)) {
      events.push(...breakConcentration(c, ch.name, '失去行动能力'));
    } else {
      const spells = concentratingSpellNames(c, ch.name);
      if (spells.length > 0) {
        concentrationDc = Math.max(10, Math.floor(dmg / 2));
        events.push(`专注受击（${spells.join('、')}）：需过体质专注豁免 DC ${concentrationDc}`);
      }
    }
  }
  if (ch.hp === 0 && before > 0) {
    events.push(...notifyConcentrationTargetDown(c, ch));
    const detachedRiders = clearMountLinks(c.initiative, ch.name);
    if (detachedRiders.length > 0) {
      events.push(`骑手 ${detachedRiders.join('、')} 从倒下的 ${ch.name} 背上脱离（5e：坐骑倒下时骑手可用反应落在 5 尺内不倒地，否则倒地）`);
    }
  }
  pushLog(c, `${ch.name} 受到 ${dmg} 点伤害（${hpTrail(ch, before, c)}）${events.length > 0 ? `，${events.join('、')}` : ''}`);
  if (ch.hp === 0 || isIncapacitated(ch)) {
    const crashLines = checkAllAirborneCrashes(c, options.roller ?? cryptoRoller);
    events.push(...crashLines);
  }
  if (events.includes('死亡') && c.hexbladeCurses !== undefined) {
    const triggered = c.hexbladeCurses.filter((x) => x.target === ch.name);
    c.hexbladeCurses = c.hexbladeCurses.filter((x) => x.target !== ch.name);
    if (c.hexbladeCurses.length === 0) delete c.hexbladeCurses;
    for (const curse of triggered) {
      const caster = findCharacter(c, curse.caster);
      if (caster !== undefined && canReact(caster)) {
        const healed = heal(c, caster.name, hexbladeKillHeal(caster));
        const gained = healed.after - healed.before;
        events.push(gained > 0 ? `咒剑诅咒：${caster.name} 恢复 ${gained} HP` : `咒剑诅咒触发（${caster.name} HP 已满）`);
      }
    }
  }
  return { name: ch.name, before, after: ch.hp, maxHp: ch.maxHp, tempHp: ch.tempHp, absorbed, events,
    ...(concentrationDc === undefined ? {} : { concentrationDc }), ...(bloodied ? { bloodied: true } : {}), ...woundOf(ch, c) };
}

/** 日志里的血量变化：日志会进团况的「最近」，怪物只写伤势词，免得数字被说出去 */
function hpTrail(ch: Character, before: number, c?: Campaign): string {
  return ch.kind === 'monster' ? woundLabel(ch, c) : `${before}→${ch.hp}/${ch.maxHp}`;
}

/** 治疗：不超过有效最大 HP（5e 力竭 4 级减半）；从 0 恢复时清掉昏迷/稳定 */
export function heal(c: Campaign, name: string, amount: number): HpChange {
  const ch = requireCharacter(c, name);
  if (isOut(ch)) throw new Error(`${ch.name} 已经死亡，普通治疗无效`);
  const before = ch.hp;
  const effMax = effectiveMaxHp(ch, c);
  ch.hp = Math.min(effMax, ch.hp + Math.max(0, Math.trunc(amount)));
  const events: string[] = [];
  if (before === 0 && ch.hp > 0) {
    removeActiveState(ch, '昏迷');
    removeActiveState(ch, '稳定');
    delete ch.deathSaves;
    events.push('苏醒');
  }
  const bloodied = isBloodied(ch, c);
  pushLog(c, `${ch.name} 恢复 ${ch.hp - before} 点 HP（${hpTrail(ch, before, c)}）`);
  return { name: ch.name, before, after: ch.hp, maxHp: ch.maxHp, tempHp: ch.tempHp, absorbed: 0, events, ...(bloodied ? { bloodied: true } : {}), ...woundOf(ch, c) };
}

/** 临时 HP 不叠加，取较大值 */
export function grantTempHp(c: Campaign, name: string, amount: number): HpChange {
  const ch = requireCharacter(c, name);
  ch.tempHp = Math.max(ch.tempHp, Math.max(0, Math.trunc(amount)));
  return { name: ch.name, before: ch.hp, after: ch.hp, maxHp: ch.maxHp, tempHp: ch.tempHp, absorbed: 0, events: [] };
}

/** 清理与某角色相关的骑乘绑定（既清理其作为骑手的记录，也解绑骑在它身上的全部骑手，返回被解绑的骑手名列表） */
export function clearMountLinks(state: InitiativeState | undefined, name: string): string[] {
  const mounts = state?.mounts;
  if (mounts === undefined) return [];
  delete mounts[name];
  const detached: string[] = [];
  for (const [rider, mount] of Object.entries(mounts)) {
    if (mount === name) {
      delete mounts[rider];
      detached.push(rider);
    }
  }
  if (Object.keys(mounts).length === 0) delete state!.mounts;
  return detached;
}

function isSupportedByMount(c: Campaign, ch: Character, cell: BattleCell): boolean {
  const mountName = c.initiative?.mounts?.[ch.name];
  if (mountName === undefined) return false;
  const mount = findCharacter(c, mountName);
  if (mount === undefined || isOut(mount) || mount.hp <= 0) return false;
  const mountCell = c.initiative?.positions?.[mount.name];
  if (mountCell === undefined || mountCell.room !== cell.room) return false;
  return (mountCell.z ?? 0) === (cell.z ?? 0) && (mountCell.z ?? 0) > 0;
}

/**
 * 检查单个处于高空（z > 0）的角色是否因陷入倒地/失能/速度归 0 或失去飞行能力而坠机（PHB 高空坠落规则）：
 * - 若具备 `hover: true`、仍维持未死亡的 `飞行术`，或正骑乘同高度存活飞行坐骑，可免于自动坠落；
 * - 否则 `z` 归 0，每 10 尺掷 1d6（上限 20d6）钝击伤害，若受到至少 1 点坠落伤害则陷入「倒地」。
 */
export function checkAirborneCrash(
  c: Campaign,
  ch: Character,
  roller: Roller = cryptoRoller,
  globalEffects?: Record<string, CustomEffectDef>,
): string[] {
  const state = c.initiative;
  if (state === undefined) return [];
  const cell = cellOf(c, ch);
  if (cell === undefined || cell.z === undefined || cell.z <= 0) return [];
  const fallFeet = cell.z;
  if (isOut(ch)) {
    delete cell.z;
    clearMountLinks(state, ch.name);
    const msg = `${ch.name} 从 ${fallFeet} 尺高空坠落地面`;
    pushLog(c, msg);
    return [msg];
  }

  if (ch.hover === true || hasCondition(ch, '飞行术') || isSupportedByMount(c, ch, cell)) return [];

  const lostFlight = (ch.flySpeed ?? 0) <= 0;
  const incapacitatedOrPinned = hasCondition(ch, '倒地')
    || effectiveStates(ch).some((s) => ZERO_SPEED_CONDITIONS.has(s.name) || INCAPACITATING_CONDITIONS.has(s.name))
    || ongoingEffects(ch).some((effect) => effect.zeroSpeed)
    || (!is5r(c) && exhaustionLevel(ch) >= 5)
    || (is5r(c) && movementSpeedInfo(ch, 30, ch.flySpeed, c).zeroSpeed);
  if (!lostFlight && !incapacitatedOrPinned) return [];

  // 先落地归 0，防止后续 applyDamage 再次触发递归坠机
  delete cell.z;
  clearMountLinks(state, ch.name);
  const diceCount = Math.min(20, Math.floor(fallFeet / 10));
  if (diceCount <= 0) {
    const msg = `【高空坠落】${ch.name} 从 ${fallFeet} 尺高度坠地（未满 10 尺无坠落伤害）`;
    pushLog(c, msg);
    return [msg];
  }

  const rolled = rollExpression(`${diceCount}d6`, roller);
  const defMod = computeDefenseStateMod(ch, '钝击', undefined, c, globalEffects);
  const finalDmg = saveDamage(rolled.total, false, 'none', defMod.defense);

  let dmgTail = `${rolled.detail}${defMod.defense !== undefined ? `（${DEFENSE_NAMES[defMod.defense]}→${finalDmg}）` : ''} 钝击`;
  if (finalDmg > 0) {
    const change = applyDamage(c, ch.name, finalDmg, { damageType: '钝击', roller, globalEffects });
    const trail = ch.kind === 'monster' ? (change.wound ?? woundLabel(ch, c)) : `HP ${change.before}→${change.after}/${change.maxHp}`;
    dmgTail += `（${trail}）`;
    if (!isOut(ch) && !hasCondition(ch, '倒地')) {
      upsertActiveState(c, ch, { name: '倒地' });
      dmgTail += '，摔成倒地';
    }
  }
  const msg = `【高空坠落】${ch.name} 从 ${fallFeet} 尺高空坠落地面：${dmgTail}`;
  pushCombatLedger(c, msg);
  return [msg];
}

export function checkAllAirborneCrashes(
  c: Campaign,
  roller: Roller = cryptoRoller,
  globalEffects?: Record<string, CustomEffectDef>,
): string[] {
  if (c.initiative?.positions === undefined) return [];
  const mounts = c.initiative.mounts;
  // 先判非骑手（含坐骑），再判骑手：若飞行坐骑先坠地，骑在背上的无飞行骑手将同步触发坠落
  const names = Object.keys(c.initiative.positions).sort(
    (a, b) => Number(mounts?.[a] !== undefined) - Number(mounts?.[b] !== undefined),
  );
  const out: string[] = [];
  for (const name of names) {
    const ch = findCharacter(c, name);
    if (ch !== undefined) out.push(...checkAirborneCrash(c, ch, roller, globalEffects));
  }
  return out;
}

export interface ChangeConditionOptions extends Pick<ActiveState,
  'source' | 'concentration' | 'roundsLeft' | 'expires' | 'ongoing' | 'saveDc' | 'slotLevel' |
  'acBonus' | 'hitBonus' | 'overrideSize' | 'overrideFootprint' | 'sizeDelta'
> {
  replaceConcentration?: boolean;
  roller?: Roller;
  globalEffects?: Record<string, CustomEffectDef>;
}

export function changeCondition(
  c: Campaign,
  name: string,
  condition: string,
  on: boolean,
  options: ChangeConditionOptions = {},
): Character {
  const ch = requireCharacter(c, name);
  const norm = normalizeCondition(condition);
  if (norm.length === 0) throw new Error('状态名不能为空');
  if (!on && norm === '死亡' && isOut(ch)) {
    throw new Error('不能手动解除「死亡」。判错了要回滚用 dnd_undo；不死坚韧之类的特性工具会自动处理');
  }
  if (on) {
    const had = ch.conditions.some((x) => normalizeCondition(x) === norm);
    // 只传允许修改的状态字段，未设置的值由 upsertActiveState 统一过滤。
    const dodge = norm === '闪避';
    const {
      source = dodge ? ch.name : undefined, expires = dodge ? 'start_of_source_turn' : undefined,
      concentration, roundsLeft, ongoing, saveDc, slotLevel, acBonus, hitBonus, overrideSize, overrideFootprint, sizeDelta,
    } = options;
    const { broken, immune } = upsertActiveState(c, ch, {
      name: condition, source, expires, concentration, roundsLeft, ongoing, saveDc, slotLevel,
      acBonus, hitBonus, overrideSize, overrideFootprint, sizeDelta,
    }, options);
    if (immune) return ch;
    if (!had) pushLog(c, `${ch.name} 获得状态「${norm}」`);
    for (const line of broken) pushLog(c, line);
  } else {
    for (const effect of ongoingEffects(ch)) {
      if (normalizeCondition(effect.name) !== norm) continue;
      removeOngoingEffect(c, ch, effect.id);
      pushLog(c, `${ch.name} 解除「${effect.name}」`);
    }
    const removed = removeActiveState(ch, condition);
    syncConcentrationAfterRemoval(c, ch, removed);
    if (
      removed.length === 0
      && (norm === '专注' || norm.toLowerCase() === 'concentration' || (ch.concentrationState !== undefined && normalizeCondition(ch.concentrationState.name) === norm))
    ) {
      for (const line of breakConcentration(c, ch.name, '主动解除专注')) pushLog(c, line);
    }
    for (const r of removed) pushLog(c, `${ch.name} 解除状态「${r}」`);
  }
  checkAllAirborneCrashes(c, options.roller ?? cryptoRoller, options.globalEffects);
  return ch;
}

export function applyEffectConditions(
  c: Campaign, ch: Character, conditions: readonly string[],
  options: Omit<ChangeConditionOptions, 'ongoing'> & { ongoing?: PreparedOngoingEffect },
): { applied: string[]; immune: string[] } {
  const unique = [...new Map(conditions.map((name) => [normalizeCondition(name), name])).values()];
  const { ongoing, ...stateOptions } = options;
  const immune = unique.filter((name) => immuneToCondition(ch, name));
  if (ongoing?.requiresCondition !== undefined && immuneToCondition(ch, ongoing.requiresCondition)) {
    return { applied: [], immune };
  }
  const applied = unique.filter((name) => !immune.includes(name));
  const instance = ongoing === undefined ? undefined : {
    id: randomUUID(), name: ongoing.name, repeatSave: ongoing.repeatSave, endOnDamage: ongoing.endOnDamage,
    wakeAsAction: ongoing.wakeAsAction, zeroSpeed: ongoing.zeroSpeed,
  };
  for (const name of applied) {
    changeCondition(c, ch.name, name, true, { ...stateOptions, ongoing: instance });
  }
  return { applied, immune };
}

export function wakeFromEffect(c: Campaign, actor: Character, target: Character, effectName?: string): string {
  assertNoPending(c, '唤醒');
  if (actor === target || actor.hp <= 0 || roomOf(c, actor) !== roomOf(c, target)) throw new Error('必须由同场的另一名生物唤醒');
  const from = cellOf(c, actor), to = cellOf(c, target);
  if (from !== undefined && to !== undefined && actorDistanceFeet(from, actor, to, target, gridOf(c.battlemaps?.[from.room])) > 5) {
    throw new Error('必须进入目标 5 尺内才能唤醒');
  }
  const matches = ongoingEffects(target).filter((effect) => effect.wakeAsAction
    && (effectName === undefined || normalizeCondition(effect.name) === normalizeCondition(effectName)));
  if (matches.length !== 1) throw new Error(matches.length === 0 ? '目标没有可用动作唤醒的效果' : '目标有多个可唤醒效果，请指定效果名');
  const effect = matches[0]!;
  removeOngoingEffect(c, target, effect.id);
  const line = `${actor.name} 用主动作唤醒 ${target.name}，解除「${effect.name}」`;
  pushLog(c, line);
  return line;
}

// ── 死亡豁免 ──

function addDeathFailures(ch: Character, n: number): string[] {
  const saves = ch.deathSaves ?? { successes: 0, failures: 0 };
  saves.failures = Math.min(3, saves.failures + n);
  ch.deathSaves = saves;
  setCondition(ch, '稳定', false);
  if (saves.failures >= 3) {
    setCondition(ch, '死亡', true);
    return [`死亡豁免失败 ${saves.failures}/3，死亡`];
  }
  return [`死亡豁免失败 ${saves.failures}/3`];
}

/** 额外记死亡豁免失败（如倒地时被重击） */
export function recordDeathFailures(c: Campaign, name: string, n: number): string[] {
  const ch = requireCharacter(c, name);
  const events = addDeathFailures(ch, n);
  pushLog(c, `${ch.name} ${events.join('，')}`);
  return events;
}

export interface DeathSaveResult {
  name: string;
  detail: string;
  successes: number;
  failures: number;
  outcome: 'success' | 'failure' | 'stable' | 'dead' | 'revived';
}

/** 0 HP 的 PC 掷死亡豁免：≥10 成功，天然 1 记两次失败，天然 20 回到 1 HP；5R 计入力竭 -2*level 罚值 */
export function deathSave(c: Campaign, name: string, roller: Roller = cryptoRoller): DeathSaveResult {
  const ch = requireCharacter(c, name);
  if (ch.kind !== 'pc' || ch.hp > 0) throw new Error(`${ch.name} 不需要死亡豁免（只有 0 HP 的 PC 才掷）`);
  if (isOut(ch)) throw new Error(`${ch.name} 已经死亡`);
  if (ch.conditions.includes('稳定')) throw new Error(`${ch.name} 已经稳定，不再掷死亡豁免`);
  const exh = is5r(c) ? exhaustionLevel(ch) : 0;
  const roll = rollD20(-2 * exh, 'none', roller);
  const saves = (ch.deathSaves ??= { successes: 0, failures: 0 });
  let outcome: DeathSaveResult['outcome'];
  if (roll.natural === 20) {
    ch.hp = 1;
    setCondition(ch, '昏迷', false);
    setCondition(ch, '倒地', true);
    delete ch.deathSaves;
    outcome = 'revived';
  } else if (roll.natural !== 1 && roll.total >= 10) {
    saves.successes++;
    if (saves.successes >= 3) {
      setCondition(ch, '稳定', true);
      delete ch.deathSaves;
      outcome = 'stable';
    } else {
      outcome = 'success';
    }
  } else {
    addDeathFailures(ch, roll.natural === 1 ? 2 : 1);
    outcome = isOut(ch) ? 'dead' : 'failure';
  }
  const label = { success: '成功', failure: '失败', stable: '三次成功，稳定', dead: '死亡', revived: '天然 20，恢复 1 HP 醒来' }[outcome];
  const detail = exh > 0 ? `${roll.detail}（5R 力竭:${exh} -${exh * 2}）` : roll.detail;
  pushLog(c, `${ch.name} 死亡豁免 ${exh > 0 ? detail : roll.natural}：${label}`);
  return {
    name: ch.name,
    detail,
    successes: ch.deathSaves?.successes ?? (outcome === 'stable' ? 3 : 0),
    failures: ch.deathSaves?.failures ?? (outcome === 'dead' ? 3 : 0),
    outcome,
  };
}

/** 咒剑诅咒目标死亡时的治疗量：邪术师等级 + 魅力调整值（至少 1） */
export function hexbladeKillHeal(caster: Character): number {
  const match = /邪术师(?:[（(][^）)]*[）)])?\s*(\d+)/.exec(caster.className ?? '')
    ?? /邪术师\s*(\d+)\s*级/.exec(caster.notes ?? '');
  const warlockLevel = match !== null ? Number(match[1]) : caster.level;
  return Math.max(1, warlockLevel + abilityModifier(caster.abilities.cha));
}
