/** 工具会话与事务、通用参数解析，以及检定和反应窗口共用的战斗结算。 */
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { DshAgent, SessionManager, SessionRecord } from '../../session/index.ts';
import { recentSenderIds } from '../../session/recent-senders.ts';
import type { Logger } from '../../types.ts';
import { type Adventure } from '../adventure.ts';
import { type Advantage, type Roller, rollD20, rollExpression, rollStateDice } from '../dice.ts';
import {
  type AttackRoll, type Campaign, type Character, type DndRuleset, type HpChange, type PendingRider,
  type OnHitEffect, DEFAULT_RULESET, applyDamage, armorClass, changeCondition, checkModifier,
  findCharacter, is5r, nextRollId, pushCombatLedger, pushLog, recordDeathFailures, reactionBlocked, requireCharacter,
  requireResource, useResource, usesGreatWeaponFighting, type Weapon, weaponDamage,
} from '../campaign.ts';
import { markChronicle, recordChanges, seedChronicle } from '../chronicle.ts';
import type { DndService } from '../dnd-service.ts';
import { afterChange } from '../story.ts';
import { type BoardEvent, captureScene, commitScene, flushBoard } from './scene-events.ts';
import { WEAPON_MASTERY_LABELS, abilityModifier, proficiencyBonus, rulesetOf } from '../rules.ts';
import { SIZE_NAMES, effectiveSizeOf } from '../size.ts';
import { type UrlCheck } from '../spell-links.ts';
import {
  computeSaveStateMods, ensureTurnState, formatStateModSummary, hasCondition,
  hasUsedOncePerTurn, immuneToCondition, markOncePerTurnUsed, recordTurnSpellCast, turnLedgerLine,
  upsertActiveState,
} from '../conditions.ts';
import { type CustomEffectDef } from '../custom-effects.ts';
import { canReact } from '../battlefield.ts';
import { attackOutcome, parseSlotLevel } from '../pending-attack.ts';
import { DEFENSE_NAMES, saveDamage, parseDefense } from '../save-effect.ts';

export const DND_TOOL_PREFIX = 'dnd_';

export interface ToolsRegistryLike {
  register(definition: unknown): unknown;
}

export interface DndToolDeps {
  service: DndService;
  manager: SessionManager;
  logger: Logger;
  /** 把地图发到当前会话 */
  sendImage(record: SessionRecord, path: string, caption?: string): Promise<void>;
  /** 先攻指针变了（start/next/goto）：轮到 PC 时由按钮模块在回复发完后发「结束回合」按钮 */
  onTurnChange?(record: SessionRecord): void;
  onCombatStart?(record: SessionRecord, field: string): boolean;
  onBattlePlacement?(record: SessionRecord): Promise<boolean>;
  /** 有一笔待结算（新开的，或重掷后有新的人能反应）：回复发完后发反应按钮并开始计时 */
  onPendingAttack?(record: SessionRecord): void;
  /** 群成员短别名（#U3）和 openid 互换；不传时 declared_by / player_id 按原样当 openid */
  members?: MemberIds;
  /** 写法术时验 wiki 链接；测试里替换掉，免得联网 */
  checkUrl?: UrlCheck;
}

/** 模型只看得到群内短别名，要真实 openid 的参数由这里换回去 */
export interface MemberIds {
  /** U3 / #U3（或本群已知的 openid）→ openid；查不到返回 undefined */
  toOpenid(record: SessionRecord, value: string): string | undefined;
  /** openid → 给模型看的别名（如 U3）；没见过的人返回 undefined */
  display(record: SessionRecord, openid: string): string | undefined;
}

/** rolls：这次调用掷的 d20 编号，写进快照标签，dnd_undo roll= 靠它找 */
export type Exec = { agent?: unknown; label?: string; rolls?: number[]; signal?: AbortSignal; concludeTurn?(): void; board?: BoardEvent; handoutAttempted?: boolean };

/** declared_by 要和这段时间内真正发过消息的人对得上（覆盖一轮里插进来的消息） */
export const SENDER_WINDOW_MS = 10 * 60 * 1000;

export const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  render: (_args: unknown, value: unknown): ContentBlock[] => [{ type: 'text', text: (value as { text: string }).text }],
};

/**
 * 怪物的 AC、HP 和 DC 干脆不进结果：数字写在正文里会被照抄，包进【机密：…】也一样
 * （11-07 结果写着「命中【机密：AC 13】」「摇摇欲坠【机密：HP 1→7/40】」，群里照样出现「命中 AC 13」「还剩 7 点」）。
 * 成败工具已经判好，DM 用不上这些数字；真要看就 dnd_character show。
 */
/**
 * 原来写「群里只说命中没命中、过没过和伤势词」，DM 读成连骰子也别念，玩家两次要求「攻击和伤害的过程要告诉我们」。
 * 要藏的只是怪物的数值。
 */
export const SECRET_NOTE = '（骰子和加值照写；怪物的 AC、HP、DC 不报，伤势只说伤势词）';
/** 暗骰也要当场交代结果，只是不给数字：静默结算等于让玩家在黑箱里打架 */
export const HIDDEN_ROLL_NOTE = '（暗骰：不报点数和 DC，但要当场说结果：过了/没过，或角色察觉到/没察觉到什么）';

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

export function int(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

/** 骰子编号：149、"149"、"R149"、"#R149" 都认；认不出来的原样报错，不悄悄丢掉 */
export function rollIds(value: unknown): number[] {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((item) => {
    const match = /^#?R?(\d+)$/i.exec(String(item).trim());
    if (match === null) throw new Error(`骰子编号要像 149 或 R149，收到 ${JSON.stringify(item)}`);
    return Number(match[1]);
  });
}

export function strList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map(str).filter((v) => v !== undefined);
}

export function advantageOf(value: unknown): Advantage {
  return value === 'advantage' || value === 'disadvantage' ? value : 'none';
}

export function hpLine(change: HpChange): string {
  const temp = change.tempHp > 0 ? `（临时 HP ${change.tempHp}）` : '';
  const absorbed = change.absorbed > 0 ? `，临时 HP 吸收 ${change.absorbed}` : '';
  const events = change.events.length > 0 ? `，${change.events.join('、')}` : '';
  // 怪物只给伤势词，见 SECRET_NOTE
  if (change.wound !== undefined) return `${change.name} ${change.wound}${events}`;
  const bloodiedTag = change.bloodied === true && !change.events.some((e) => e.includes('重伤'))
    ? ' [重伤（Bloodied）]'
    : '';
  return `${change.name} HP ${change.before}→${change.after}/${change.maxHp}${bloodiedTag}${temp}${absorbed}${events}`;
}

/** 战斗中附加在工具结果尾部的单行权威回合账本 */
export function combatLedgerSuffix(c: Campaign): string {
  const line = turnLedgerLine(c, { armorClass, canReact, reactionBlocked });
  return line === undefined ? '' : `\n${line}`;
}

/** 这次攻击的伤害表达式；既没武器也没给 damage 时是 undefined */
export function attackExpression(
  ch: Character,
  weapon: Weapon | undefined,
  extra: string | undefined,
  options: { omitPositiveAbilityMod?: boolean } = {},
): string | undefined {
  const clean = extra?.trim().replace(/^\+/, '');
  if (!weapon) return clean || ch.damage;
  const suffix = clean && !clean.startsWith('-') ? '+' + clean : clean ?? '';
  return weaponDamage(ch, weapon, options) + suffix;
}

export function rollAttackDamage(
  ch: Character,
  weapon: Weapon | undefined,
  expression: string,
  crit: boolean,
  roller: Roller,
  ruleset: DndRuleset = DEFAULT_RULESET,
): { total: number; detail: string } {
  const dice = crit ? critExpression(expression) : expression;
  if (!weapon || !usesGreatWeaponFighting(ch, weapon)) {
    const { total, detail } = rollExpression(dice, roller);
    return { total, detail };
  }
  const count = diceCount(crit ? critExpression(weapon.damage) : weapon.damage);
  const gwf = ruleset === '5r' ? greatWeaponFloorRoller(roller, count) : greatWeaponRoller(roller, count);
  const { total, detail } = rollExpression(dice, gwf.roller);
  const [label, changes] = 'replaced' in gwf
    ? ['5R 巨武器战斗 1/2 算 3', gwf.replaced] as const
    : ['巨武器战斗重投', gwf.rerolls] as const;
  return { total, detail: changes.length ? `${detail}（${label}：${changes.join('、')}）` : detail };
}

/** 旧存档也可能只有附伤公式。重击专属的附伤按原式掷，其他附伤随主伤害翻倍。 */
function riderDamage(r: PendingRider, crit: boolean, roller: Roller) {
  if (r.rawDamage !== undefined) return { rawDamage: r.rawDamage, detail: r.detail };
  const roll = rollExpression(crit && !r.critOnly ? critExpression(r.expression) : r.expression, roller);
  return { rawDamage: roll.total, detail: roll.detail };
}

/** 首次命中和反应改判共用。先保存骰点，扣血和消耗命中追加留到最终结算。 */
export function rollHitDamage(c: Campaign, p: AttackRoll, ch: Character, weapon: Weapon | undefined, roller: Roller) {
  const expression = attackExpression(ch, weapon, p.extraDamage, { omitPositiveAbilityMod: p.cleaveStrike });
  if (expression === undefined) return;
  const { crit } = attackOutcome(p);
  const dmg = rollAttackDamage(ch, weapon, expression, crit, roller, rulesetOf(c));
  p.rawDamage = dmg.total;
  p.damageDetail = dmg.detail;
  const parts: string[] = [];
  for (const r of p.riders ?? []) {
    if (r.critOnly && !crit) continue;
    Object.assign(r, riderDamage(r, crit, roller));
    parts.push(`${r.label} ${r.detail ?? r.rawDamage} ${r.damageType}`);
  }
  return { detail: p.damageDetail, riderText: parts.join(' + '), crit };
}

export function onHitArg(value: unknown): OnHitEffect | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('on_hit 要是 {name, damage, damage_type, spend}');
  const raw = value as Record<string, unknown>;
  const damage = str(raw.damage), damageType = str(raw.damage_type), spend = str(raw.spend);
  if (damage === undefined || damageType === undefined || spend === undefined) throw new Error('on_hit 要给 damage、damage_type 和 spend（仅最终命中才消耗）');
  // 参数校验不使用真实骰子，避免命中之后才发现表达式不合法、重掷一遍攻击。
  rollExpression(damage, () => 1);
  rollExpression(critExpression(damage), () => 1);
  const defense = parseDefense(raw.defense);
  if (raw.defense !== undefined && defense === undefined) throw new Error('on_hit defense 只能是 resistant/immune/vulnerable');
  return { name: str(raw.name) ?? '命中追加', damage, damageType, spend,
    ...(raw.critical_only === true ? { criticalOnly: true } : {}), ...(defense !== undefined ? { defense } : {}) };
}

/** 只按实际扣除的环位记账。5e 不记反应施法，5R 在施法者自己的回合内计入法术位限制。 */
export function recordSpentSlot(c: Campaign, actor: string, key: string | undefined, name: string | undefined, reaction: boolean) {
  if (!key) return;
  const level = parseSlotLevel(key);
  if (level === undefined) return;
  const ownTurn = c.initiative?.order[c.initiative.turn]?.name === actor;
  const warning = ownTurn && (!reaction || is5r(c))
    ? recordTurnSpellCast(ensureTurnState(c), actor, name ?? key, level, reaction ? 'reaction' : 'action', { ruleset: rulesetOf(c), spentSlot: true })
    : undefined;
  return { key, level, warning };
}

/** 至圣斩可在掷攻击前消耗，也可预授权后仅命中时消耗。两条路径都只记一次附赠动作。 */
export function recordSmiteBonus(c: Campaign, actor: string, name: string, onHitSlot?: number): string[] {
  if (!is5r(c) || !/至圣斩|神圣斩击|smite/i.test(name)) return [];
  const ts = ensureTurnState(c);
  if (ts?.actor !== actor) return [];
  const notes: string[] = [];
  if (ts.bonusUsed === undefined) ts.bonusUsed = name;
  else notes.push(`【动作经济提醒】${actor} 本回合此前已使用过附赠动作（${ts.bonusUsed}），5R「${name}」需消耗附赠动作`);
  if (onHitSlot !== undefined) {
    const warning = recordTurnSpellCast(ts, actor, name, onHitSlot, 'bonus', { ruleset: '5r', spentSlot: true });
    if (warning) notes.push(warning);
  }
  return notes;
}

type AttackReport = { ledger: string; curseNote: string; riderText: string } | { usedNote: string };
type AttackEffects = {
  hit: boolean;
  crit: boolean;
  riders: PendingRider[];
  roller: Roller;
  globalEffects: Record<string, CustomEffectDef>;
  deal(amount: number, damageType?: string): string;
};

/** 同一击只落账一次。先记攻击，再合并扣血，最后按最终命中结果触发精通。 */
export function settleAttack(
  c: Campaign, p: AttackRoll, roller: Roller, globalEffects: Record<string, CustomEffectDef>, report: AttackReport,
) {
  const { hit, crit } = attackOutcome(p);
  const main = hit && p.rawDamage !== undefined ? saveDamage(p.rawDamage + p.damageMod, false, 'half', p.defense) : undefined;
  const riders = p.riders?.filter((r) => !r.critOnly || crit) ?? [];
  let damage = 0, needsConcentrationSave = false;
  // 命中和未命中擦伤共用这次扣血的结果，连击据此统计伤害并决定是否暂停。
  function deal(amount: number, damageType?: string): string {
    const change = applyDamage(c, p.target, amount, { crit, damageType, roller, globalEffects });
    damage = amount;
    needsConcentrationSave = change.concentrationDc !== undefined;
    // 倒地的 PC 被重击记两次死亡豁免失败，applyDamage 已记一次。
    if (crit && change.before === 0) {
      const victim = requireCharacter(c, p.target);
      if (victim.kind === 'pc' && !victim.conditions.includes('死亡')) change.events.push(...recordDeathFailures(c, victim.name, 1));
    }
    return hpLine(change);
  }
  const effects = { hit, crit, riders, roller, globalEffects, deal };
  const lines = recordAttack(c, p, report, main, effects);
  if (main !== undefined) applyHit(c, p, main, effects, lines);
  const mastery = settleWeaponMastery(c, p, effects);
  return { damage, needsConcentrationSave, lines, mastery };
}

/** 首次回执展示原骰，窗口关闭后的回执展示反应修正后的结果。 */
function recordAttack(
  c: Campaign, p: AttackRoll, report: AttackReport, main: number | undefined, { hit, crit, riders }: AttackEffects,
): string[] {
  if ('ledger' in report) {
    if (main === undefined) {
      pushCombatLedger(c, report.ledger, p.seq);
      return hit ? ['没有伤害表达式：传 weapon（角色卡上的武器），或用 dnd_roll 掷伤害（重击时骰子翻倍）再 dnd_apply 扣血。'] : [];
    }
    const detail = `${p.damageDetail}${report.curseNote}`;
    const extra = report.riderText ? ` + 附伤(${report.riderText})` : '';
    pushCombatLedger(c, `${report.ledger}，伤害 ${detail}${extra}`, p.seq);
    return [`伤害 ${detail}${p.defense ? `，${DEFENSE_NAMES[p.defense]} → ${main}` : ''}`];
  }
  const prefix = `${p.attacker}→${p.target} 落账：`;
  if (!hit) {
    pushCombatLedger(c, `${prefix}未命中${report.usedNote}`, p.seq);
    return [`${prefix}未命中，没有扣血。`];
  }
  if (main === undefined) return [`${prefix}命中${crit ? '（重击）' : ''}，用 dnd_roll 掷伤害再 dnd_apply 扣血。`];
  const extra = riders.length ? ` + 附伤(${riders.map((r) => r.label).join('+')})` : '';
  pushCombatLedger(c, `${prefix}受 ${main}${extra}${report.usedNote}`, p.seq);
  return [`${prefix}${p.defense ? `${DEFENSE_NAMES[p.defense]} ` : ''}受 ${main}`];
}

/** 同一击的不同伤害分开过抗性，再合并扣血，避免多记死亡豁免或先触发一次不死坚韧。 */
function applyHit(c: Campaign, p: AttackRoll, amount: number, { riders, crit, roller, deal }: AttackEffects, lines: string[]) {
  const { attacker, damageType, onHit } = p;
  let type = amount > 0 ? damageType : undefined;
  function addDamage(raw: number, { damageType, defense }: PendingRider | OnHitEffect): string {
    const added = saveDamage(raw, false, 'half', defense);
    amount += added;
    if (added > 0 && /光耀|radiant/i.test(damageType)) type = '光耀';
    return defense ? `${damageType}，${DEFENSE_NAMES[defense]} → ${added}` : damageType;
  }
  for (const r of riders) {
    const { rawDamage, detail } = riderDamage(r, crit, roller);
    const applied = addDamage(rawDamage, r);
    lines.push(`附伤「${r.label}」${detail ?? rawDamage} ${applied}`);
    if (r.oncePerTurnRule !== undefined) markOncePerTurnUsed(c, attacker, r.oncePerTurnRule);
  }
  if (onHit !== undefined && (!onHit.criticalOnly || crit)) {
    const [, resource] = requireResource(requireCharacter(c, attacker), onHit.spend);
    if (resource.current <= 0) lines.push(`${onHit.name} 未追加：${onHit.spend} 已用完，没有扣资源。`);
    else {
      const spent = useResource(c, attacker, onHit.spend);
      const extra = rollExpression(crit ? critExpression(onHit.damage) : onHit.damage, roller);
      const applied = addDamage(extra.total, onHit);
      lines.push(`${onHit.name} ${extra.detail} ${applied}；用掉「${spent.key}」，剩 ${spent.resource.current}/${spent.resource.max}`);
      // 未命名的追加以消耗法术位且造成光耀伤害来辨认至圣斩。
      const slot = parseSlotLevel(spent.key);
      const implicitSmite = onHit.name === '命中追加' && slot !== undefined && /光耀|radiant/i.test(onHit.damageType);
      lines.push(...recordSmiteBonus(c, attacker, implicitSmite ? '至圣斩' : onHit.name, slot));
    }
  }
  lines.push(deal(amount, type));
}

/** 击倒和 5R 法术反制都按目标的体质豁免结算，保留各自的效果标签。 */
export function rollConstitutionSave(
  c: Campaign, target: Character, dc: number, vsTags: string[], roller: Roller, globalEffects?: Record<string, CustomEffectDef>,
) {
  const mods = computeSaveStateMods(target, 'con', { campaign: c, globalEffects, vsTags });
  if (mods.autoFail) return { saved: false, saveDesc: `自动失败（${mods.autoFailReason ?? '状态限制'}）` };
  const dice = rollStateDice(mods.autoDice, roller);
  const roll = rollD20(checkModifier(target, 'save', 'con') + mods.flatBonus + dice.total, mods.advantage, roller);
  const summary = formatStateModSummary(mods.advReasons, mods.disadvReasons, mods.advantage, [...mods.flatBonusReasons, ...dice.details]);
  return { saved: roll.total >= dc, saveDesc: summary ? `${roll.detail} ${summary}` : roll.detail };
}

function settleWeaponMastery(c: Campaign, p: AttackRoll, { hit, roller, globalEffects, deal }: AttackEffects): string[] {
  const { mastery, damageType, defense } = p;
  if (!mastery || p.skipMastery || !is5r(c)) return [];
  const attacker = findCharacter(c, p.attacker), target = findCharacter(c, p.target);
  if (!attacker || !target) return [];
  const isOwnTurn = c.initiative === undefined || c.initiative.order[c.initiative.turn]?.name === attacker.name;
  const abMod = abilityModifier(attacker.abilities[p.masteryAbility ?? 'str']);
  const targetAlive = target.hp > 0 && !target.conditions.includes('死亡');

  if (mastery === 'graze') {
    if (hit || !targetAlive) return [];
    if (abMod <= 0) return ['【武器精通·擦伤(Graze)】攻击属性调整值 ≤ 0，未造成额外伤害。'];
    const finalDmg = saveDamage(abMod, false, 'half', defense);
    const adjustment = defense ? `（${DEFENSE_NAMES[defense]} → ${finalDmg}）` : '';
    if (!finalDmg) return [`【武器精通·擦伤(Graze)】未命中触发擦伤 ${abMod}${adjustment}，未造成伤害。`];
    const injury = deal(finalDmg, damageType);
    pushCombatLedger(c, `${attacker.name}→${target.name} 擦伤(Graze) 受 ${finalDmg}`);
    return [`【武器精通·擦伤(Graze)】未命中仍造成 ${abMod}${damageType ? ` ${damageType}` : ''}${adjustment} 伤害；${injury}`];
  }

  if (mastery === 'nick') {
    if (!isOwnTurn || hasUsedOncePerTurn(c.initiative?.turnState, attacker.name, '武器精通:迅击')) return [];
    markOncePerTurnUsed(c, attacker.name, '武器精通:迅击');
    const ts = ensureTurnState(c);
    if (ts !== undefined && ts.actor === attacker.name) ts.nickUsed = true;
    return ['【武器精通·迅击(Nick)】轻型武器额外攻击并入攻击动作、不占附赠动作（每回合 1 次，已记入回合账本）。'];
  }

  if (!hit) return [];

  if (mastery === 'cleave') {
    if (p.cleaveStrike || hasUsedOncePerTurn(c.initiative?.turnState, attacker.name, '武器精通:顺劈')) return [];
    return [`【武器精通·顺劈(Cleave)】本回合可对 ${target.name} 5 尺内且在触及内的另一名敌人发动 1 次顺劈额外攻击（传 cleave=true 自动去除正属性伤害加值；每回合 1 次）。`];
  }

  if (!targetAlive) return [];

  if (mastery === 'vex' || mastery === 'sap' || mastery === 'slow') {
    const name = WEAPON_MASTERY_LABELS[mastery], source = attacker.name;
    upsertActiveState(c, target, {
      name, source, expires: mastery === 'vex' ? 'end_of_source_turn' : 'start_of_source_turn',
      roundsLeft: mastery === 'vex' && isOwnTurn ? 2 : 1,
    }, { replaceConcentration: false, globalEffects });
    const [label, note] = {
      vex: ['Vex', `${source} 下一次对其攻击自动获优势（持续至 ${source} 下回合末）`],
      sap: ['Sap', `其下一次攻击自动具劣势（持续至 ${source} 下回合开始）`],
      slow: ['Slow', `速度 -10 尺（不叠加，持续至 ${source} 下回合开始）`],
    }[mastery];
    return [`【武器精通·${name}(${label})】${target.name} 陷入「${name}」，${note}。`];
  }

  if (mastery === 'push') {
    const size = effectiveSizeOf(target);
    if (size === 'huge' || size === 'gargantuan') {
      return [`【武器精通·推击(Push)】${target.name} 体型为${SIZE_NAMES[size]}（超过大型），无法被推击。`];
    }
    return [
      `【武器精通·推击(Push)】可将 ${target.name}（${SIZE_NAMES[size]}）沿远离 ${attacker.name} 的直线推离至多 10 尺（请核对推离方向、墙壁/障碍与地形后确认，不自动强移；执行位移可调用 dnd_position move name="${target.name}" away_from="${attacker.name}" feet=10 reaction=true）。`,
    ];
  }

  if (mastery === 'topple') {
    if (immuneToCondition(target, '倒地')) {
      return [`【武器精通·击倒(Topple)】${target.name} 免疫倒地，自动跳过。`];
    }
    if (hasCondition(target, '倒地')) {
      return [`【武器精通·击倒(Topple)】${target.name} 已处于倒地，自动跳过。`];
    }
    const dc = 8 + abMod + proficiencyBonus(attacker.level);
    const dcLabel = attacker.kind === 'monster' ? '' : `（DC ${dc}）`;
    const { saved, saveDesc } = rollConstitutionSave(c, target, dc, ['倒地', 'topple'], roller, globalEffects);
    if (!saved) {
      changeCondition(c, target.name, '倒地', true, { roller, globalEffects });
      return [`【武器精通·击倒(Topple)】${target.name} 体质豁免${dcLabel} ${saveDesc} → 失败，陷入「倒地」。`];
    }
    return [`【武器精通·击倒(Topple)】${target.name} 体质豁免${dcLabel} ${saveDesc} → 成功，未被击倒。`];
  }

  return [];
}

/** 重击：骰子数量翻倍，常数不变 */
export function critExpression(expression: string): string {
  return expression.replace(/(\d*)d(\d+)/gi, (_m, n: string, sides: string) => `${(n === '' ? 1 : Number(n)) * 2}d${sides}`);
}

/** 表达式里一共有几颗骰子（常数不算） */
export function diceCount(expression: string): number {
  let n = 0;
  for (const m of expression.matchAll(/(\d*)d\d+/gi)) n += m[1] === '' ? 1 : Number(m[1]);
  return n;
}

/**
 * 巨武器战斗：只对前 weaponDice 颗骰（武器本身的伤害骰，表达式里排在最前）掷出 1、2 时重投一次，
 * 必须用新点数。偷袭、神恩之类附加骰不重投。明细里只显示最终点数，重投记在 rerolls 里另报。
 */
export function greatWeaponRoller(roller: Roller, weaponDice: number): { roller: Roller; rerolls: string[] } {
  const rerolls: string[] = [];
  let i = 0;
  return {
    rerolls,
    roller: (sides) => {
      const first = roller(sides);
      if (i++ >= weaponDice || first > 2) return first;
      const second = roller(sides);
      rerolls.push(`${first}→${second}`);
      return second;
    },
  };
}

/**
 * 5R 巨武器战斗：只对前 weaponDice 颗骰（武器主伤害骰）掷出 1 或 2 时直接视为 3（不重投）。
 */
export function greatWeaponFloorRoller(roller: Roller, weaponDice: number): { roller: Roller; replaced: string[] } {
  const replaced: string[] = [];
  let i = 0;
  return {
    replaced,
    roller: (sides) => {
      const first = roller(sides);
      if (i++ >= weaponDice || first > 2) return first;
      replaced.push(`${first}→3`);
      return 3;
    },
  };
}

/**
 * 各组工具共用的会话上下文：按调用找到团、落盘、编号骰子、核对发言人，以及统一的 register。
 * tools 服务不可用时返回 undefined。
 */
export function createToolKit(ctx: Context, deps: DndToolDeps) {
  const tools = ctx.get('tools') as ToolsRegistryLike | undefined;
  if (!tools?.register) {
    deps.logger.warn('im-qqbot: tools 服务不可用，跑团工具未注册');
    return;
  }
  const { service, manager } = deps;

  const recordOf = (exec: Exec, options?: { allowConsultRead?: boolean }): SessionRecord => {
    const record = exec.agent !== undefined ? manager.findByAgent(exec.agent as DshAgent) : undefined;
    if (record === undefined) throw new Error('跑团工具只能在 QQ 会话里用');
    const combat = manager.combatAgents?.current(record.sessionKey);
    if (combat !== undefined && combat.agent !== record.agent) {
      if (options?.allowConsultRead === true && manager.combatAgents?.isConsulting?.(record.sessionKey, record.agent) === true) {
        return record;
      }
      throw new Error('当前战斗由战斗代理主持，请等待它交回；主 DM 不能同时操作团档');
    }
    return record;
  };

  /**
   * 读写当前会话的团；fn 抛错时不落盘。
   * 每次改动后统一跑一遍 afterChange（任务达成、里程碑…），有提示就接在文字结果后面。
   */
  const mutate = <T>(exec: Exec, fn: (c: Campaign, adventure: Adventure) => T, options: { allowPaused?: boolean } = {}): T => {
    const key = recordOf(exec).sessionKey;
    const { adventure } = (options.allowPaused ? service.active(key) ?? service.saved(key) : undefined) ?? service.require(key);
    const out = service.store.update(key, (c) => {
      seedChronicle(c, adventure);
      const before = markChronicle(c);
      const wasRehearsal = c.initiative?.rehearsal === true;
      const scene = captureScene(c, adventure);
      const result = fn(c, adventure);
      const isRehearsal = wasRehearsal || c.initiative?.rehearsal === true;
      // 停团写卡只记人物变化；演练/梦境战斗不触发真实剧情条件，也不把演练阵亡/击杀写进永久账本。
      const story = c.active && !isRehearsal
        ? [...commitScene(c, adventure, exec, scene), ...afterChange(c, adventure)] : [];
      for (const line of story) pushLog(c, line);
      if (!isRehearsal) recordChanges(before, c, adventure);
      return (story.length > 0 && typeof result === 'string' ? `${result}\n【剧情】${story.join('；')}` : result) as T;
    }, () => `${exec.label ?? ''}${(exec.rolls ?? []).map((n) => ` #R${n}`).join('')}`, options);
    service.recordAgentToolSync?.(key);
    return out;
  };

  /** 新的一骰：编号记到这次调用上，结果里给模型看 */
  const rollId = (c: Campaign, exec: Exec): number => {
    const id = nextRollId(c);
    exec.rolls?.push(id);
    return id;
  };

  const sendersOf = (exec: Exec): string[] => recentSenderIds(recordOf(exec), SENDER_WINDOW_MS);

  /** 模型写的成员编号（U3）→ openid；未知编号直接报错，不能原样当 openid 存进角色卡或拿去校验 */
  const memberId = (exec: Exec, value: unknown, param: string): string | undefined => {
    const raw = str(value);
    if (raw === undefined || deps.members === undefined) return raw;
    const openid = deps.members.toOpenid(recordOf(exec), raw);
    if (openid === undefined) {
      throw new Error(`不认识的成员编号「${raw}」：${param} 填那位玩家消息标签里的编号，例如「[阿乙 #U3]」就填 U3。`);
    }
    return openid;
  };
  const whoOf = (exec: Exec) => (openid: string): string => {
    const alias = deps.members?.display(recordOf(exec, { allowConsultRead: true }), openid);
    return alias === undefined ? openid : `#${alias}`;
  };

  /** 注册过的工具名：按会话隐藏工具时要整份名单（见 tool-scope.ts） */
  const names: string[] = [];

  const register = (
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    run: (args: Record<string, unknown>, exec: Exec) => Promise<string> | string,
  ): void => {
    names.push(name);
    tools.register({
      name,
      description,
      parameters: { type: 'object', properties, required, additionalProperties: false },
      output: TEXT_OUTPUT,
      async execute(args: unknown, exec: Exec): Promise<{ text: string }> {
        const input = (args ?? {}) as Record<string, unknown>;
        // 快照标签：undo 列表里让模型认得出是哪一步
        const brief = Object.entries(input)
          .filter(([k]) => !['declared_by', 'reaction', 'dm_override'].includes(k))
          .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
          .join(' ')
          .slice(0, 120);
        const call: Exec = { ...exec, concludeTurn: exec.concludeTurn?.bind(exec), label: `${name} ${brief}`, rolls: [] };
        const text = await run(input, call);
        if (!call.board || call.handoutAttempted) return { text };
        return { text: await flushBoard(deps, recordOf(call), call.board, text) };
      },
    });
  };

  return { deps, service, manager, recordOf, mutate, rollId, sendersOf, memberId, whoOf, register, names };
}

export type ToolKit = NonNullable<ReturnType<typeof createToolKit>>;
