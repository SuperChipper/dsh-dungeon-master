/**
 * dnd_* 工具共用的部分：参数解析、结果文字、SRD 查询，以及每个工具都要用的会话上下文（createToolKit）。
 *
 * 工具结果只给模型看（showToolResults 对 dnd_* 永远不展示），DM 机密留在这里，
 * 由模型决定哪些说给玩家。团按会话 key 区分：每个群一份。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { DshAgent,SessionManager,SessionRecord } from '../../session/index.ts';
import { recentSenderIds } from '../../session/session-manager.ts';
import type { Logger } from '../../types.ts';
import { ATTITUDES,type Adventure,type Attitude,type Npc,QUEST_STATUSES,type QuestStatus,type Site,findNpc,findQuest,findSite,roomGraph } from '../adventure.ts';
import { type ExcludedEntityMeta, adaptationSummaryLines, findExcludedEntity, resolveEntityAlias } from '../adaptation.ts';
import { factionSummaryLines, findFaction, formatFaction } from '../factions.ts';
import { type Advantage,type Roller,rollD20,rollExpression } from '../dice.ts';
import {
type Campaign,
type Character,
type CharacterInput,
type DndRuleset,
type ReactionDef,type HpChange,
type PendingAttack,
type PendingRider,
type OnHitEffect,
type PendingCheck,
type PendingD20,
type ReactorOption,
type WeaponMastery,
DEFAULT_RULESET,
UNDEAD_FORTITUDE,
WEAPON_MASTERY_LABELS,
activateShield,applyDamage,applyEffectConditions,armorClass,assertDeclaredByOwner,attackModifier,changeCondition,changeInventory,checkAllAirborneCrashes,checkModifier,clearPendingRoll,companionStatusTag,delegationTag,describePending,findCharacter,hasActiveShield,initBonusOf,
findWeapon,is5r,isAbsent,isBloodied,isDmDelegated,isOut,inInitiative,isSurprised,
isRangedWeapon,
isTwoHandedWeapon,outsideRooms,nextRollId,parseWeaponMastery,pushCombatLedger,pushLog,
recordDeathFailures,resourceTag,reactionBlocked,
requireCharacter,
requireResource,
requireInitiative,resolveFightRoom,restoreReaction,restoreResource,roomOf,rulesetOf,setPendingRoll,spawnEncounter,
spendReaction,
spawnMonsters,upsertCharacter,
useResource,
usesGreatWeaponFighting,
weaponAttackModifier,
type Weapon,
weaponDamage
} from '../campaign.ts';
import {
formatEntry,
formatSummaryHit,
markChronicle,
openEntries,
recentEntries,
recordChanges,
searchEntries,
searchSummaries,
seedChronicle
} from '../chronicle.ts';
import type { DndService } from '../dnd-service.ts';
import { exitsOf,findRoom,resolveRoom } from '../dungeon.ts';
import {
type NpcState,
afterChange,
beginAdventure,
fireTrigger,
leadsCard,
learnLead,
npcAlive,
npcBrief,
npcCard,
npcCharacter,
npcCharacterInput,
npcRoom,questCard,
revealFact,
roomBrief,
roomCard,
setChapter,
setFlag,
setQuestStatus,siteCard,
updateNpc
} from '../story.ts';
import { ABILITIES,ABILITY_NAMES,type Ability,type Skill,SKILLS,abilityModifier,parseAbility,parseSkill,proficiencyBonus,skillLabel } from '../rules.ts';
import { SIZE_NAMES, effectiveSizeOf, effectiveSpanOf, parseCreatureSize, sizeLabel } from '../size.ts';
import {
  type SrdEntry,
  type SrdKind,
  type SrdLookupOptions,
  candidatesText,
  lookupSrdForRuleset,
  resolveSrdQuery,
  srdMonsterInputFromResult,
  zhTable,
} from '../srd-lookup.ts';
import { type AbilityActionKind,type CardEntryKind,type SpellInput,type UrlCheck,spellLine } from '../spell-links.ts';
import {
  type CollectedRider,
  breakConcentration,
  computeDefenseStateMod,
  computeSaveStateMods,
  effectiveMaxHp,
  ensureTurnState,
  externalConcentrationTags,
  formatCharacterStates,
  formatStateModSummary,
  hasCondition,
  hasUsedOncePerTurn,
  immuneToCondition,
  isDefaultConcentrationState,
  markOncePerTurnUsed,
  normalizeCondition,
  recordTurnSpellCast,
  assertTurnActionAllowed,
  prepareOngoingEffect,
  turnLedgerLine,
  upsertActiveState,
} from '../conditions.ts';
import { resolveEffectDef, type CustomEffectDef } from '../custom-effects.ts';
import {
  type FormationInput,
  type Placement,
  type SideFormationSpec,
  canReact,
  mapOf,
  parseFormationRank,
  turnPositionNote,
  upsertBattleZone,
} from '../battlefield.ts';
import { areaName,terrainLine } from '../terrain.ts';
import { formatZoneSummary } from '../zones.ts';
import {
assertReactionAuthorized,assertWindowClosed,
availableSpellSlots,
consumesReaction,
declineReaction,eligibleSpellReactors,findReactor,
holdNotice,hostileSpellcasterHints,isAbsorbElementsReaction,isCounterspellReaction,isDamagedReaction,isShieldReaction,isSpellcasterCharacter,pendingHit,
manualReactors,mergeReactors,
minReactionSpellSlot,
parseSlotLevel,
pendingState,
reactionsOf,
refreshReactors,
requirePending,
rollPassed,
sameReactionName,
unlockDamagedReactors,
waitingOn
} from '../pending-attack.ts';
import {
DEFENSE_NAMES,
type RolledSave,
type SaveOutcome,
type SaveTarget,
applySaveEffect,rollSaveEffect,
saveDamage,parseDefense
} from '../save-effect.ts';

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
export type Exec = { agent?: unknown; label?: string; rolls?: number[]; signal?: AbortSignal; concludeTurn?(): void };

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

export function parseReactions(value: unknown): ReactionDef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((raw) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const name = typeof o.name === 'string' ? o.name.trim() : '';
    if (name.length === 0) throw new Error('reactions 每一项要有 name');
    const def: ReactionDef = { name };
    if (o.when === 'foe_attacks' || o.when === 'attacked' || o.when === 'attacking' || o.when === 'damaged' || o.when === 'enemy_crit' || o.when === 'foe_casts') def.when = o.when;
    if (typeof o.resource === 'string' && o.resource.trim().length > 0) def.resource = o.resource.trim();
    if (typeof o.cost === 'number' && Number.isFinite(o.cost) && o.cost > 0) def.cost = Math.trunc(o.cost);
    if (typeof o.range === 'number' && Number.isFinite(o.range) && o.range > 0) def.range = Math.trunc(o.range);
    if (o.counter === true) def.counter = true;
    if (o.enter === true) def.enter = true;
    return def;
  });
}

/** 「-1d6」「+10」「5」：工具掷骰，正负号决定加还是减 */
export function signedRoll(expression: string, roller: Roller): { total: number; detail: string } {
  const m = /^\s*([+-]?)\s*(.+)$/.exec(expression);
  if (m === null) throw new Error(`看不懂修正值「${expression}」，写成 -1d6 或 +10`);
  const result = rollExpression(m[2]!, roller);
  return { total: m[1] === '-' ? -result.total : result.total, detail: `${m[1] === '-' ? '-' : '+'}${result.detail}` };
}

/** 这次攻击的伤害表达式；既没武器也没给 damage 时是 undefined */
export function attackExpression(
  ch: Character,
  weapon: Weapon | undefined,
  extra: string | undefined,
  options: { omitPositiveAbilityMod?: boolean } = {},
): string | undefined {
  const clean = extra?.trim().replace(/^\+/, '');
  if (weapon !== undefined) {
    const suffix = clean !== undefined && clean !== '' ? `${clean.startsWith('-') ? '' : '+'}${clean}` : '';
    return `${weaponDamage(ch, weapon, options)}${suffix}`;
  }
  return (clean !== undefined && clean !== '' ? clean : undefined) ?? ch.damage;
}

export function rollAttackDamage(
  ch: Character,
  weapon: Weapon | undefined,
  expression: string,
  crit: boolean,
  roller: Roller,
  ruleset: DndRuleset = DEFAULT_RULESET,
): { total: number; detail: string } {
  const useGwf = usesGreatWeaponFighting(ch, weapon);
  if (useGwf && ruleset === '5r') {
    const gwf5r = greatWeaponFloorRoller(roller, diceCount(crit ? critExpression(weapon!.damage) : weapon!.damage));
    const dmg = rollExpression(crit ? critExpression(expression) : expression, gwf5r.roller);
    const note = gwf5r.replaced.length > 0 ? `（5R 巨武器战斗 1/2 算 3：${gwf5r.replaced.join('、')}）` : '';
    return { total: dmg.total, detail: `${dmg.detail}${note}` };
  }
  const gwf = useGwf
    ? greatWeaponRoller(roller, diceCount(crit ? critExpression(weapon!.damage) : weapon!.damage))
    : undefined;
  const dmg = rollExpression(crit ? critExpression(expression) : expression, gwf?.roller ?? roller);
  const rerolled = gwf !== undefined && gwf.rerolls.length > 0 ? `（巨武器战斗重投：${gwf.rerolls.join('、')}）` : '';
  return { total: dmg.total, detail: `${dmg.detail}${rerolled}` };
}

/** 把攻击伤害记到目标身上；倒地的 PC 被重击记两次死亡豁免失败（applyDamage 已记一次） */
export function applyAttackDamage(
  c: Campaign,
  targetName: string,
  amount: number,
  crit: boolean,
  damageType: string | undefined,
  roller: Roller,
  globalEffects?: Record<string, CustomEffectDef>,
): HpChange {
  const change = applyDamage(c, targetName, amount, { crit, damageType, roller, globalEffects });
  const target = requireCharacter(c, targetName);
  if (crit && change.before === 0 && target.kind === 'pc' && !target.conditions.includes('死亡')) {
    change.events.push(...recordDeathFailures(c, target.name, 1));
  }
  return change;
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

/** 将自动收集的命中附伤掷骰并计算各自独立抗性 */
export function rollCollectedRiders(
  c: Campaign,
  target: Character,
  riders: readonly CollectedRider[],
  crit: boolean,
  roller: Roller,
  ignoreStateMods = false,
  globalEffects?: Record<string, CustomEffectDef>,
): PendingRider[] {
  const out: PendingRider[] = [];
  for (const r of riders) {
    if (r.critOnly === true && !crit) continue;
    const expr = !r.critOnly && crit ? critExpression(r.expression) : r.expression;
    const rolled = rollExpression(expr, roller);
    const defMod = ignoreStateMods
      ? { defense: undefined }
      : computeDefenseStateMod(target, r.damageType, undefined, c, globalEffects);
    out.push({
      label: r.label,
      expression: r.expression,
      rawDamage: rolled.total,
      detail: rolled.detail,
      damageType: r.damageType,
      ...(defMod.defense !== undefined ? { defense: defMod.defense } : {}),
      ...(r.oncePerTurnRule !== undefined ? { oncePerTurnRule: r.oncePerTurnRule } : {}),
      ...(r.critOnly === true ? { critOnly: true } : {}),
    });
  }
  return out;
}

/** 同一击的不同伤害分开过抗性，再合并扣血，避免多记死亡豁免或先触发一次不死坚韧。 */
export function settleAttackDamage(
  c: Campaign,
  attacker: string,
  target: string,
  raw: number,
  crit: boolean,
  damageType: string | undefined,
  defense: PendingAttack['defense'],
  onHit: OnHitEffect | undefined,
  roller: Roller,
  riders: readonly PendingRider[] = [],
  globalEffects?: Record<string, CustomEffectDef>,
): { lines: string[]; damage: number; needsConcentrationSave: boolean } {
  let amount = saveDamage(raw, false, 'half', defense);
  let type = amount > 0 ? damageType : undefined;
  const lines: string[] = [];
  for (const r of riders) {
    if (r.critOnly === true && !crit) continue;
    let rRaw = r.rawDamage;
    let rDetail = r.detail;
    if (rRaw === undefined) {
      const rolled = rollExpression(!r.critOnly && crit ? critExpression(r.expression) : r.expression, roller);
      rRaw = rolled.total;
      rDetail = rolled.detail;
    }
    const added = saveDamage(rRaw, false, 'half', r.defense);
    amount += added;
    if (added > 0 && /光耀|radiant/i.test(r.damageType)) type = '光耀';
    lines.push(`附伤「${r.label}」${rDetail ?? rRaw} ${r.damageType}${r.defense !== undefined ? `，${DEFENSE_NAMES[r.defense]} → ${added}` : ''}`);
    if (r.oncePerTurnRule !== undefined) {
      markOncePerTurnUsed(c, attacker, r.oncePerTurnRule);
    }
  }
  if (onHit !== undefined && (!onHit.criticalOnly || crit)) {
    const [, resource] = requireResource(requireCharacter(c, attacker), onHit.spend);
    if (resource.current <= 0) lines.push(`${onHit.name} 未追加：${onHit.spend} 已用完，没有扣资源。`);
    else {
      const spent = useResource(c, attacker, onHit.spend);
      const extra = rollExpression(crit ? critExpression(onHit.damage) : onHit.damage, roller);
      const added = saveDamage(extra.total, false, 'half', onHit.defense);
      amount += added;
      if (added > 0 && /光耀|radiant/i.test(onHit.damageType)) type = '光耀';
      lines.push(`${onHit.name} ${extra.detail} ${onHit.damageType}${onHit.defense !== undefined ? `，${DEFENSE_NAMES[onHit.defense]} → ${added}` : ''}；用掉「${spent.key}」，剩 ${spent.resource.current}/${spent.resource.max}`);
      // 5R 至圣斩：计入附赠动作与每回合 1 法术位软警告（兼容省略 name 默认「命中追加」且消耗法术位+光耀伤的调用）
      if (is5r(c)) {
        const smiteSlot = parseSlotLevel(spent.key);
        const is5rSmite = /至圣斩|神圣斩击|smite/i.test(onHit.name)
          || (onHit.name === '命中追加' && smiteSlot !== undefined && /光耀|radiant/i.test(onHit.damageType));
        if (is5rSmite) {
          const labelName = onHit.name === '命中追加' ? '至圣斩' : onHit.name;
          const ts = ensureTurnState(c);
          if (ts !== undefined && ts.actor === attacker) {
            if (ts.bonusUsed !== undefined) {
              lines.push(`【动作经济提醒】${attacker} 本回合此前已使用过附赠动作（${ts.bonusUsed}），5R「${labelName}」需消耗附赠动作`);
            } else {
              ts.bonusUsed = labelName;
            }
            if (smiteSlot !== undefined) {
              const smiteWarn = recordTurnSpellCast(ts, attacker, labelName, smiteSlot, 'bonus', { ruleset: '5r', spentSlot: true });
              if (smiteWarn !== undefined) lines.push(smiteWarn);
            }
          }
        }
      }
    }
  }
  const change = applyAttackDamage(c, target, amount, crit, type, roller, globalEffects);
  lines.push(hpLine(change));
  return { lines, damage: amount, needsConcentrationSave: change.concentrationDc !== undefined };
}

export interface SettleWeaponMasteryOptions {
  attacker: Character;
  target: Character;
  mastery: WeaponMastery | undefined;
  ability: Ability | undefined;
  hit: boolean;
  damageType?: string;
  explicitDefense?: PendingAttack['defense'];
  skipMastery?: boolean;
  cleaveStrike?: boolean;
  ignoreStateMods?: boolean;
  roller: Roller;
  globalEffects?: Record<string, CustomEffectDef>;
}

/**
 * 5R 武器精通 8 词条最终落账结算（含待结算反应窗口时一律在最终 settle 后按最终命中/未命中调用，5e 团自动忽略）。
 */
export function settleWeaponMastery(c: Campaign, opts: SettleWeaponMasteryOptions): string[] {
  if (!is5r(c) || opts.mastery === undefined || opts.skipMastery === true) return [];
  const { attacker, target, mastery, ability, hit, roller, globalEffects } = opts;
  const isOwnTurn = c.initiative === undefined || c.initiative.order[c.initiative.turn]?.name === attacker.name;
  const ab: Ability = ability ?? 'str';
  const abMod = abilityModifier(attacker.abilities[ab]);
  const targetAlive = target.hp > 0 && !target.conditions.includes('死亡');

  if (mastery === 'graze') {
    if (hit || !targetAlive) return [];
    const rawGraze = Math.max(0, abMod);
    if (rawGraze <= 0) {
      return ['【武器精通·擦伤(Graze)】攻击属性调整值 ≤ 0，未造成额外伤害。'];
    }
    const defMod = opts.ignoreStateMods === true
      ? { defense: opts.explicitDefense }
      : computeDefenseStateMod(target, opts.damageType, opts.explicitDefense, c, globalEffects);
    const finalDmg = saveDamage(rawGraze, false, 'half', defMod.defense);
    if (finalDmg <= 0) {
      return [`【武器精通·擦伤(Graze)】未命中触发擦伤 ${rawGraze}${defMod.defense !== undefined ? `（${DEFENSE_NAMES[defMod.defense]} → 0）` : ''}，未造成伤害。`];
    }
    const change = applyDamage(c, target.name, finalDmg, { damageType: opts.damageType, roller, globalEffects });
    pushCombatLedger(c, `${attacker.name}→${target.name} 擦伤(Graze) 受 ${finalDmg}`);
    return [
      `【武器精通·擦伤(Graze)】未命中仍造成 ${rawGraze}${opts.damageType ? ` ${opts.damageType}` : ''}${defMod.defense !== undefined ? `（${DEFENSE_NAMES[defMod.defense]} → ${finalDmg}）` : ''} 伤害；${hpLine(change)}`,
    ];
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
    if (opts.cleaveStrike === true || hasUsedOncePerTurn(c.initiative?.turnState, attacker.name, '武器精通:顺劈')) return [];
    return [`【武器精通·顺劈(Cleave)】本回合可对 ${target.name} 5 尺内且在触及内的另一名敌人发动 1 次顺劈额外攻击（传 cleave=true 自动去除正属性伤害加值；每回合 1 次）。`];
  }

  if (!targetAlive) return [];

  if (mastery === 'vex') {
    upsertActiveState(
      c,
      target,
      { name: '扰敌', source: attacker.name, expires: 'end_of_source_turn', roundsLeft: isOwnTurn ? 2 : 1 },
      { replaceConcentration: false, globalEffects },
    );
    return [`【武器精通·扰敌(Vex)】${target.name} 陷入「扰敌」，${attacker.name} 下一次对其攻击自动获优势（持续至 ${attacker.name} 下回合末）。`];
  }

  if (mastery === 'sap') {
    upsertActiveState(
      c,
      target,
      { name: '削弱', source: attacker.name, expires: 'start_of_source_turn', roundsLeft: 1 },
      { replaceConcentration: false, globalEffects },
    );
    return [`【武器精通·削弱(Sap)】${target.name} 陷入「削弱」，其下一次攻击自动具劣势（持续至 ${attacker.name} 下回合开始）。`];
  }

  if (mastery === 'slow') {
    upsertActiveState(
      c,
      target,
      { name: '缓速', source: attacker.name, expires: 'start_of_source_turn', roundsLeft: 1 },
      { replaceConcentration: false, globalEffects },
    );
    return [`【武器精通·缓速(Slow)】${target.name} 陷入「缓速」，速度 -10 尺（不叠加，持续至 ${attacker.name} 下回合开始）。`];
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
    const saveMods = computeSaveStateMods(target, 'con', {
      campaign: c,
      globalEffects,
      vsTags: ['倒地', 'topple'],
    });
    let saved = false;
    let saveDesc = '';
    if (saveMods.autoFail) {
      saved = false;
      saveDesc = `自动失败（${saveMods.autoFailReason ?? '状态限制'}）`;
    } else {
      let autoDiceTotal = 0;
      const autoDiceDetails: string[] = [];
      for (const expr of saveMods.autoDice) {
        const m = /^([+-])(.+)$/.exec(expr)!;
        const r = rollExpression(m[2]!, roller);
        autoDiceTotal += m[1] === '-' ? -r.total : r.total;
        autoDiceDetails.push(`${m[1]}${r.detail}`);
      }
      const mod = checkModifier(target, 'save', 'con') + saveMods.flatBonus + autoDiceTotal;
      const roll = rollD20(mod, saveMods.advantage, roller);
      saved = roll.total >= dc;
      const summary = formatStateModSummary(
        saveMods.advReasons,
        saveMods.disadvReasons,
        saveMods.advantage,
        [...saveMods.flatBonusReasons, ...autoDiceDetails],
      );
      saveDesc = `${roll.detail}${summary !== undefined ? ` ${summary}` : ''}`;
    }
    if (!saved) {
      changeCondition(c, target.name, '倒地', true, { roller, globalEffects });
      return [`【武器精通·击倒(Topple)】${target.name} 体质豁免${dcLabel} ${saveDesc} → 失败，陷入「倒地」。`];
    }
    return [`【武器精通·击倒(Topple)】${target.name} 体质豁免${dcLabel} ${saveDesc} → 成功，未被击倒。`];
  }

  return [];
}

function parseSideFormationSpec(raw: unknown, label: string): SideFormationSpec {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} 必须是对象，包含 front / mid / back 数组`);
  }
  const o = raw as Record<string, unknown>;
  const entry = str(o.entry ?? o.near ?? o.at);
  const x = int(o.x);
  const y = int(o.y);
  const front = strList(o.front);
  const mid = strList(o.mid ?? o.middle);
  const back = strList(o.back ?? o.rear);
  const spacing = o.spacing;
  if (spacing !== undefined && spacing !== 'compact' && spacing !== 'normal' && spacing !== 'spread') {
    throw new Error(`${label}.spacing 只能是 compact / normal / spread`);
  }
  return {
    ...(entry !== undefined ? { entry } : {}),
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    ...(front !== undefined ? { front } : {}),
    ...(mid !== undefined ? { mid } : {}),
    ...(back !== undefined ? { back } : {}),
    ...(spacing !== undefined ? { spacing } : {}),
  };
}

export function parseFormationInput(value: unknown): FormationInput | undefined {
  if (value === undefined) return undefined;
  const base = parseSideFormationSpec(value, 'formation');
  const o = value as Record<string, unknown>;
  const autoRest = o.auto_rest === true || o.autoRest === true;
  const enemies = o.enemies !== undefined ? parseSideFormationSpec(o.enemies, 'formation.enemies') : undefined;
  return {
    ...base,
    ...(autoRest ? { autoRest: true } : {}),
    ...(enemies !== undefined ? { enemies } : {}),
  };
}

export function parsePlacements(value: unknown, allowOmit = false): Placement[] {
  if (value === undefined && allowOmit) return [];
  if (!Array.isArray(value)) throw new Error('dnd_position: set 要给 placements 数组或 formation 阵型');
  return value.map((raw) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const name = typeof o.name === 'string' ? o.name.trim() : '';
    if (name.length === 0) throw new Error('placements 每一项要有 name');
    const near = typeof o.near === 'string' && o.near.trim().length > 0 ? o.near.trim() : undefined;
    const mount = typeof o.mount === 'string' && o.mount.trim().length > 0 ? o.mount.trim() : undefined;
    const rank = o.rank === undefined ? undefined : parseFormationRank(o.rank);
    if (o.rank !== undefined && rank === undefined) {
      throw new Error(`${name} 的 rank 只能是 front / mid / back（或 前排 / 中排 / 后排）`);
    }
    if (o.x === undefined && o.y === undefined && near === undefined && rank === undefined && mount === undefined) {
      throw new Error(`${name} 要给 x/y、near、mount，或 rank（front/mid/back 按阵型自动摆位）`);
    }
    return {
      name,
      ...(o.x !== undefined ? { x: o.x as number } : {}),
      ...(o.y !== undefined ? { y: o.y as number } : {}),
      ...(o.z !== undefined ? { z: o.z as number } : {}),
      ...(near !== undefined ? { near } : {}),
      ...(mount !== undefined ? { mount } : {}),
      ...(rank !== undefined ? { rank } : {}),
      ...(o.mark === true ? { mark: true } : {}),
    };
  });
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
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
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim());
}

/** 开战时的先攻加值表 {角色名: 骰子表达式}；数字也收，转成常数表达式 */
export function initiativeBonusArg(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [rawName, rawExpr] of Object.entries(value as Record<string, unknown>)) {
    const name = rawName.trim();
    const expr = typeof rawExpr === 'number' ? String(rawExpr) : (typeof rawExpr === 'string' ? rawExpr.trim() : '');
    if (name.length > 0 && expr.length > 0) out[name] = expr;
  }
  return out;
}

export function advantageOf(value: unknown): Advantage {
  return value === 'advantage' || value === 'disadvantage' ? value : 'none';
}

/** 新建卡的名字含着一个还活着、还没上场的模组 NPC 的名字或别名（两个字以上） */
/**
 * 死了的也要拦：11-08 存档把内兹纳记成已死，DM 想让他出场时 fight=true 报「已经死了」，
 * 就用 create 现建了一张没挂 npcId 的卡，数值也是现编的（多了一发模组里没有的火球）。
 */
export function moduleNpcNamed(c: Campaign, adventure: Adventure, name: string): Npc | undefined {
  const bare = name.replace(/\d+$/, '');
  return adventure.npcs.find((npc) => {
    if (npcCharacter(c, npc.id) !== undefined) return false;
    const names = [npc.name, ...(npc.aliases ?? [])].filter((n) => n.length >= 2);
    // 死了的只拦同名：「黑蜘蛛的替身」这种冒名的生物要能建
    return npcAlive(c, npc.id) ? names.some((n) => bare.includes(n)) : names.includes(bare);
  });
}

/** 存档记他死了、桌上又说他活着时该怎么办 */
export function reviveHint(npc: Npc): string {
  return `存档记 ${npc.name} 已死。本桌裁定他其实没死，就先 dnd_story npc ${npc.id} alive=true，再 fight=true 或 join=true（数据照模组，要加强用 hp 和 dnd_character update）。`;
}

export function readChronicle(c: Campaign, action: 'search' | 'list', query: string | undefined): string {
  if (action === 'search') {
    if (query === undefined) throw new Error('dnd_chronicle search 要给 query');
    const found = searchEntries(c, query);
    const summaryHits = searchSummaries(c, query);
    const lines = [
      ...found.map(formatEntry),
      ...summaryHits.map(formatSummaryHit),
    ];
    return lines.length > 0
      ? lines.join('\n')
      // 账本与进度都有记录边界，查不到不等于没发生：别让模型据此否认玩家
      : `账本与进度存档里都没搜到「${query}」。没记录不等于没发生，换个词再搜，或问玩家。`;
  }
  const open = openEntries(c);
  const recent = recentEntries(c, 15).filter((e) => e.open !== true);
  return [
    `未了结（${open.length}）：${open.length > 0 ? `\n${open.map(formatEntry).join('\n')}` : '无'}`,
    `最近：${recent.length > 0 ? `\n${recent.map(formatEntry).join('\n')}` : '无'}`,
  ].join('\n');
}

/** 刷出来的怪：只留打法要点，HP/AC 不给（见 SECRET_NOTE） */
export function spawnLine(m: { name: string; notes?: string | undefined }): string {
  return `${m.name}${m.notes ? `（${m.notes}）` : ''}`;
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

export function weaponTags(w: Weapon): string {
  const tags = [
    w.magic ? `+${w.magic} 魔法` : '',
    w.proficient === false ? '不熟练' : '',
    isRangedWeapon(w) ? '远程' : '',
    isTwoHandedWeapon(w) ? '双手持' : '',
    w.mastery !== undefined ? `精通:${WEAPON_MASTERY_LABELS[w.mastery]}` : '',
  ].filter(Boolean);
  return tags.length > 0 ? `［${tags.join('，')}］` : '';
}

/** 战斗中附加在工具结果尾部的单行权威回合账本 */
export function combatLedgerSuffix(c: Campaign): string {
  const line = turnLedgerLine(c, { armorClass, canReact, reactionBlocked });
  return line === undefined ? '' : `\n${line}`;
}

/** who：把角色卡上绑定的 openid 换成给模型看的成员编号 */
export function sheet(ch: Character, who: (openid: string) => string = (id) => id, campaign?: Campaign): string {
  const abilities = ABILITIES.map((a) => `${ABILITY_NAMES[a]}${ch.abilities[a]}`).join(' ');
  const effMax = effectiveMaxHp(ch, campaign);
  const bloodiedTag = isBloodied(ch, campaign) ? ' [重伤（Bloodied）]' : '';
  const delTag = delegationTag(ch);
  const compTag = companionStatusTag(ch);
  const effSize = effectiveSizeOf(ch);
  const effSpan = effectiveSpanOf(ch);
  const sizePart = effSize !== 'medium' || ch.size !== undefined ? `  体型 ${sizeLabel(effSize, effSpan)}` : '';
  const reachPart = ch.reach !== undefined && ch.reach > 5 ? `  触及 ${ch.reach}尺` : '';
  const lines = [
    `${ch.name}${ch.player ? `〈${ch.player}${ch.playerId ? ` ${who(ch.playerId)}` : ''}〉` : ''}｜${ch.kind === 'pc' ? 'PC' : (ch.kind === 'npc' ? 'NPC' : '怪物')}${ch.className ? ` ${ch.className}` : ''} ${ch.level} 级${delTag ? `［${delTag}］` : ''}${compTag ? `［${compTag}］` : ''}${isAbsent(ch) ? '［暂离队伍］' : ''}`,
    `HP ${ch.hp}/${ch.maxHp}${effMax < ch.maxHp ? `（力竭有效上限 ${effMax}）` : ''}${bloodiedTag}${ch.tempHp > 0 ? ` +${ch.tempHp}` : ''}  AC ${armorClass(campaign, ch)}${hasActiveShield(campaign, ch) ? `（基础 ${ch.ac}；护盾术 +5，到自己下回合开始）` : ''}${ch.speed !== undefined ? `  速度 ${ch.speed}` : ''}${ch.flySpeed !== undefined ? `  飞行 ${ch.flySpeed}${ch.hover ? '(悬浮)' : ''}` : ''}${sizePart}${reachPart}`,
    abilities,
    `固定先攻 ${initBonusOf(ch) >= 0 ? '+' : ''}${initBonusOf(ch)}${ch.initBonus === undefined ? '（敏捷；备注中的额外被动不会自动计入）' : '（角色卡总加值，开战时不要重复添加）'}`,
  ];
  if (ch.skills.length > 0) lines.push(`熟练技能：${ch.skills.map(skillLabel).join('、')}`);
  if ((ch.expertise?.length ?? 0) > 0) lines.push(`专精：${ch.expertise!.map(skillLabel).join('、')}`);
  if (ch.saves.length > 0) lines.push(`熟练豁免：${ch.saves.map((a) => ABILITY_NAMES[a]).join('、')}`);
  if (ch.attackBonus !== undefined || ch.damage !== undefined) lines.push(`攻击 +${attackModifier(ch)} 伤害 ${ch.damage ?? '?'}`);
  for (const w of ch.weapons ?? []) {
    const hit = weaponAttackModifier(ch, w);
    const riderSuffix = w.riders?.length ? ` + 附伤[${w.riders.map((r) => `${r.damage} ${r.damageType}`).join(' + ')}]` : '';
    lines.push(`武器 ${w.name}${weaponTags(w)}：命中 ${hit >= 0 ? '+' : ''}${hit}，伤害 ${weaponDamage(ch, w)}${riderSuffix}${w.notes ? `（${w.notes}）` : ''}`);
  }
  if ((ch.reactions?.length ?? 0) > 0) lines.push(`反应：${ch.reactions!.map((r) => r.name).join('、')}`);
  if ((ch.spells?.length ?? 0) > 0) lines.push(spellLine(ch.spells!));
  const hooks = (ch.hooks ?? []).filter((h) => h.closed !== true);
  if (hooks.length > 0) lines.push(`背景钩子 ${hooks.length} 条（dnd_hook list）`);
  const formattedStates = campaign !== undefined ? formatCharacterStates(campaign, ch) : (ch.conditions.join('、') || '无');
  if (formattedStates !== '无') lines.push(`状态：${campaign !== undefined && ch.activeStates === undefined && formattedStates === ch.conditions.join('、') ? ch.conditions.join('、') : formattedStates}`);
  if (ch.deathSaves !== undefined) lines.push(`死亡豁免：成功 ${ch.deathSaves.successes}/3 失败 ${ch.deathSaves.failures}/3`);
  const resourceEntries = Object.entries(ch.resources ?? {});
  const hitDiceKeys = resourceEntries.map(([k]) => k).filter((k) => k.startsWith('生命骰'));
  const preferredHitDieKey = hitDiceKeys.length > 1
    ? (hitDiceKeys.find((k) => k.length > '生命骰'.length) ?? hitDiceKeys.at(-1))
    : undefined;
  const resources = resourceEntries
    .filter(([k]) => preferredHitDieKey === undefined || !k.startsWith('生命骰') || k === preferredHitDieKey)
    .map(([k, r]) => `${k} ${r.current}/${r.max}（${{ short: '短休回满', long: '长休回满', none: '不回复' }[r.reset]}）`);
  if (campaign?.initiative !== undefined && inInitiative(campaign, ch.name)) resources.push(`反应 ${campaign.initiative.reacted?.includes(ch.name) || !canReact(ch) || isSurprised(campaign, ch.name) ? 0 : 1}/1（自己下回合开始恢复）`);
  if (ch.hitDie !== undefined && hitDiceKeys.length === 0) resources.push(`生命骰 ${ch.hitDie} ${ch.level - (ch.hitDiceUsed ?? 0)}/${ch.level}`);
  if (resources.length > 0) lines.push(`资源：${resources.join('、')}`);
  if ((ch.inventory?.length ?? 0) > 0 || ch.gp !== undefined) lines.push(`物品：${ch.inventory?.join('、') || '无'}${ch.gp !== undefined ? `；${ch.gp} gp` : ''}`);
  if (ch.traits !== undefined && ch.traits.length > 0) lines.push(`特性：${ch.traits.join('、')}`);
  if (ch.conditionImmunities?.length) lines.push(`状态免疫：${ch.conditionImmunities.join('、')}`);
  if (ch.room !== undefined) lines.push(`位置：${ch.room}`);
  if (ch.srd) lines.push(`SRD：${ch.srd}`);
  if (ch.notes) lines.push(`备注：${ch.notes}`);
  return lines.join('\n');
}

/** dnd_character show brief=true：一行状态，够回答「我还剩多少血/法术位/专注」 */
export function characterBrief(c: Campaign, ch: Character): string {
  const room = roomOf(c, ch);
  const bloodied = isBloodied(ch, c) ? ['重伤(Bloodied)'] : [];
  const tags = [...bloodied, ...ch.conditions, ...externalConcentrationTags(c, ch)];
  const delTag = delegationTag(ch);
  const compTag = companionStatusTag(ch);
  return `${ch.name} HP ${ch.hp}/${ch.maxHp}${ch.tempHp > 0 ? `+${ch.tempHp}` : ''} AC ${armorClass(c, ch)}`
    + `${tags.length > 0 ? ` [${tags.join(',')}]` : ''}${delTag ? ` [${delTag}]` : ''}${compTag ? ` [${compTag}]` : ''}${resourceTag(ch, c)}${isAbsent(ch) ? ' [暂离]' : (room !== undefined ? ` @${room}` : '')}`;
}

export interface CharacterUpdateDiffOptions {
  who?: (openid: string) => string;
  addItems?: readonly string[];
  removeItems?: readonly string[];
  gpDelta?: number;
  notesDiff?: string[];
}

/**
 * dnd_character update 的紧凑变更摘要：一行简况 + 仅列出本次实际修改的字段，
 * 避免每次单字段修改或道具交接都回显 3k–4k 字整张角色卡和 2000 字完整备注。
 */
export function characterUpdateSummary(
  c: Campaign,
  ch: Character,
  args: Record<string, unknown>,
  options: CharacterUpdateDiffOptions = {},
): string {
  const who = options.who ?? ((id: string) => id);
  const openHooks = (ch.hooks ?? []).filter((h) => h.closed !== true).length;
  const lines: string[] = [
    `${characterBrief(c, ch)}${openHooks > 0 ? `（背景钩子 ${openHooks} 条）` : ''}`,
  ];
  if (args.kind !== undefined || args.player !== undefined || args.player_id !== undefined || args.class_name !== undefined || args.level !== undefined) {
    lines.push(
      `身份：${ch.name}${ch.player ? `〈${ch.player}${ch.playerId ? ` ${who(ch.playerId)}` : ''}〉` : ''}｜`
      + `${ch.kind === 'pc' ? 'PC' : (ch.kind === 'npc' ? 'NPC' : '怪物')}${ch.className ? ` ${ch.className}` : ''} ${ch.level} 级`,
    );
  }
  if (args.ac !== undefined || args.speed !== undefined || args.fly_speed !== undefined || args.hover !== undefined || args.size !== undefined || args.footprint !== undefined || args.reach !== undefined) {
    const effSize = effectiveSizeOf(ch);
    const effSpan = effectiveSpanOf(ch);
    lines.push(
      `AC ${armorClass(c, ch)}`
      + `${ch.speed !== undefined ? `  速度 ${ch.speed}` : ''}`
      + `${ch.flySpeed !== undefined ? `  飞行 ${ch.flySpeed}${ch.hover ? '(悬浮)' : ''}` : ''}`
      + `${effSize !== 'medium' || args.size !== undefined || args.footprint !== undefined ? `  体型 ${sizeLabel(effSize, effSpan)}` : ''}`
      + `${ch.reach !== undefined && ch.reach > 5 ? `  触及 ${ch.reach}尺` : ''}`,
    );
  }
  if (args.init_bonus !== undefined) {
    lines.push(`固定先攻 ${initBonusOf(ch) >= 0 ? '+' : ''}${initBonusOf(ch)}（角色卡总加值，开战时不要重复添加）`);
  }
  if (ABILITIES.some((a) => args[a] !== undefined)) {
    lines.push(ABILITIES.map((a) => `${ABILITY_NAMES[a]}${ch.abilities[a]}`).join(' '));
  }
  if (args.skills !== undefined) lines.push(`熟练技能：${ch.skills.map(skillLabel).join('、') || '无'}`);
  if (args.expertise !== undefined) lines.push(`专精：${(ch.expertise ?? []).map(skillLabel).join('、') || '无'}`);
  if (args.saves !== undefined) lines.push(`熟练豁免：${ch.saves.map((a) => ABILITY_NAMES[a]).join('、') || '无'}`);
  if (args.attack_bonus !== undefined || args.damage !== undefined) {
    lines.push(`攻击 +${attackModifier(ch)} 伤害 ${ch.damage ?? '?'}`);
  }
  if (args.weapons !== undefined) {
    for (const w of ch.weapons ?? []) {
      const hit = weaponAttackModifier(ch, w);
      const riderSuffix = w.riders?.length ? ` + 附伤[${w.riders.map((r) => `${r.damage} ${r.damageType}`).join(' + ')}]` : '';
      lines.push(`武器 ${w.name}${weaponTags(w)}：命中 ${hit >= 0 ? '+' : ''}${hit}，伤害 ${weaponDamage(ch, w)}${riderSuffix}${w.notes ? `（${w.notes}）` : ''}`);
    }
    if ((ch.weapons?.length ?? 0) === 0) lines.push('武器：无');
  }
  if (args.reactions !== undefined) {
    lines.push(`反应：${(ch.reactions ?? []).map((r) => r.name).join('、') || '无'}`);
  }
  if (args.spells !== undefined || args.add_spells !== undefined || args.remove_spells !== undefined) {
    lines.push((ch.spells?.length ?? 0) > 0 ? spellLine(ch.spells!) : '法术：无');
  }
  if (args.traits !== undefined) {
    lines.push(`特性：${(ch.traits ?? []).join('、') || '无'}`);
  }
  if (args.condition_immunities !== undefined) {
    lines.push(`状态免疫：${(ch.conditionImmunities ?? []).join('、') || '无'}`);
  }
  if (args.hit_die !== undefined && ch.hitDie !== undefined) {
    lines.push(`生命骰：${ch.hitDie} ${ch.level - (ch.hitDiceUsed ?? 0)}/${ch.level}`);
  }
  const addItems = options.addItems ?? [];
  const removeItems = options.removeItems ?? [];
  const gpDelta = options.gpDelta ?? 0;
  if (addItems.length > 0 || removeItems.length > 0 || gpDelta !== 0) {
    const parts: string[] = [];
    if (addItems.length > 0) parts.push(`+${addItems.join('、')}`);
    if (removeItems.length > 0) parts.push(`-${removeItems.join('、')}`);
    if (gpDelta !== 0) parts.push(`金币 ${gpDelta > 0 ? `+${gpDelta}` : gpDelta}（现有 ${ch.gp ?? 0} gp）`);
    lines.push(`物品/金币变更：${parts.join('；')}`);
  }
  if (args.room !== undefined && ch.room !== undefined) lines.push(`位置：${ch.room}`);
  if (args.companion_status !== undefined) lines.push(`随行状态：${companionStatusTag(ch) ?? '随行'}`);
  if (options.notesDiff !== undefined && options.notesDiff.length > 0) {
    lines.push(...options.notesDiff);
  } else if (args.notes !== undefined) {
    const len = ch.notes?.length ?? 0;
    const preview = len > 120 ? `${ch.notes!.slice(0, 120)}…` : (ch.notes ?? '');
    lines.push(`备注已更新（共 ${len} 字）：${preview || '（空）'}`);
  }
  return lines.join('\n');
}

export function parseSkills(values: string[] | undefined): Skill[] | undefined {
  if (values === undefined) return undefined;
  return values.map((v) => {
    const skill = parseSkill(v);
    if (skill === undefined) throw new Error(`未知技能: ${v}。可用：${Object.values(SKILLS).map((s) => s.name).join('、')}`);
    return skill;
  });
}

const ENTRY_KINDS = new Set<CardEntryKind>(['spell', 'feature', 'item']);
const ACTION_KINDS = new Set<AbilityActionKind>(['action', 'bonus', 'reaction', 'free', 'passive']);

export function parseSpellInputs(value: unknown, field: string): SpellInput[] {
  if (!Array.isArray(value)) throw new Error(`${field} 要是数组，如 [{name:"魔能爆", level:0}] 或 [{name:"战斗英姿", kind:"feature", action:"bonus"}]`);
  return value.map((raw, i) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const name = typeof o.name === 'string' ? o.name.trim() : '';
    if (name === '') throw new Error(`${field}[${i}] 缺 name`);
    const kindRaw = typeof o.kind === 'string' ? o.kind.trim() : undefined;
    if (kindRaw !== undefined && !ENTRY_KINDS.has(kindRaw as CardEntryKind)) {
      throw new Error(`${field}[${i}]「${name}」的 kind 只能是 spell / feature / item`);
    }
    const kind = kindRaw as CardEntryKind | undefined;
    const isNonSpell = kind === 'feature' || kind === 'item';
    const level = typeof o.level === 'number' && Number.isInteger(o.level) ? o.level : (isNonSpell && o.level === undefined ? 0 : NaN);
    if (!(level >= 0 && level <= 9)) throw new Error(`${field}[${i}]「${name}」的 level 要是 0-9（戏法填 0；职业/物品能力可省略）`);
    const actionRaw = typeof o.action === 'string' ? o.action.trim() : undefined;
    if (actionRaw !== undefined && !ACTION_KINDS.has(actionRaw as AbilityActionKind)) {
      throw new Error(`${field}[${i}]「${name}」的 action 只能是 action / bonus / reaction / free / passive`);
    }
    const resource = typeof o.resource === 'string' && o.resource.trim() !== '' ? o.resource.trim() : undefined;
    const cost = typeof o.cost === 'number' && Number.isInteger(o.cost) && o.cost > 0 ? o.cost : undefined;
    const summary = typeof o.summary === 'string' && o.summary.trim() !== '' ? o.summary.trim() : undefined;
    const en = typeof o.en === 'string' && o.en.trim() !== '' ? o.en.trim() : undefined;
    return {
      name,
      level,
      ...(kind !== undefined ? { kind } : {}),
      ...(actionRaw !== undefined ? { action: actionRaw as AbilityActionKind } : {}),
      ...(resource !== undefined ? { resource } : {}),
      ...(cost !== undefined ? { cost } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(en !== undefined ? { en } : {}),
    };
  });
}

export function parseWeapons(value: unknown): Weapon[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((raw) => {
    const w = raw as Record<string, unknown>;
    const name = str(w.name);
    const damage = str(w.damage);
    if (name === undefined || damage === undefined) throw new Error('武器需要 name 和 damage');
    rollExpression(damage); // 只为校验表达式
    const weapon: Weapon = { name, damage };
    const ability = typeof w.ability === 'string' ? parseAbility(w.ability) : undefined;
    if (ability !== undefined) weapon.ability = ability;
    const notes = str(w.notes);
    if (notes !== undefined) weapon.notes = notes;
    const magic = int(w.magic);
    if (magic !== undefined && magic !== 0) weapon.magic = Math.max(-3, Math.min(3, magic));
    if (w.proficient === false) weapon.proficient = false;
    if (typeof w.ranged === 'boolean') weapon.ranged = w.ranged;
    if (typeof w.two_handed === 'boolean') weapon.twoHanded = w.two_handed;
    if (w.mastery !== undefined) {
      const mastery = parseWeaponMastery(w.mastery);
      if (mastery === undefined) {
        throw new Error(`武器「${name}」的 mastery 不认识：${String(w.mastery)}。可用：cleave/顺劈、graze/擦伤、nick/迅击、push/推击、sap/削弱、slow/缓速、topple/击倒、vex/扰敌`);
      }
      weapon.mastery = mastery;
    }
    if (Array.isArray(w.riders)) {
      const riders = w.riders.map((rr, idx) => {
        const ro = (rr ?? {}) as Record<string, unknown>;
        const rDmg = str(ro.damage);
        const rType = str(ro.damage_type ?? ro.damageType);
        if (rDmg === undefined || rType === undefined) {
          throw new Error(`武器「${name}」的 riders[${idx}] 需要 damage 和 damage_type`);
        }
        rollExpression(rDmg);
        return { damage: rDmg, damageType: rType };
      });
      if (riders.length > 0) weapon.riders = riders;
    }
    return weapon;
  });
}

export function parseAbilities(values: string[] | undefined): Ability[] | undefined {
  if (values === undefined) return undefined;
  return values.map((v) => {
    const ability = parseAbility(v);
    if (ability === undefined) throw new Error(`未知属性: ${v}`);
    return ability;
  });
}


/** dnd_story 的各个动作；返回事件文字。抛错时 mutate 不落盘，所以先校验再改 */
export function storyAction(
  c: Campaign,
  adventure: Adventure,
  action: string,
  id: string,
  args: Record<string, unknown>,
  srdBase?: Omit<CharacterInput, 'name'>,
): string[] {
  if (action === 'begin') {
    const { lines, room } = beginAdventure(c, adventure);
    const spawned = room === undefined ? [] : spawnEncounter(c, room);
    if (spawned.length > 0) {
      lines.push(`【DM 机密】这里的敌人：${spawned.map(spawnLine).join('；')}`);
    }
    return lines;
  }
  if (id.length === 0) throw new Error('dnd_story: id 不能为空');
  if (action === 'trigger') {
    const result = fireTrigger(c, adventure, id);
    const lines = [...result.lines];
    if (result.spawn.length > 0) {
      const made = spawnMonsters(c, result.room.id, result.spawn);
      lines.push(`【DM 机密】「${result.room.name}」出现：${made.map((m) => spawnLine({ ...m, notes: undefined })).join('；')}`);
    }
    return lines;
  }
  if (action === 'fact') return revealFact(c, adventure, id, args.passed === true).lines;
  if (action === 'lead') return learnLead(c, adventure, id);
  if (action === 'flag') return setFlag(c, adventure, id, args.on !== false);
  if (action === 'chapter') return setChapter(c, adventure, id);
  if (action === 'quest') {
    const status = str(args.status) as QuestStatus | undefined;
    if (status === undefined || !QUEST_STATUSES.includes(status)) throw new Error(`dnd_story quest 要传 status：${QUEST_STATUSES.join('/')}`);
    const quest = findQuest(adventure, id);
    const reward = quest?.reward;
    const pays = status === 'rewarded' && reward !== undefined && ((reward.gp ?? 0) > 0 || (reward.items?.length ?? 0) > 0);
    const to = pays ? requireCharacter(c, str(args.to) ?? '') : undefined;
    const change = setQuestStatus(c, adventure, id, status);
    if (to !== undefined && change.reward !== undefined) {
      changeInventory(c, to.name, change.reward.items ?? [], [], change.reward.gp ?? 0);
      change.lines.push(`${to.name} 拿到：${[change.reward.gp ? `${change.reward.gp} gp` : '', ...(change.reward.items ?? [])].filter(Boolean).join('、')}`);
    }
    return change.lines;
  }
  if (action === 'npc') {
    const npc = findNpc(adventure, id);
    if (npc === undefined) throw new Error(`模组里没有 NPC「${id}」。有：${adventure.npcs.map((n) => n.id).join('、') || '（无）'}`);
    const attitude = str(args.attitude) as Attitude | undefined;
    if (attitude !== undefined && !ATTITUDES.includes(attitude)) throw new Error(`attitude 只能是 ${ATTITUDES.join('/')}`);
    if (args.join === true || args.fight === true) {
      if (args.join === true && args.fight === true) throw new Error('join 和 fight 只能选一个');
      const mode = args.join === true ? 'join' : 'fight';
      if (!npcAlive(c, npc.id)) throw new Error(`${npc.name} 已经死了。${reviveHint(npc)}`);
      const hp = int(args.hp);
      const { character, created } = upsertCharacter(c, { ...npcCharacterInput(c, npc, mode, srdBase), ...(hp !== undefined ? { hp } : {}) });
      // 态度本来就对时 updateNpc 只回一句「已更新」，上场这里不用重复
      const lines = updateNpc(c, adventure, npc.id, { met: true, attitude: attitude ?? (mode === 'fight' ? 'hostile' : 'friendly') }).lines
        .filter((l) => l !== `${npc.name} 已更新`);
      lines.unshift(mode === 'join'
        ? `${character.name} ${created ? '加入队伍（已建卡）' : '重新跟着队伍'}${npc.canJoin === true ? '' : '（模组没写他会入队，确认剧情说得通）'}`
        : `${character.name} 和队伍敌对${created ? `（已建卡，在 ${character.room}）` : '，转为敌人'}`);
      if (mode === 'fight' && created && npc.escort !== undefined && npc.escort.length > 0) {
        const escortRoom = character.room ?? c.currentRoom;
        const made = spawnMonsters(c, escortRoom, npc.escort);
        if (made.length > 0) {
          lines.push(`【DM 机密】随行护卫同步出场（${escortRoom}）：${made.map(spawnLine).join('；')}`);
        }
      }
      if (npc.spellbook !== undefined && npc.spellbook.length > 0) {
        lines.push(`【DM】${npc.name} 持有法术书（共 ${npc.spellbook.length} 门法术，可用 dnd_lookup kind="npc" id="${npc.id}" 查看完整清单）。`);
      }
      return lines;
    }
    const patch: NpcState = {};
    if (attitude !== undefined) patch.attitude = attitude;
    const room = str(args.room);
    if (room !== undefined) patch.room = resolveRoom(roomGraph(adventure), room)?.id ?? room;
    if (typeof args.met === 'boolean') patch.met = args.met;
    if (typeof args.alive === 'boolean') patch.alive = args.alive;
    if (Object.keys(patch).length === 0) throw new Error('dnd_story npc 至少要传 attitude/room/met/alive/join/fight 之一');
    return updateNpc(c, adventure, npc.id, patch).lines;
  }
  throw new Error(`dnd_story 不认识的 action: ${action}`);
}

function excludedEntityMessage(meta: ExcludedEntityMeta): string {
  const kindLabel: Record<ExcludedEntityMeta['kind'], string> = {
    npc: 'NPC',
    site: '场景',
    chapter: '章节',
    faction: '势力',
    quest: '任务',
  };
  const reason = meta.reason ? `（原因：${meta.reason}）` : '';
  return `【本战役已裁剪/移除】${kindLabel[meta.kind]}「${meta.name}」（${meta.id}）不在本战役出场${reason}。`;
}

function entityAdaptationHint(adventure: Adventure, kind: 'npc' | 'site', canonicalId: string): string | undefined {
  const entity = resolveEntityAlias(adventure, canonicalId, kind);
  if (entity === undefined) return undefined;
  const parts: string[] = [];
  if (entity.canonNote !== undefined && entity.canonNote.trim().length > 0) {
    parts.push(entity.canonNote.trim());
  }
  if (entity.override !== undefined && Object.keys(entity.override).length > 0) {
    parts.push(`已覆写字段：${Object.keys(entity.override).join('、')}`);
  }
  if (entity.sources.length > 1) {
    parts.push(`跨本合并来源：${entity.sources.map((s) => `${s.book}:${s.ref}`).join(' + ')}`);
  }
  return parts.length > 0 ? `【改编覆写/统一设定】${parts.join('｜')}` : undefined;
}

function siteAdaptationLines(adventure: Adventure, site: Site): string[] {
  const lines: string[] = [];
  if (site.status === 'outline') {
    const lvl = site.recommendedLevels !== undefined ? `｜推荐等级 ${site.recommendedLevels.min}-${site.recommendedLevels.max} 级` : '';
    const refParts = [
      site.sourceRef?.book ? `原书：${site.sourceRef.book}` : '',
      site.sourceRef?.chapter ? `章节：${site.sourceRef.chapter}` : '',
      site.sourceRef?.notes ? site.sourceRef.notes : '',
    ].filter(Boolean);
    lines.push(`【大纲占位场景（outline）】尚未精拆${lvl}${refParts.length > 0 ? `｜${refParts.join('；')}` : ''}`);
  } else {
    if (site.recommendedLevels !== undefined) {
      lines.push(`推荐等级：${site.recommendedLevels.min}-${site.recommendedLevels.max} 级`);
    }
    if (site.sourceRef !== undefined) {
      const refParts = [
        site.sourceRef.book ? `原书：${site.sourceRef.book}` : '',
        site.sourceRef.chapter ? `章节：${site.sourceRef.chapter}` : '',
        site.sourceRef.notes ? site.sourceRef.notes : '',
      ].filter(Boolean);
      if (refParts.length > 0) lines.push(`原书参考：${refParts.join('｜')}`);
    }
  }
  const adaptHint = entityAdaptationHint(adventure, 'site', site.id);
  if (adaptHint !== undefined) lines.push(adaptHint);
  return lines;
}

/** 安全应用时钟/里程碑触发的 flag：已声明的调用 setFlag 落盘并写日志，未声明的给温和告警行继续完成。 */
export function applyClockFlags(c: Campaign, adventure: Adventure, flagIds: readonly string[]): string[] {
  if (flagIds.length === 0) return [];
  const declared = new Set(adventure.flags.map((f) => f.id));
  const lines: string[] = [];
  for (const rawId of flagIds) {
    const flagId = rawId.trim();
    if (!flagId) continue;
    if (!declared.has(flagId)) {
      lines.push(`⚠ 时钟里程碑引用了未在模组 flags 声明的「${flagId}」（已跳过自动设置，时钟仍正常推进）`);
      continue;
    }
    const changed = setFlag(c, adventure, flagId, true);
    for (const line of changed) {
      if (line.startsWith('flag +')) pushLog(c, line);
    }
    lines.push(...changed);
  }
  return lines;
}

/** dnd_lookup：模组内容的 DM 视角卡片；不传 id 时列出这一类 */
export function lookup(c: Campaign, adventure: Adventure, kind: string, id: string | undefined, brief = false): string {
  if (kind === 'leads') return leadsCard(c, adventure);
  if (kind === 'faction') {
    if (id === undefined) {
      const lines = factionSummaryLines(c, true);
      if (lines.length > 0) return lines.join('\n');
      if (adventure.factions !== undefined && adventure.factions.length > 0) {
        return ['【DM · 势力表（模组预设）】', ...adventure.factions.map((f) => `- ${f.name}(${f.id})：${f.summary ?? f.goal ?? '暂无简介'}`)].join('\n');
      }
      return '当前战役没有记录势力。';
    }
    const faction = findFaction(c, adventure, id);
    if (faction !== undefined) return formatFaction(faction, !brief);
    const excluded = findExcludedEntity(adventure, 'faction', id);
    if (excluded !== undefined) return excludedEntityMessage(excluded);
    throw new Error(`没有这个势力: ${id}`);
  }
  if (kind === 'adaptation') {
    if (id !== undefined) {
      const excluded = findExcludedEntity(adventure, undefined, id);
      if (excluded !== undefined) return excludedEntityMessage(excluded);
      const entity = resolveEntityAlias(adventure, id);
      if (entity !== undefined) {
        return [
          `【改编实体 · ${entity.kind}】${entity.name}（${entity.canonicalId}）`,
          ...(entity.aliases?.length ? [`别名：${entity.aliases.join('、')}`] : []),
          `来源底座：${entity.sources.map((s) => `${s.book}:${s.ref}`).join(' + ')}${entity.primaryBook ? `（主条目：${entity.primaryBook}）` : ''}`,
          ...(entity.canonNote ? [`统一设定：${entity.canonNote}`] : []),
          ...(entity.override ? [`覆写字段：${JSON.stringify(entity.override)}`] : []),
        ].join('\n');
      }
    }
    const summary = adaptationSummaryLines(adventure);
    const outlines = adventure.sites.filter((s) => s.status === 'outline');
    if (summary.length === 0 && outlines.length === 0) {
      return id !== undefined ? `改编层中未找到「${id}」，当前模组也未配置 adaptation.json。` : '当前模组未配置改编清单（adaptation.json）。';
    }
    const lines = [...summary];
    if (!brief && adventure.adaptation !== undefined) {
      const canonList = adventure.adaptation.entities.filter((e) => (e.canonNote !== undefined && e.canonNote.trim().length > 0) || e.override !== undefined);
      if (canonList.length > 0) {
        lines.push('【改编覆写/统一设定清单】');
        for (const e of canonList.slice(0, 12)) {
          lines.push(`- ${e.name}(${e.canonicalId})：${e.canonNote?.trim() ?? `覆写 ${Object.keys(e.override ?? {}).join('、')}`}`);
        }
      }
      if (adventure.adaptation.excluded.length > 0) {
        lines.push('【本战役已裁剪实体】');
        for (const ex of adventure.adaptation.excluded.slice(0, 12)) {
          lines.push(`- ${ex.name}(${ex.id}) [${ex.kind}]${ex.reason ? `：${ex.reason}` : ''}`);
        }
      }
    }
    if (outlines.length > 0) {
      lines.push('【未精拆大纲副本（outline）】');
      for (const s of outlines) {
        const lvl = s.recommendedLevels !== undefined ? `推荐 ${s.recommendedLevels.min}-${s.recommendedLevels.max} 级` : '未标等级';
        const ref = [s.sourceRef?.book, s.sourceRef?.chapter].filter(Boolean).join('·');
        lines.push(`- ${s.name}(${s.id})｜${lvl}${ref ? `｜${ref}` : ''}`);
      }
    }
    if (id !== undefined) lines.unshift(`改编层未直接命中「${id}」，以下为全战役改编概览：`);
    return lines.join('\n');
  }
  if (kind === 'npc') {
    if (id === undefined) {
      if (adventure.npcs.length === 0) return '这个模组没有具名 NPC。';
      return adventure.npcs.map((n) => `- ${n.id} ${n.name}：${n.role}（${npcRoom(c, n)}${npcAlive(c, n.id) ? '' : '，已死'}）`).join('\n');
    }
    const npc = findNpc(adventure, id);
    if (npc === undefined) {
      const excluded = findExcludedEntity(adventure, 'npc', id);
      if (excluded !== undefined) return excludedEntityMessage(excluded);
      throw new Error(`没有这个 NPC: ${id}`);
    }
    if (brief) return npcBrief(c, npc);
    const card = npcCard(c, adventure, npc);
    const adaptHint = entityAdaptationHint(adventure, 'npc', npc.id);
    return adaptHint !== undefined ? `${adaptHint}\n${card}` : card;
  }
  if (kind === 'quest') {
    if (id === undefined) {
      if (adventure.quests.length === 0) return '这个模组没有任务。';
      return adventure.quests.map((q) => `- ${q.id} ${q.name}：${c.quests[q.id] ?? '还没提出'}`).join('\n');
    }
    const quest = findQuest(adventure, id);
    if (quest === undefined) {
      const excluded = findExcludedEntity(adventure, 'quest', id);
      if (excluded !== undefined) return excludedEntityMessage(excluded);
      throw new Error(`没有这个任务: ${id}`);
    }
    return questCard(c, adventure, quest);
  }
  if (kind === 'site') {
    const lowerId = id?.trim().toLowerCase();
    const site = id === undefined
      ? undefined
      : (findSite(adventure, id) ?? adventure.sites.find((s) => s.name === id || s.name.toLowerCase() === lowerId));
    if (site !== undefined) {
      const card = siteCard(c, adventure, site.id);
      const extra = siteAdaptationLines(adventure, site);
      return extra.length > 0 ? `${card}\n${extra.join('\n')}` : card;
    }
    if (id !== undefined) {
      const excluded = findExcludedEntity(adventure, 'site', id);
      if (excluded !== undefined) return excludedEntityMessage(excluded);
    }
    if (id === undefined && adventure.sites.length === 1) {
      const only = adventure.sites[0]!;
      const card = siteCard(c, adventure, only.id);
      const extra = siteAdaptationLines(adventure, only);
      return extra.length > 0 ? `${card}\n${extra.join('\n')}` : card;
    }
    // 没找到（常见是传了模组 id）就列出全部场景
    return (id === undefined ? '' : `没有场景「${id}」，模组里的场景：\n`) + adventure.sites.map((s) => `- ${s.id} ${s.name}${s.status === 'outline' ? '[outline]' : ''}${c.knownSites.includes(s.id) ? '' : '（玩家还不知道）'}${s.summary ? `：${s.summary}` : ''}`).join('\n');
  }
  if (kind === 'room') {
    const room = resolveRoom(roomGraph(adventure), id ?? resolveFightRoom(c));
    if (room === undefined) {
      if (id !== undefined) {
        const excluded = findExcludedEntity(adventure, undefined, id);
        if (excluded !== undefined) return excludedEntityMessage(excluded);
      }
      throw new Error(`没有这个房间: ${id}`);
    }
    return brief ? roomBrief(c, adventure, room) : roomCard(c, adventure, room);
  }
  throw new Error(`dnd_lookup 不认识的 kind: ${kind}`);
}

/** dnd_position terrain 不给 room 时画哪间：当前行动者所在的房间，兜底主交战房，没开战就是队伍所在 */
export function fightRoom(c: Campaign): string {
  const current = c.initiative?.order[c.initiative.turn]?.name;
  const ch = current === undefined ? undefined : findCharacter(c, current);
  return (ch === undefined ? undefined : roomOf(c, ch)) ?? resolveFightRoom(c);
}

/**
 * 开战时关于场地的一段：模组写了场地图就先拷进战役档；有图就说从哪扇门进来、怎么贴门摆位，
 * 没图就要 DM 先画。冶炼洞窟那一仗是在空地上摆的人，门半路才补，「退到门外」没处放。
 */
export function battlemapHint(c: Campaign, adventure: Adventure, room: string): string {
  const graph = roomGraph(adventure);
  const authored = findRoom(graph, room)?.battlemap;
  if (mapOf(c, room) === undefined && authored !== undefined) (c.battlemaps ??= {})[room] = structuredClone(authored);
  const map = mapOf(c, room);
  if (map === undefined) {
    const exits = exitsOf(graph, room).filter((e) => e.hidden !== true).map((e) => `${e.label}→${e.to}`);
    return '【场地】这间还没有场地图：先 dnd_position terrain 按房间描述画（width/height；墙 wall，门 door 并填 to=通往的房间 id，'
      + '门外走廊 outside，熔炉石柱这类 object，碎石水渠 difficult），存下来再进这间沿用；然后再 set 摆位。'
      + (exits.length > 0 ? `出口：${exits.join('；')}。` : '');
  }
  const from = c.enteredFrom?.[room];
  const door = from === undefined ? undefined : map.areas.find((a) => a.kind === 'door' && a.to === from);
  // 从书里的地图生成的场地图只标了屋子轮廓外的墙；屋里的石柱、坑、隔墙、门要 DM 照房间描述补
  const artNote = map.art !== undefined && !map.areas.some((a) => a.kind !== 'wall')
    ? `这张场地图用模组地图做底图（dnd_map 发给玩家看），只标了屋子轮廓外的墙（涂黑的格子自动算墙）：屋里的石柱、坑、隔墙、门和障碍要按房间描述用 dnd_position terrain 补上（width=${map.width} height=${map.height} 不变就保留底图）。`
    : '';
  return `【场地】${terrainLine(map)}。${artNote}`
    + (door !== undefined
      ? `队伍是从「${areaName(door)}」进来的：PC 用 set placements near="${areaName(door)}" 摆在门边（或一次调用 dnd_position action="set" 传 formation={entry:"${areaName(door)}", front:[前排], mid:[中排], back:[后排]} 自动按前中后成阵，同时在 placements 或 formation.enemies 给出敌方站位）。`
      : 'PC 摆位可以用 near=门或地标的名字（推荐直接传 formation={front:[前排], mid:[中排], back:[后排]} 自动排布我方阵型，同时用 placements 或 formation.enemies 给出敌方站位）。');
}

/** 参战者里有人不在交战房间时的提醒：多半是赶过来了但没 dnd_move，战后位置会对不上 */
export function positionNote(c: Campaign, adventure: Adventure, names: readonly string[], rooms: ReadonlySet<string>): string {
  const away = outsideRooms(c, names, rooms);
  if (away.length === 0) return '';
  const graph = roomGraph(adventure);
  const where = away.map((a) => `${a.name}（在「${findRoom(graph, a.room)?.name ?? a.room}」）`).join('、');
  return `\n【DM】${where} 不在交战的房间。已经赶到的，轮到他时先 dnd_move 过来（不在先攻表里的随时能移动）；`
    + '真是隔着房间远程参战就不用管。';
}

export function orderLine(c: Campaign): string {
  const state = requireInitiative(c);
  return state.order.map((e, i) => (i === state.turn ? `▶${e.name}(${e.init})` : `${e.name}(${e.init})`)).join(' > ');
}

/**
 * 战斗中有人走进交战房间、或者刷出了新怪时，提醒模型用 join 拉进先攻表；
 * 不提醒的话模型要么让他们一直站着不动，要么 end 再 start 把整场重来。
 */
/** 拿去对背景钩子触发词的 NPC 文字：名字、别名、身份、阵营、外貌 */
export function npcSceneText(npc: Npc): string {
  return [npc.name, ...(npc.aliases ?? []), npc.role, npc.faction ?? '', npc.look].join('\n');
}

/** 模组没写人数时按官方默认 4 人 */
export const DEFAULT_PARTY_SIZE = 4;

/**
 * 本桌人比模组多时，刷怪那一步给出调强度的规矩。11-08 的内兹纳是现场凭感觉加强的（多一发火球、HP 照现编的 45 算），
 * 也没先跟桌上说；规矩放在刷怪的结果里，DM 正好在决定这一场怎么打。
 */
export function partySizeHint(c: Campaign, adventure: Adventure): string | undefined {
  const pcs = c.characters.filter((ch) => ch.kind === 'pc' && !isOut(ch) && !isAbsent(ch)).length;
  const design = adventure.partySize ?? DEFAULT_PARTY_SIZE;
  if (pcs <= design) return undefined;
  return `【DM】模组按 ${design} 人写，本桌 ${pcs} 人。要调就在开打前定：小怪最多 ${Math.floor(pcs * 1.5)} 只（PC 数 ×1.5）；`
    + '首领 HP 最多按模组卡 ×1.5（以 dnd_lookup 查到的模组数值为准）；想加压力先换一只更强的、或给网、黑暗、地形，别堆数量。'
    + '调过就先在群里说一句「这一段我上调过」（不说细节），再 dnd_chronicle add kind=ruling 记下调了什么。';
}

export function combatJoinHint(c: Campaign, room: string, movers: string[], spawned: string[]): string | undefined {
  if (c.initiative === undefined) return undefined;
  const fightRooms = new Set(c.initiative.order.map((e) => {
    const ch = findCharacter(c, e.name);
    return ch === undefined ? undefined : roomOf(c, ch);
  }));
  const arrivals = fightRooms.has(room) ? movers.filter((n) => !inInitiative(c, n)) : [];
  const late = [...arrivals, ...spawned.filter((n) => !inInitiative(c, n))];
  if (late.length === 0) return undefined;
  return `【DM】战斗进行中，${late.join('、')} 还不在先攻表里。他们参战就调用 dnd_initiative join participants=[${late.join(', ')}]；`
    + '不要 end 再 start。';
}

export interface TurnPromptOptions {
  /** false = 这场战斗已经给过完整规则，只给一句精简提示；缺省 true */
  full?: boolean;
  /** 轮到的 PC 的玩家最近没发过言 */
  absent?: boolean;
}

/** 轮到某角色时给模型的指引：怪物继续结算，PC 必须停下等玩家 */
export function turnPrompt(ch: Character | undefined, name: string, options: TurnPromptOptions = {}): string {
  const full = options.full !== false;
  if (ch === undefined || ch.kind !== 'pc') {
    return full
      ? `轮到 ${name}（由你决定行动）。结算完调用 dnd_initiative next，直到轮到某个 PC 为止。`
      : `轮到 ${name}（你决定），结算完 next。`;
  }
  if (ch.hp === 0 && !ch.conditions.includes('稳定') && !ch.conditions.includes('死亡')) {
    return `轮到 ${name}（0 HP）：掷死亡豁免 dnd_check type=death，然后 dnd_initiative next。`;
  }
  if (isDmDelegated(ch)) {
    return full
      ? `轮到 ${name}（当前由 DM 托管接管，保留全部反应能力）。由你直接代为行动并结算（免 declared_by / 玩家按钮），结算完调用 dnd_initiative next，直到轮到其他真实玩家 PC 为止。`
      : `轮到 ${name}（DM 托管中），你代为结算后 next。`;
  }
  const delegateNick = ch.delegated?.mode === 'player' ? (ch.delegated.player ?? ch.delegated.playerId) : undefined;
  const player = delegateNick !== undefined
    ? `${delegateNick}（代 ${ch.player ?? '原玩家'}）`
    : (ch.player ?? '玩家');
  const absent = options.absent === true
    ? `${player} 最近 10 分钟没发过言：问一句等他，一直不回可用 dnd_character update delegate="队友名"|"dm" 托管（保留反应防丢），或 next dm_override=true 跳过并在回复里说明。`
    : '';
  if (!full) return `轮到 ${name}〈${player}〉：停下等他本人宣告（规矩同前）。${absent}`;
  return `轮到 ${name}〈${player}〉。到此停下：描述局面后问他做什么，等他本人宣告；`
    + '不要替他选目标、选武器或推断行动，这条回复里也不要再结算别人的回合。'
    + `回复发出后系统会自动给他发「结束回合」按钮，不用你在回复里画按钮或列菜单。${absent}`;
}

/**
 * 战斗里的回合提示：每场战斗 PC、怪物各给一次完整规则，之后只给精简一句——完整规则只在这里给（守则里只留了要点），
 * 每个回合整段重复只是在上下文里堆 token。破例（反应/借机攻击打断了顺序、goto 修过指针）后下一个 PC 回合再给一次完整的。
 * 会改 c.initiative 上的记录，调用方要在 store.update 里用。
 */
export function combatTurnPrompt(
  c: Campaign,
  name: string,
  extra: { recentSenders?: readonly string[]; force?: boolean; globalEffects?: Record<string, CustomEffectDef> } = {},
): string {
  const ch = findCharacter(c, name);
  const state = c.initiative;
  const kind = ch?.kind === 'pc' && !isDmDelegated(ch) ? 'pc' : 'monster';
  const absent = ch?.kind === 'pc' && !isDmDelegated(ch) && ch.playerId !== undefined && extra.recentSenders !== undefined
    && !extra.recentSenders.includes(ch.playerId)
    && !(ch.delegated?.mode === 'player' && ch.delegated.playerId !== undefined && extra.recentSenders.includes(ch.delegated.playerId));
  if (state === undefined) return turnPrompt(ch, name, { absent });
  const briefed = state.briefed ?? [];
  const full = extra.force === true || !briefed.includes(kind) || (kind === 'pc' && state.rebrief === true);
  if (!briefed.includes(kind)) state.briefed = [...briefed, kind];
  if (kind === 'pc') delete state.rebrief;
  else if (extra.force === true) state.rebrief = true;
  const position = turnPositionNote(c, name, extra.globalEffects);
  const reaction = ch?.kind === 'pc' ? `\n反应 ${canReact(ch) && reactionBlocked(c, ch.name) === undefined ? 1 : 0}/1` : '';
  return `${turnPrompt(ch, name, { full, absent })}${reaction}${position.length > 0 ? `\n${position}` : ''}${combatLedgerSuffix(c)}`;
}

export const srdLists = new Map<SrdKind, SrdEntry[]>();

/** SRD 全量索引（几百条 index+name），进程内只取一次；取不到时返回空，只靠中文名表和原样 slug */
export async function srdList(kind: SrdKind): Promise<SrdEntry[]> {
  const cached = srdLists.get(kind);
  if (cached !== undefined) return cached;
  try {
    const res = await fetch(`https://www.dnd5eapi.co/api/2014/${kind}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    const body = (await res.json()) as { results?: Array<{ index?: unknown; name?: unknown }> };
    const list = (body.results ?? [])
      .filter((r) => typeof r.index === 'string')
      .map((r) => ({ index: String(r.index), name: String(r.name ?? r.index) }));
    if (list.length > 0) srdLists.set(kind, list);
    return list;
  } catch {
    return [];
  }
}

export type SrdLookup =
  | { data: Record<string, unknown>; note?: string }
  | { candidates: SrdEntry[] };

/** 名字/拼错的 slug/中文名 → SRD 数据；有几个差不多的候选时不猜，交给调用方列出来 */
export async function lookupSrd(kind: SrdKind, query: string, list?: SrdEntry[]): Promise<SrdLookup> {
  const available = list ?? await srdList(kind);
  const resolved = resolveSrdQuery(query, available, zhTable(kind));
  if (resolved.kind === 'ambiguous') return { candidates: resolved.candidates };
  if (resolved.kind === 'none') {
    if (/\p{Script=Han}/u.test(query)) throw new Error(`SRD 里找不到「${query}」：中文名表没收录，换英文名或 index 再查`);
    // 索引没取到（网络问题）时按原样试一次，至少不比以前差
    if (available.length === 0) return { data: await fetchSrd(kind, query) };
    throw new Error(`SRD 里找不到「${query}」，也没有相近的名字。换个英文名再查`);
  }
  const data = await fetchSrd(kind, resolved.index);
  return resolved.kind === 'fuzzy' ? { data, note: `（「${query}」按 ${resolved.index} 查到）` } : { data };
}

/** 建卡用：拿不准是哪只就报错并列候选（建错怪比多问一次贵）；5R 团优先查 2024 SRD 5.2 并优雅回退 2014 */
export async function requireSrd(
  kind: SrdKind,
  query: string,
  ruleset: DndRuleset = DEFAULT_RULESET,
  options?: SrdLookupOptions,
): Promise<Record<string, unknown>> {
  if (ruleset === '5r') {
    const found = await lookupSrdForRuleset(kind, query, '5r', options);
    if ('candidates' in found) throw new Error(candidatesText(query, found.candidates));
    return found.data;
  }
  const found = await lookupSrd(kind, query);
  if ('candidates' in found) throw new Error(candidatesText(query, found.candidates));
  return found.data;
}

/** 按规则版本获取 SRD 怪物建卡字段（5R 优先 2024 SRD 5.2，查无/异常自动回退 2014 并标明 fallbackFrom5r） */
export async function requireSrdMonsterInput(
  query: string,
  ruleset: DndRuleset = DEFAULT_RULESET,
  options?: SrdLookupOptions,
): Promise<{ input: Omit<CharacterInput, 'name'>; fallbackFrom5r: boolean }> {
  if (ruleset === '5r') {
    const res = await lookupSrdForRuleset('monsters', query, '5r', options);
    if ('candidates' in res) throw new Error(candidatesText(query, res.candidates));
    return { input: srdMonsterInputFromResult(res), fallbackFrom5r: res.fallbackFrom5r };
  }
  const data = await requireSrd('monsters', query, '5e', options);
  return { input: srdMonsterInput(data), fallbackFrom5r: false };
}

export async function fetchSrd(kind: 'monsters' | 'spells', rawIndex: string): Promise<Record<string, unknown>> {
  const index = rawIndex.trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[a-z0-9-]+$/.test(index)) throw new Error('SRD index 只能是小写字母、数字和短横线，如 goblin、zombie');
  const res = await fetch(`https://www.dnd5eapi.co/api/2014/${kind}/${index}`, { signal: AbortSignal.timeout(10_000) });
  if (res.status === 404) throw new Error(`SRD 里没有 ${index}`);
  if (!res.ok) throw new Error(`SRD 请求失败 HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

export const SRD_TRAITS: Record<string, string> = {
  'Undead Fortitude': UNDEAD_FORTITUDE,
  'Pack Tactics': '集群战术',
  'Blood Frenzy': '血腥狂乱',
};

/** SRD 怪物 JSON → 角色卡字段：AC、HP、六维、第一个带命中加值的攻击、会自动处理的特性 */
export function srdMonsterInput(data: Record<string, unknown>): Omit<CharacterInput, 'name'> {
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const ac = Array.isArray(data.armor_class) ? num((data.armor_class[0] as { value?: unknown } | undefined)?.value) : num(data.armor_class);
  const keys = { str: 'strength', dex: 'dexterity', con: 'constitution', int: 'intelligence', wis: 'wisdom', cha: 'charisma' } as const;
  const abilities: Partial<Record<Ability, number>> = {};
  for (const a of ABILITIES) {
    const v = num(data[keys[a]]);
    if (v !== undefined) abilities[a] = v;
  }
  const actions = Array.isArray(data.actions) ? data.actions as Array<Record<string, unknown>> : [];
  const attack = actions.find((a) => num(a.attack_bonus) !== undefined);
  // 多用途武器（长剑单手/双手）的伤害是二选一结构，取第一个选项
  type SrdDamage = { damage_dice?: unknown; from?: { options?: Array<{ damage_dice?: unknown }> } };
  const first = Array.isArray(attack?.damage) ? attack.damage[0] as SrdDamage | undefined : undefined;
  const dice = first?.damage_dice ?? first?.from?.options?.[0]?.damage_dice;
  const specials = Array.isArray(data.special_abilities) ? data.special_abilities as Array<{ name?: unknown }> : [];
  const traits = specials.map((s) => SRD_TRAITS[String(s.name)]).filter((t): t is string => t !== undefined);
  const input: Omit<CharacterInput, 'name'> = { kind: 'monster', abilities, srd: String(data.index ?? '') };
  if (ac !== undefined) input.ac = ac;
  const hp = num(data.hit_points);
  if (hp !== undefined) input.maxHp = hp;
  if (attack !== undefined) input.attackBonus = num(attack.attack_bonus)!;
  if (typeof dice === 'string') input.damage = dice.replace(/\s+/g, '');
  if (traits.length > 0) input.traits = traits;
  if (Array.isArray(data.condition_immunities)) {
    input.conditionImmunities = data.condition_immunities.flatMap((item: unknown) => {
      const condition = item as { index?: unknown; name?: unknown } | null;
      const name = typeof item === 'string' ? item : condition?.index ?? condition?.name;
      return typeof name === 'string' ? [name] : [];
    });
  }
  const speedObj = data.speed as { walk?: unknown; fly?: unknown; hover?: unknown } | undefined;
  const walk = /(\d+)/.exec(String(speedObj?.walk ?? ''));
  if (walk !== null) input.speed = Number(walk[1]);
  const fly = /(\d+)/.exec(String(speedObj?.fly ?? ''));
  if (fly !== null && Number(fly[1]) > 0) input.flySpeed = Number(fly[1]);
  if (speedObj?.hover === true) input.hover = true;
  const parsedSize = parseCreatureSize(data.size);
  if (parsedSize !== undefined && parsedSize !== 'medium') input.size = parsedSize;
  let maxReach = 5;
  for (const act of actions) {
    const desc = typeof act.desc === 'string' ? act.desc : '';
    const rm = /reach\s+(\d+)\s*ft/i.exec(desc);
    if (rm !== null) {
      const r = Number(rm[1]);
      if (Number.isInteger(r) && r > maxReach && r <= 60) maxReach = r;
    }
  }
  if (maxReach > 5) input.reach = maxReach;
  const notes = [attack !== undefined ? `攻击：${String(attack.name)}` : '', specials.map((s) => String(s.name)).join('、')].filter(Boolean).join('；');
  if (notes) input.notes = notes;
  return input;
}

/** 「地精」×3 → 接着现有编号往后排：地精1…，已有地精2 就从 地精3 开始 */
export function numberedNames(c: Campaign, base: string, count: number): string[] {
  let n = 0;
  for (const ch of c.characters) {
    const m = ch.name.startsWith(base) ? /^(\d+)$/.exec(ch.name.slice(base.length)) : null;
    if (m !== null) n = Math.max(n, Number(m[1]));
  }
  return Array.from({ length: count }, (_, i) => `${base}${n + i + 1}`);
}

/** 把 SRD JSON 压成几行，避免整份 JSON 进上下文 */
export function formatSrd(kind: 'monsters' | 'spells', data: Record<string, unknown>): string {
  const text = (v: unknown): string => (Array.isArray(v) ? v.join(' ') : String(v ?? ''));
  if (kind === 'spells') {
    return [
      `${text(data.name)}｜${text(data.level)} 环 ${text((data.school as { name?: string } | undefined)?.name)}`,
      `施法时间 ${text(data.casting_time)}，距离 ${text(data.range)}，持续 ${text(data.duration)}${data.concentration === true ? '（专注）' : ''}`,
      text(data.desc).slice(0, 900),
      data.higher_level ? `升环：${text(data.higher_level).slice(0, 300)}` : '',
    ].filter(Boolean).join('\n');
  }
  const ac = Array.isArray(data.armor_class) ? (data.armor_class[0] as { value?: number } | undefined)?.value : data.armor_class;
  const abilities = (['strength', 'dexterity', 'constitution', 'intelligence', 'wisdom', 'charisma'] as const)
    .map((k) => `${k.slice(0, 3).toUpperCase()} ${String(data[k] ?? '?')}`).join(' ');
  const named = (v: unknown, max: number): string => (Array.isArray(v)
    ? v.map((a) => `${String((a as { name?: string }).name)}: ${String((a as { desc?: string }).desc ?? '')}`).join('\n').slice(0, max)
    : '');
  return [
    `${text(data.name)}｜${text(data.size)} ${text(data.type)}，CR ${text(data.challenge_rating)}`,
    `AC ${String(ac)}，HP ${text(data.hit_points)}（${text(data.hit_points_dice)}）`,
    abilities,
    named(data.special_abilities, 600),
    named(data.actions, 900),
  ].filter(Boolean).join('\n');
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
      const result = fn(c, adventure);
      const isRehearsal = wasRehearsal || c.initiative?.rehearsal === true;
      // 停团写卡只记人物变化；演练/梦境战斗不触发真实剧情条件，也不把演练阵亡/击杀写进永久账本。
      const story = c.active && !isRehearsal ? afterChange(c, adventure) : [];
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

  /** 豁免结果的逐人行：立即结算和落账共用 */
  const saveOutcomeLines = (outcomes: readonly SaveOutcome[]): string[] => outcomes.map((o) => {
    if (o.skipped !== undefined) return `- ${o.name}：${o.skipped}，跳过`;
    const verdict = o.saved === undefined ? '' : ` → ${o.saved ? '成功' : '失败'}`;
    const nat = o.detail?.startsWith('自动失败') ? '' : (o.natural === 20 ? '（天然 20）' : (o.natural === 1 ? '（天然 1）' : ''));
    const dmg = o.damage === undefined
      ? ''
      : `，${o.defense !== undefined ? `${DEFENSE_NAMES[o.defense]} ` : ''}受 ${o.damage}${o.change !== undefined ? `；${hpLine(o.change)}` : ''}`;
    const cond = o.conditions !== undefined ? `，得「${o.conditions.join('、')}」` : '';
    const immune = o.immuneConditions !== undefined ? `，免疫「${o.immuneConditions.join('、')}」` : '';
    return `- ${o.name} ${o.detail ?? ''}${verdict}${nat}${dmg}${cond}${immune}`;
  });

  /**
   * reroll="d20"：只换那颗 d20（优劣势照旧再掷两颗），修正、祝福骰、已用的反应加减都保留；
   * 旧结果作废、必须用新的，不提供保留选项。攻击的伤害跟着作废（重击与否可能变了），落账前按新结果重掷。
   */
  const rerollAttack = (c: Campaign, p: PendingAttack, exec: Exec): string => {
    const modifier = p.modifier ?? p.total - p.natural;
    const r = rollD20(modifier, p.advantage ?? 'none', service.roller, { elvenAccuracy: p.elvenAccuracy === true });
    const id = rollId(c, exec);
    const old = p.rollDetail;
    Object.assign(p, { natural: r.natural, total: r.total, rollDetail: r.detail, crit: r.natural >= (p.critThreshold ?? 20) });
    delete p.rawDamage;
    delete p.damageDetail;
    for (const rider of p.riders ?? []) {
      delete rider.rawDamage;
      delete rider.detail;
    }
    return `重掷 #R${id}：${old} 作废 → ${r.detail}`;
  };
  const rerollCheck = (c: Campaign, entry: PendingD20, exec: Exec): string => {
    if (entry.autoFailed !== undefined) throw new Error('自动失败的豁免没有骰子可重掷');
    const r = rollD20(entry.modifier, entry.advantage, service.roller);
    const id = rollId(c, exec);
    const old = entry.detail;
    Object.assign(entry, { natural: r.natural, total: r.total, detail: r.detail });
    return `${entry.name} 重掷 #R${id}：${old} 作废 → ${r.detail}`;
  };

  /** 豁免/检定落账：带伤害或失败状态的按效果结算，单纯检定只报最终成败（若为专注豁免且失败，自动打断专注） */
  const settleCheck = (c: Campaign, p: PendingCheck): string[] => {
    if (p.damage === undefined && (p.onFail?.length ?? 0) === 0) {
      const out = [`落账：${pendingState(p)}。按这个结果演。`];
      if (p.concentrationCheck === true && p.dc !== undefined) {
        for (const r of p.rolls) {
          if (r.total + r.mod < p.dc) {
            const broken = [
              ...breakConcentration(c, r.name, '专注豁免失败'),
              ...checkAllAirborneCrashes(c, service.roller, service.globalEffects()),
            ];
            if (broken.length > 0) out.push(`专注中断：${broken.join('；')}`);
          }
        }
      }
      return out;
    }
    const saves: RolledSave[] = p.rolls.map((r) => ({
      name: r.name,
      natural: r.natural,
      total: r.total + r.mod,
      detail: r.mod !== 0 ? `${r.detail}，反应 ${r.mod > 0 ? '+' : ''}${r.mod} = ${r.total + r.mod}` : r.detail,
      ...(r.defense !== undefined ? { defense: r.defense } : {}),
      ...(r.autoFailed !== undefined ? { autoFailed: r.autoFailed } : {}),
    }));
    const outcomes = applySaveEffect(c, saves, {
      ...(p.dc !== undefined ? { dc: p.dc } : {}),
      ...(p.damage !== undefined ? { damage: Math.max(0, p.damage.total + p.damageMod), onSave: p.damage.onSave } : {}),
      ...(p.damage?.type !== undefined ? { damageType: p.damage.type } : {}),
      ...(p.onFail !== undefined ? { onFail: p.onFail } : {}),
      ...(p.concentrationSource !== undefined ? { concentrationSource: p.concentrationSource } : {}),
      effectSource: p.effectSource,
      ongoing: p.ongoing,
      globalEffects: service.globalEffects(),
      ...(p.failRounds !== undefined ? { failRounds: p.failRounds } : {}),
      roller: service.roller,
    });
    return [`落账：${describePending(p)}`, ...saveOutcomeLines(outcomes)];
  };

  /** 从职业/备注推断施法关键属性（智力/感知/魅力），供法术反制高环检定使用 */
  const inferCastingAbility = (ch: Character): Ability => {
    const cls = `${ch.className ?? ''} ${ch.notes ?? ''}`;
    if (/法师|奇械师|wizard|artificer/i.test(cls)) return 'int';
    if (/牧师|德鲁伊|游侠|cleric|druid|ranger/i.test(cls)) return 'wis';
    if (/术士|邪术师|吟游诗人|诗人|圣武士|sorcerer|warlock|bard|paladin/i.test(cls)) return 'cha';
    let best: Ability = 'int';
    for (const ab of ['wis', 'cha'] as const) {
      if (ch.abilities[ab] > ch.abilities[best]) best = ab;
    }
    return best;
  };

  /** dnd_apply 处理待结算的部分：先改数值、记不用，最后才落账。reopened：重掷后有新的人能反应，要重发按钮 */
  const resolvePending = (c: Campaign, args: Record<string, unknown>, exec: Exec): { text: string; reopened: boolean } => {
    const p = requirePending(c);
    const named = requireCharacter(c, String(args.target ?? ''));
    const reaction = args.reaction as Record<string, unknown> | undefined;
    const rxNameRaw = reaction !== undefined ? str(reaction.name) ?? '反应' : undefined;
    const isCounterReaction = reaction !== undefined && (reaction.counterspell === true || (rxNameRaw !== undefined && isCounterspellReaction(rxNameRaw)));
    // 攻击按被打的人对账；豁免/检定按掷骰的人（法术反制与整笔结算也兼容施法者名）
    const entry = p.kind === 'roll'
      ? (p.rolls.find((r) => r.name === named.name) ?? (named.name === p.attacker ? p.rolls[0] : undefined))
      : undefined;
    if (p.kind === 'attack' && named.name !== p.target && !(isCounterReaction && named.name === p.attacker)) {
      throw new Error(`待结算这笔打的是 ${p.target}，不是 ${named.name}`);
    }
    if (p.kind === 'spell' && named.name !== p.target && named.name !== p.attacker) {
      throw new Error(`待结算这笔施放的是 ${p.attacker}（目标 ${p.target}），不是 ${named.name}`);
    }
    if (p.kind === 'roll' && entry === undefined) {
      throw new Error(`待结算这笔掷骰的是 ${p.rolls.map((r) => r.name).join('、')}，没有 ${named.name}：target 填被改的那个掷骰人`);
    }
    const dmOverride = args.dm_override === true || reaction?.dm_override === true;
    if (args.ask_reactions !== undefined) {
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
    if (args.cancel === true) {
      clearPendingRoll(c);
      pushLog(c, `${describePending(p)}作废`);
      return { text: `${describePending(p)}作废，没有落账。已经花掉的资源不退：整件事不该发生的话用 dnd_undo roll=R${p.seq}。`, reopened: false };
    }
    let reopened = false;
    const lines: string[] = [];
    const declineNames = (strList(args.decline) ?? []).map((name) => requireCharacter(c, name).name);
    if (reaction !== undefined && declineNames.length > 0 && !dmOverride) {
      const reactorCandidate = findCharacter(c, String(reaction.by ?? ''));
      const isRealPlayerReaction = reactorCandidate !== undefined
        && reactorCandidate.kind === 'pc'
        && reactorCandidate.playerId !== undefined
        && !isDmDelegated(reactorCandidate);
      if (isRealPlayerReaction) {
        const skippedPeers = declineNames.filter((name) => {
          if (name === reactorCandidate.name || p.declined.includes(name)) return false;
          const peer = findCharacter(c, name);
          return peer !== undefined && peer.kind === 'pc' && peer.playerId !== undefined && !isDmDelegated(peer);
        });
        if (skippedPeers.length > 0) {
          throw new Error(
            `多个反应可共存叠加：正在结算 ${reactorCandidate.name} 的反应，不能在同一次调用里顺手替尚未表态的 ${skippedPeers.join('、')} decline；`
            + `请先只结算 ${reactorCandidate.name}（不要传 decline 与 settle），播报改后局面后等 ${skippedPeers.join('、')} 本人决定。`,
          );
        }
      }
    }
    for (const name of declineNames) declineReaction(p, name, { dmOverride });

    if (reaction !== undefined) {
      const name = rxNameRaw ?? '反应';
      const reactor = findReactor(c, p, String(reaction.by ?? ''), name, { dmOverride });
      const def = reactionsOf(reactor).find((r) => sameReactionName(r.name, name));
      const hadActiveGrant = p.claimed.some((r) => r.character === reactor.name && sameReactionName(r.reaction, name) && typeof r.authorization === 'string' && r.authorization.length > 0);
      assertReactionAuthorized(p, reactor, name, reaction.authorization, { dmOverride });
      if (args.declared_by !== undefined && !dmOverride) assertDeclaredByOwner(reactor, { declaredBy: memberId(exec, args.declared_by, 'declared_by'), recentSenders: sendersOf(exec) }, '反应');
      const usedDmOverride = dmOverride && reactor.kind === 'pc' && reactor.playerId !== undefined && !isDmDelegated(reactor) && !hadActiveGrant;
      if (isShieldReaction(name) && hasActiveShield(c, reactor)) {
        throw new Error(`${reactor.name} 的「护盾术」已在生效中（+5 AC 且免疫魔法飞弹，持续至自己下回合开始），无需重复施放，未扣减法术位与反应`);
      }

      const explicitSpend = str(reaction.spend);
      const rawAmount = int(reaction.spend_amount) ?? def?.cost ?? 1;
      const spendAmount = Math.max(1, rawAmount);
      let spendKey = explicitSpend ?? def?.resource;
      const minSlot = minReactionSpellSlot(name);
      const reqSlot = spendKey !== undefined ? parseSlotLevel(spendKey) : undefined;
      if (spendKey !== undefined && explicitSpend === undefined && reactor.resources?.[spendKey] === undefined && minSlot !== undefined) {
        spendKey = undefined;
      }
      if (spendKey !== undefined && explicitSpend === undefined && reactor.resources?.[spendKey] !== undefined && reactor.resources[spendKey]!.current < spendAmount) {
        if (reqSlot !== undefined && minSlot !== undefined) {
          const higher = availableSpellSlots(reactor, Math.max(reqSlot, minSlot))[0];
          if (higher !== undefined) spendKey = higher.key;
        }
      }
      const reqSpellSlotLevel = int(reaction.slot_level) ?? minSlot;
      if (spendKey === undefined && explicitSpend === undefined && reqSpellSlotLevel !== undefined) {
        const candidates = availableSpellSlots(reactor, reqSpellSlotLevel);
        const exactMatch = int(reaction.slot_level) !== undefined
          ? candidates.find((s) => s.level === int(reaction.slot_level))
          : candidates[0];
        if (exactMatch !== undefined) spendKey = exactMatch.key;
        else if (Object.keys(reactor.resources ?? {}).some((k) => parseSlotLevel(k) !== undefined)) {
          throw new Error(`${reactor.name} 没有可用的 ${reqSpellSlotLevel} 环及以上法术位`);
        }
      }
      const spent = spendKey === undefined ? undefined : useResource(c, reactor.name, spendKey, spendAmount);
      const effects: string[] = [];
      let reactionSpellWarn: string | undefined;
      if (is5r(c) && spent !== undefined && c.initiative?.order[c.initiative.turn]?.name === reactor.name) {
        const spentSlotLv = parseSlotLevel(spent.key);
        if (spentSlotLv !== undefined) {
          reactionSpellWarn = recordTurnSpellCast(ensureTurnState(c), reactor.name, name, spentSlotLv, 'reaction', { ruleset: '5r', spentSlot: true });
        }
      }

      const wantsCounterspell = reaction.counterspell === true || isCounterspellReaction(name);
      if (wantsCounterspell) {
        if (p.countered === true) {
          throw new Error(`${describePending(p)}已经被 ${p.counteredBy} 反制了`);
        }
        if (is5r(c)) {
          const targetCaster = requireCharacter(c, p.attacker);
          const explicitAb = str(reaction.spell_ability);
          const ab = explicitAb !== undefined ? parseAbility(explicitAb) : inferCastingAbility(reactor);
          if (ab === undefined) throw new Error(`未知施法属性「${explicitAb}」`);
          const dc = int(reaction.save_dc) ?? (8 + proficiencyBonus(reactor.level) + abilityModifier(reactor.abilities[ab]));
          const saveMods = computeSaveStateMods(targetCaster, 'con', {
            campaign: c,
            globalEffects: service.globalEffects(),
            vsTags: ['法术反制', 'counterspell'],
          });
          const checkId = rollId(c, exec);
          let saved = false;
          let saveDesc = '';
          if (saveMods.autoFail) {
            saved = false;
            saveDesc = `自动失败（${saveMods.autoFailReason ?? '状态限制'}）`;
          } else {
            let autoDiceTotal = 0;
            const autoDiceDetails: string[] = [];
            for (const expr of saveMods.autoDice) {
              const m = /^([+-])(.+)$/.exec(expr)!;
              const r = rollExpression(m[2]!, service.roller);
              autoDiceTotal += m[1] === '-' ? -r.total : r.total;
              autoDiceDetails.push(`${m[1]}${r.detail}`);
            }
            const mod = checkModifier(targetCaster, 'save', 'con') + saveMods.flatBonus + autoDiceTotal;
            const roll = rollD20(mod, saveMods.advantage, service.roller);
            saved = roll.total >= dc;
            const modSummary = formatStateModSummary(
              saveMods.advReasons,
              saveMods.disadvReasons,
              saveMods.advantage,
              [...saveMods.flatBonusReasons, ...autoDiceDetails],
            );
            saveDesc = `${roll.detail}${modSummary !== undefined ? ` ${modSummary}` : ''}`;
          }
          const dcLabel = reactor.kind === 'monster' ? '' : `（DC ${dc}）`;
          if (!saved) {
            p.countered = true;
            p.counteredBy = reactor.name;
            let slotNote: string;
            if (p.casterSpentSlot !== undefined) {
              const refunded = restoreResource(c, targetCaster.name, p.casterSpentSlot.key, p.casterSpentSlot.amount);
              p.casterSlotRefunded = true;
              slotNote = `已自动退还 ${targetCaster.name} 的「${refunded.key}」（${refunded.before}→${refunded.resource.current}/${refunded.resource.max}）`;
            } else {
              slotNote = `按 5R 规则不消耗 ${targetCaster.name} 的法术位（本次未预扣，请勿扣除）`;
            }
            effects.push(`5R 法术反制${dcLabel}：${targetCaster.name} 体质豁免 ${saveDesc} → 失败，原法术失效；${slotNote} #R${checkId}`);
          } else {
            effects.push(`5R 法术反制${dcLabel}：${targetCaster.name} 体质豁免 ${saveDesc} → 成功，未被反制，法术继续生效 #R${checkId}`);
          }
        } else {
          const castSlot = int(reaction.slot_level) ?? (spent !== undefined ? parseSlotLevel(spent.key) : undefined) ?? 3;
          const targetSpellLevel = p.spellLevel;
          if (targetSpellLevel === undefined || targetSpellLevel <= castSlot) {
            p.countered = true;
            p.counteredBy = reactor.name;
            effects.push(`${castSlot} 环法术反制自动成功，${describePending(p)}失效`);
          } else {
            const dc = 10 + targetSpellLevel;
            const explicitAb = str(reaction.spell_ability);
            const ab = explicitAb !== undefined ? parseAbility(explicitAb) : inferCastingAbility(reactor);
            if (ab === undefined) throw new Error(`未知施法属性「${explicitAb}」`);
            const jackOfAllTrades = /诗人|吟游诗人|bard/i.test(reactor.className ?? '') && reactor.level >= 2
              ? Math.floor(proficiencyBonus(reactor.level) / 2)
              : 0;
            const mod = abilityModifier(reactor.abilities[ab]) + jackOfAllTrades;
            const checkId = rollId(c, exec);
            const roll = rollD20(mod, 'none', service.roller);
            const ok = roll.total >= dc;
            if (ok) {
              p.countered = true;
              p.counteredBy = reactor.name;
            }
            effects.push(`${ABILITY_NAMES[ab]}检定 ${roll.detail}（${ok ? '反制成功，目标法术失效' : '未达反制要求，法术继续生效'} #R${checkId}）`);
          }
        }
      }

      const reroll = str(reaction.reroll);
      if (reroll !== undefined) {
        if (p.kind !== 'attack' && p.kind !== 'roll') throw new Error('当前待结算窗口不支持重掷 d20');
        if (reroll.toLowerCase() !== 'd20') throw new Error('reroll 只支持 "d20"：整颗 d20 重掷，必须用新结果');
        effects.push(p.kind === 'attack' ? rerollAttack(c, p, exec) : rerollCheck(c, entry!, exec));
      }
      const attackMod = str(reaction.attack_mod);
      if (attackMod !== undefined) {
        if (p.kind !== 'attack' && p.kind !== 'roll') throw new Error('当前待结算窗口不支持 attack_mod');
        const r = signedRoll(attackMod, service.roller);
        if (p.kind === 'attack') p.attackMod += r.total;
        else entry!.mod += r.total;
        effects.push(`${p.kind === 'attack' ? '攻击' : `${entry!.name} 的骰`} ${r.detail}`);
      }
      let acMod = int(reaction.ac_mod);
      if (acMod === undefined && isShieldReaction(name) && p.kind === 'attack') {
        acMod = 5;
      }
      if (acMod !== undefined) {
        if (p.kind !== 'attack') throw new Error('ac_mod 只对攻击有用；豁免/检定用 attack_mod 加减那一骰');
        p.acMod += acMod;
        if (reactor.name === p.target && isShieldReaction(name) && acMod === 5) {
          activateShield(c, reactor);
        }
        effects.push(`AC ${acMod >= 0 ? '+' : ''}${acMod}`);
      }
      if (isShieldReaction(name) && p.kind === 'spell' && p.effect.kind === 'magic_missile') {
        p.shieldedTargets = [...new Set([...(p.shieldedTargets ?? []), reactor.name])];
        activateShield(c, reactor);
        effects.push('护盾术完全挡下魔法飞弹并 +5 AC 至下回合开始');
      }
      if (isAbsorbElementsReaction(name)) {
        upsertActiveState(c, reactor, { name: '吸收元素', source: reactor.name, roundsLeft: 1, expires: 'start_of_source_turn' });
        effects.push('吸收元素生效至下回合开始');
      }
      const damageMod = str(reaction.damage_mod);
      if (damageMod !== undefined) {
        if (p.kind === 'spell') throw new Error('法术反制窗口不支持 damage_mod');
        if (p.kind === 'roll' && p.damage === undefined) throw new Error('这笔没有伤害，damage_mod 用不上');
        const r = signedRoll(damageMod, service.roller);
        p.damageMod += r.total;
        effects.push(`伤害 ${r.detail}`);
      }
      const counter = def?.counter === true && p.kind === 'attack';
      const effect = effects.join('，') || (counter ? '反手打回去' : '无数值变化');
      const consumedReaction = c.initiative !== undefined && consumesReaction(c, p, reactor.name, name);
      p.used.push({
        by: reactor.name,
        name,
        effect,
        ...(spent !== undefined ? { spendKey: spent.key, spendAmount } : {}),
        ...(consumedReaction ? { consumedReaction: true } : {}),
      });
      p.claimed = p.claimed.filter((o) => o.character !== reactor.name);
      if (consumedReaction) {
        const state = requireInitiative(c);
        spendReaction(c, reactor.name);
        if (counter) (state.counterAttacks ??= []).push({ by: reactor.name, target: p.attacker, name });
      }
      pushLog(c, `${reactor.name} 用「${name}」（${effect}${usedDmOverride ? '，DM覆盖授权' : ''}）`);
      const spentSuffix = spent !== undefined ? `，用掉「${spent.key}」${spent.before}→${spent.resource.current}/${spent.resource.max}` : '';
      const overrideSuffix = usedDmOverride ? '（DM 覆盖授权，请在回复中简要说明原因）' : '';
      lines.push(`${reactor.name} 用「${name}」：${effect}${spentSuffix}${overrideSuffix}`);
      if (reactionSpellWarn !== undefined) lines.push(reactionSpellWarn);
      if (wantsCounterspell && reactor.kind !== 'monster') {
        lines.push(...hostileSpellcasterHints(c, reactor, { kind: 'spell', spellName: name }));
      }
      if (counter) {
        lines.push(`${name} 是一次新的攻击，不改这笔的数字：这笔落账之后，用 dnd_check character=${reactor.name} type=attack target=${p.attacker} reaction=true 结算还击（还击不打中也不影响这笔）。`);
      }
      // 重掷后成败变了：谁能反应要按新结果重算（没中了尖刻言语就用不上；变成命中了就有人能用）
      if (reroll !== undefined && p.kind === 'attack') {
        const fresh = refreshReactors(c, p);
        if (fresh.length > 0) {
          p.at = Date.now();
          reopened = true;
          lines.push(`按新结果 ${fresh.map((r) => `${r.character}·${r.reaction}`).join('、')} 也能反应了，窗口重开，先问他们。`);
        }
      }
    }

    // 未命中被改成命中（或重掷作废了旧伤害）时，这时才有伤害可掷
    if (p.kind === 'attack' && p.countered !== true && pendingHit(p) && p.rawDamage === undefined) {
      const attacker = requireCharacter(c, p.attacker);
      const weapon = p.weapon === undefined ? undefined : findWeapon(attacker, p.weapon);
      const expression = attackExpression(attacker, weapon, p.extraDamage, { omitPositiveAbilityMod: p.cleaveStrike === true });
      const effectiveCrit = p.crit || p.autoCritOnHit === true;
      if (expression === undefined) {
        lines.push('命中，但没有伤害表达式：落账后用 dnd_roll 掷伤害（重击骰子翻倍）再 dnd_apply 扣血。');
      } else {
        const dmg = rollAttackDamage(attacker, weapon, expression, effectiveCrit, service.roller, rulesetOf(c));
        p.rawDamage = dmg.total;
        p.damageDetail = dmg.detail;
        for (const rider of p.riders ?? []) {
          if (rider.critOnly === true && !effectiveCrit) {
            delete rider.rawDamage;
            delete rider.detail;
            continue;
          }
          if (rider.rawDamage === undefined) {
            const rr = rollExpression(!rider.critOnly && effectiveCrit ? critExpression(rider.expression) : rider.expression, service.roller);
            rider.rawDamage = rr.total;
            rider.detail = rr.detail;
          }
        }
        const activeRiders = (p.riders ?? []).filter((r) => !r.critOnly || effectiveCrit);
        const riderInfo = activeRiders.length > 0
          ? `；附伤 ${activeRiders.map((r) => `${r.label} ${r.detail ?? r.rawDamage} ${r.damageType}`).join(' + ')}`
          : '';
        lines.push(`现在命中${effectiveCrit ? '（重击）' : ''}，伤害 ${dmg.detail}${riderInfo}`);
      }
    }

    // 改命中反应全部答复后，若最终仍命中且有伤害，解锁受伤后反应（迷雾逃生、炼狱叱喝等）
    if (p.kind === 'attack' && p.countered !== true && waitingOn(p).length === 0) {
      const postDamage = unlockDamagedReactors(c, p);
      if (postDamage.length > 0) {
        p.at = Date.now();
        reopened = true;
        lines.push(pendingState(p));
        lines.push(`命中已确认，现在询问受伤后反应：${postDamage.map((r) => `${r.character}·${r.reaction}`).join('、')}。先停下等本人答复，再 settle=true 落账。`);
        lines.push(SECRET_NOTE);
        return { text: lines.join('\n'), reopened };
      }
    }

    if (args.settle !== true) {
      const waiting = waitingOn(p);
      lines.push(pendingState(p));
      if (waiting.length > 0) {
        const claimedWaiting = waiting
          .map((name) => p.claimed.find((r) => r.character === name && typeof r.authorization === 'string' && r.authorization.length > 0))
          .filter((r): r is ReactorOption => r !== undefined);
        const unclaimedWaiting = waiting.filter((name) => !claimedWaiting.some((r) => r.character === name));
        const unclaimedRealPlayers = unclaimedWaiting.filter((name) =>
          p.reactors.some((r) => r.character === name && r.npc !== true && r.dmManaged !== true),
        );
        if (reaction !== undefined && unclaimedRealPlayers.length > 0 && p.countered !== true) {
          p.at = Date.now();
          reopened = true;
        }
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
        lines.push(parts.join(''));
      } else {
        lines.push(`都答复了：报完结果就 dnd_apply target=${p.target} settle=true 落账。`);
      }
      lines.push(SECRET_NOTE);
      return { text: lines.join('\n'), reopened };
    }

    assertWindowClosed(p);
    clearPendingRoll(c);
    // 兜底：若受伤后反应曾被提前记账，但后续反应使本次攻击未命中、0 伤害或被反制，自动退回其资源与反应名额
    if (p.kind === 'attack' && (p.countered === true || !pendingHit(p) || (p.rawDamage !== undefined && Math.max(0, p.rawDamage + p.damageMod) <= 0))) {
      for (const u of [...p.used]) {
        const ch = findCharacter(c, u.by);
        const def = ch === undefined ? undefined : reactionsOf(ch).find((r) => r.name === u.name);
        if (!isDamagedReaction({ name: u.name, ...(def?.when !== undefined ? { when: def.when } : {}) })) continue;
        if (u.spendKey !== undefined && ch !== undefined) restoreResource(c, ch.name, u.spendKey, u.spendAmount ?? 1);
        if (u.consumedReaction) restoreReaction(c, u.by);
        p.used = p.used.filter((item) => item !== u);
        lines.push(`本次未造成伤害，已自动退回 ${u.by} 的「${u.name}」${u.spendKey !== undefined ? `资源（${u.spendKey}）与` : ''}反应名额。`);
      }
    }
    const usedNote = p.used.length > 0
      ? `（反应明细：${p.used.map((u) => `${u.by}「${u.name}」${u.effect}`).join('；')}）`
      : '';
    if (p.used.length > 0 && reaction === undefined) {
      lines.push(`本笔反应汇总：${p.used.map((u) => `${u.by}「${u.name}」${u.effect}`).join('；')}（回复群聊时务必报出反应骰点数，勿漏报）`);
    }
    if (p.countered === true) {
      pushCombatLedger(c, `${describePending(p)}被 ${p.counteredBy} 反制失效${usedNote}`, p.seq);
      const slotMsg = is5r(c)
        ? (p.casterSlotRefunded === true ? '5R 规则：已自动退还目标法术位' : '5R 规则：不消耗施法者法术位，请勿扣除')
        : '施法者已消耗的法术位不退还';
      lines.push(`${describePending(p)}已被 ${p.counteredBy} 反制失效，没有产生任何效果（${slotMsg}）。`);
    } else if (p.kind === 'spell') {
      if (p.effect.kind === 'zone') {
        const { zone, broken, affected } = upsertBattleZone(c, p.effect.zoneInput);
        pushCombatLedger(c, `${p.attacker}→放置区域「${zone.name}」${usedNote}`, p.seq);
        lines.push(`已放置持续区域：${formatZoneSummary(zone)}`);
        if (affected.length > 0) lines.push(`当前处于区域内的单位：${affected.join('、')}`);
        if (broken.length > 0) lines.push(...broken);
        if (p.effect.spellWarn !== undefined) lines.push(p.effect.spellWarn);
      } else if (p.effect.kind === 'state') {
        const st = p.effect;
        const globalEffects = service.globalEffects();
        const broken = st.concentration
          ? [...breakConcentration(c, p.attacker, `改换专注为「${st.stateName}」`), ...checkAllAirborneCrashes(c, service.roller, globalEffects)]
          : [];
        const applied: string[] = [];
        for (const tn of st.targets) {
          const tCh = findCharacter(c, tn);
          if (tCh === undefined) continue;
          if (st.ongoing !== undefined) {
            const result = applyEffectConditions(c, tCh, st.conditions ?? [st.stateName], {
              source: p.attacker, concentration: st.concentration, roundsLeft: st.rounds, expires: st.expires,
              hitBonus: st.hitBonus, acBonus: st.acBonus, slotLevel: st.slotLevel, saveDc: st.saveDc,
              ongoing: st.ongoing, replaceConcentration: false, globalEffects, roller: service.roller,
            });
            if (result.applied.length > 0) applied.push(tCh.name);
            if (result.immune.length > 0) lines.push(`${tCh.name} 免疫「${result.immune.join('、')}」`);
            continue;
          }
          const up = upsertActiveState(c, tCh, {
            name: st.stateName,
            source: p.attacker,
            ...(st.concentration ? { concentration: true } : {}),
            ...(st.rounds !== undefined ? { roundsLeft: st.rounds } : {}),
            ...(st.expires !== undefined ? { expires: st.expires } : {}),
            ...(st.hitBonus !== undefined ? { hitBonus: st.hitBonus } : {}),
            ...(st.acBonus !== undefined ? { acBonus: st.acBonus } : {}),
            ...(st.slotLevel !== undefined ? { slotLevel: st.slotLevel } : {}),
            ...(st.saveDc !== undefined ? { saveDc: st.saveDc } : {}),
          }, { replaceConcentration: false, globalEffects });
          broken.push(...up.broken);
          if (up.immune) lines.push(`${tCh.name} 免疫「${st.stateName}」`);
          else applied.push(tCh.name);
        }
        broken.push(...checkAllAirborneCrashes(c, service.roller, globalEffects));
        pushCombatLedger(c, `${p.attacker}→「${st.stateName}」生效(${applied.join('、')})${usedNote}`, p.seq);
        lines.push(`「${st.stateName}」生效，已挂载至「${applied.join('、')}」`);
        if (broken.length > 0) lines.push(...broken);
        if (st.warnings?.length) lines.push(...st.warnings);
      } else {
        const mm = p.effect;
        const shielded = new Set(p.shieldedTargets ?? []);
        const appliedSummary: string[] = [];
        for (const entryItem of mm.targets) {
          const tCh = findCharacter(c, entryItem.name);
          if (shielded.has(entryItem.name) || (tCh !== undefined && hasActiveShield(c, tCh))) {
            lines.push(`${entryItem.name} 有「护盾术」保护，完全免疫「${p.spellName}」伤害`);
            appliedSummary.push(`${entryItem.name}护盾免疫`);
            continue;
          }
          if (tCh === undefined || tCh.conditions.includes('死亡')) continue;
          const finalDmg = saveDamage(entryItem.damage, false, 'half', entryItem.defense);
          const change = applyDamage(c, tCh.name, finalDmg, { damageType: mm.damageType, roller: service.roller, globalEffects: service.globalEffects() });
          lines.push(`${hpLine(change)}${entryItem.defense !== undefined ? `（${DEFENSE_NAMES[entryItem.defense]}）` : ''}`);
          appliedSummary.push(`${tCh.name}受${finalDmg}`);
        }
        pushCombatLedger(c, `${p.attacker}→「${p.spellName}」落账：${appliedSummary.join('、')}${usedNote}`, p.seq);
      }
    } else if (p.kind === 'roll') {
      lines.push(...settleCheck(c, p));
    } else if (!pendingHit(p)) {
      pushCombatLedger(c, `${p.attacker}→${p.target} 落账：未命中${usedNote}`, p.seq);
      lines.push(`${p.attacker}→${p.target} 落账：未命中，没有扣血。`);
      if (p.mastery !== undefined) {
        const attackerCh = findCharacter(c, p.attacker);
        const targetCh = findCharacter(c, p.target);
        if (attackerCh !== undefined && targetCh !== undefined) {
          lines.push(...settleWeaponMastery(c, {
            attacker: attackerCh,
            target: targetCh,
            mastery: p.mastery,
            ability: p.masteryAbility,
            hit: false,
            ...(p.damageType !== undefined ? { damageType: p.damageType } : {}),
            ...(p.defense !== undefined ? { explicitDefense: p.defense } : {}),
            ...(p.skipMastery === true ? { skipMastery: true } : {}),
            ...(p.cleaveStrike === true ? { cleaveStrike: true } : {}),
            roller: service.roller,
            globalEffects: service.globalEffects(),
          }));
        }
      }
    } else if (p.rawDamage !== undefined) {
      const effectiveCrit = p.crit || p.autoCritOnHit === true;
      const raw = Math.max(0, p.rawDamage + p.damageMod);
      const amount = saveDamage(raw, false, 'half', p.defense);
      const settledRiders = (p.riders ?? []).filter((r) => !r.critOnly || effectiveCrit);
      pushCombatLedger(c, `${p.attacker}→${p.target} 落账：受 ${amount}${settledRiders.length > 0 ? ` + 附伤(${settledRiders.map((r) => `${r.label}`).join('+')})` : ''}${usedNote}`, p.seq);
      lines.push(`${p.attacker}→${p.target} 落账：${p.defense !== undefined ? `${DEFENSE_NAMES[p.defense]} ` : ''}受 ${amount}`);
      lines.push(...settleAttackDamage(c, p.attacker, p.target, raw, effectiveCrit, p.damageType, p.defense, p.onHit, service.roller, p.riders ?? [], service.globalEffects()).lines);
      if (p.mastery !== undefined) {
        const attackerCh = findCharacter(c, p.attacker);
        const targetCh = findCharacter(c, p.target);
        if (attackerCh !== undefined && targetCh !== undefined) {
          lines.push(...settleWeaponMastery(c, {
            attacker: attackerCh,
            target: targetCh,
            mastery: p.mastery,
            ability: p.masteryAbility,
            hit: true,
            ...(p.damageType !== undefined ? { damageType: p.damageType } : {}),
            ...(p.defense !== undefined ? { explicitDefense: p.defense } : {}),
            ...(p.skipMastery === true ? { skipMastery: true } : {}),
            ...(p.cleaveStrike === true ? { cleaveStrike: true } : {}),
            roller: service.roller,
            globalEffects: service.globalEffects(),
          }));
        }
      }
    } else {
      const effectiveCrit = p.crit || p.autoCritOnHit === true;
      lines.push(`${p.attacker}→${p.target} 落账：命中${effectiveCrit ? '（重击）' : ''}，用 dnd_roll 掷伤害再 dnd_apply 扣血。`);
      if (p.mastery !== undefined) {
        const attackerCh = findCharacter(c, p.attacker);
        const targetCh = findCharacter(c, p.target);
        if (attackerCh !== undefined && targetCh !== undefined) {
          lines.push(...settleWeaponMastery(c, {
            attacker: attackerCh,
            target: targetCh,
            mastery: p.mastery,
            ability: p.masteryAbility,
            hit: true,
            ...(p.damageType !== undefined ? { damageType: p.damageType } : {}),
            ...(p.defense !== undefined ? { explicitDefense: p.defense } : {}),
            ...(p.skipMastery === true ? { skipMastery: true } : {}),
            ...(p.cleaveStrike === true ? { cleaveStrike: true } : {}),
            roller: service.roller,
            globalEffects: service.globalEffects(),
          }));
        }
      }
    }
    lines.push(c.initiative !== undefined ? '继续结算这个回合；这一只行动完了再 next。' : '待结算已落账，继续探索叙述。');
    lines.push(SECRET_NOTE);
    return { text: `${lines.join('\n')}${combatLedgerSuffix(c)}`, reopened };
  };

  /**
   * dnd_check type=save 的伤害/状态/多目标结算。spendFrom：花资源的人（施法者，或没有 targets 时掷豁免的人）；
   * 来源不是角色（陷阱）时不扣资源。hold：挂起等反应（时间变幻、法术反制），不传就当场结算。
   */
  const saveEffectText = (
    c: Campaign, args: Record<string, unknown>, targets: SaveTarget[], source: string | undefined, hasSheet: boolean,
    exec: Exec, hold: ReactorOption[] | undefined,
  ): string => {
    const ability = parseAbility(String(args.ability ?? ''));
    if (ability === undefined) throw new Error(`dnd_check: 豁免要给 ability（如 敏捷），收到 ${String(args.ability ?? '')}`);
    const spendKey = str(args.spend);
    const spender = source ?? targets[0]!.name;
    if (spendKey !== undefined && !hasSheet) throw new Error(`「${spender}」不是角色卡上的人，不能 spend`);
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
    const onFail = def?.ongoing === undefined ? explicitConditions
      : [...new Map([...(def.ongoing.conditions ?? [def.name]), ...(explicitConditions ?? [])].map((name) => [normalizeCondition(name), name])).values()];
    if ((onFail?.length ?? 0) > 0 && dc === undefined) throw new Error('on_fail_conditions 要给 dc，才能判定谁失败');
    const failRounds = int(args.rounds) ?? (ongoing !== undefined ? def?.defaultRounds : undefined);
    const autoConcOnFail = def?.concentration ?? (onFail ?? []).some((cond) => isDefaultConcentrationState(c, cond, globalEffects));
    const isConcControl = (args.concentration === true || (args.concentration !== false && autoConcOnFail))
      && (onFail?.length ?? 0) > 0 && source !== undefined && hasSheet;
    const concSource = isConcControl ? source : undefined;
    const effectSource = hasSheet ? source : undefined;
    const explicitSpellLevel = int(args.spell_level);
    const actor = effectSource === undefined ? undefined : findCharacter(c, effectSource);
    if (actor !== undefined && args.reaction !== true && args.ignore_state_mods !== true) {
      const ts = ensureTurnState(c);
      assertTurnActionAllowed(ts, actor, 'action');
      if (ts?.actor === actor.name && hasCondition(actor, '迟缓术')) ts.actionUsed ??= spellName ?? '豁免型能力';
    }
    const spent = spendKey === undefined ? undefined : useResource(c, spender, spendKey);
    const slotMatch = spent === undefined ? null : /([1-9])\s*环/.exec(spent.key);
    const inferredSlotLevel = slotMatch !== null ? Number(slotMatch[1]) : undefined;
    const spellLevel = explicitSpellLevel ?? inferredSlotLevel;
    const spellWarn = slotMatch !== null && (is5r(c) || args.reaction !== true) && c.initiative?.order[c.initiative.turn]?.name === spender
      ? recordTurnSpellCast(
        ensureTurnState(c),
        spender,
        spellName ?? spent!.key,
        Number(slotMatch[1]),
        args.reaction === true ? 'reaction' : 'action',
        { ruleset: rulesetOf(c), spentSlot: true },
      )
      : undefined;
    const concBroken = concSource !== undefined
      ? [...breakConcentration(c, concSource, '施放新的专注效果'), ...checkAllAirborneCrashes(c, service.roller, service.globalEffects())]
      : [];
    const sourceCh = source !== undefined && hasSheet ? findCharacter(c, source) : undefined;
    const isSpellSave = args.is_spell !== false && sourceCh !== undefined && (
      args.is_spell === true
      || spellName !== undefined
      || spellLevel !== undefined
      || isConcControl
      || isSpellcasterCharacter(sourceCh)
    );
    const autoSpell = c.initiative !== undefined && isSpellSave && sourceCh?.kind === 'monster'
      ? eligibleSpellReactors(c, sourceCh, {
        ...(spellName !== undefined ? { spellName } : {}),
        targets: targets.map((t) => t.name),
      })
      : [];
    const effectiveHold = hold !== undefined || autoSpell.length > 0
      ? mergeReactors(hold ?? [], autoSpell)
      : undefined;
    const rolled = rollSaveEffect(c, {
      targets, ability, dc, damage, damageType, onSave, ...(onFail !== undefined ? { onFail } : {}),
      advantage: advantageOf(args.advantage), bonus: int(args.bonus), bonusDice: str(args.bonus_dice),
      ignoreStateMods: args.ignore_state_mods === true,
      ...(concSource !== undefined ? { concentrationSource: concSource } : {}),
      ...(failRounds !== undefined ? { failRounds } : {}),
      globalEffects: service.globalEffects(),
      roller: service.roller,
    });
    const id = rollId(c, exec);
    const label = `${ABILITY_NAMES[ability]}豁免`;
    const head = [
      source !== undefined ? `${source}${spellName !== undefined ? `「${spellName}」` : ' 的效果'}：` : '',
      label,
      rolled.damageRoll !== undefined
        ? `，伤害 ${rolled.damageRoll.detail}${damageType ? ` ${damageType}` : ''}（成功${onSave === 'none' ? '无伤' : '减半'}）`
        : '',
      onFail !== undefined && onFail.length > 0 ? `，失败得「${onFail.join('、')}」${concSource !== undefined ? `（${concSource}专注）` : ''}` : '',
      ` #R${id}`,
    ].join('');
    const lines = [head, ...concBroken, ...(spellWarn !== undefined ? [spellWarn] : [])];
    const spentLine = spent === undefined ? undefined : `用掉「${spent.key}」，剩 ${spent.resource.current}/${spent.resource.max}`;

    if (effectiveHold !== undefined) {
      const rolls: PendingD20[] = rolled.saves.flatMap((s) => (s.skipped !== undefined || s.total === undefined
        ? []
        : [{
          name: s.name, natural: s.natural ?? 0, modifier: s.modifier ?? 0, advantage: s.advantage ?? 'none', total: s.total, detail: s.detail ?? '', mod: 0,
          ...(s.defense !== undefined ? { defense: s.defense } : {}),
          ...(s.autoFailed !== undefined ? { autoFailed: s.autoFailed } : {}),
        }]));
      const first = rolls[0];
      if (first === undefined) throw new Error('没有能掷豁免的目标，不用挂起');
      const p: PendingCheck = {
        kind: 'roll', seq: id, at: Date.now(), attacker: source ?? first.name, target: first.name, label, rolls,
        ...(dc !== undefined ? { dc } : {}),
        ...(rolled.damageRoll !== undefined
          ? { damage: { total: rolled.damageRoll.total, detail: rolled.damageRoll.detail, onSave, ...(damageType !== undefined ? { type: damageType } : {}) } }
          : {}),
        ...(onFail !== undefined && onFail.length > 0 ? { onFail } : {}),
        ...(concSource !== undefined ? { concentrationSource: concSource } : {}),
        ...(effectSource !== undefined ? { effectSource } : {}),
        ...(ongoing !== undefined ? { ongoing } : {}),
        ...(failRounds !== undefined ? { failRounds } : {}),
        ...(spellName !== undefined ? { spellName } : {}),
        ...(spellLevel !== undefined ? { spellLevel } : {}),
        ...(spent !== undefined && slotMatch !== null && spender === (source ?? first.name)
          ? { casterSpentSlot: { key: spent.key, amount: 1 } }
          : {}),
        damageMod: 0, reactors: effectiveHold, declined: [], claimed: [], used: [],
      };
      setPendingRoll(c, p);
      for (const r of rolls) {
        const passed = rollPassed(p, r);
        lines.push(`- ${r.name} ${r.detail}${passed === undefined ? '' : ` → ${passed ? '成功' : '失败'}`}（还没落账）`);
      }
      for (const s of rolled.saves) if (s.skipped !== undefined) lines.push(`- ${s.name}：${s.skipped}，跳过`);
      if (spentLine !== undefined) lines.push(spentLine);
      if (sourceCh !== undefined && sourceCh.kind !== 'monster' && isSpellSave) {
        lines.push(...hostileSpellcasterHints(c, sourceCh, { kind: 'spell', ...(spellName !== undefined ? { spellName } : {}) }));
      }
      lines.push(holdNotice(p));
      lines.push(SECRET_NOTE);
      deps.onPendingAttack?.(recordOf(exec));
      return lines.join('\n');
    }

    const outcomes = applySaveEffect(c, rolled.saves, {
      ...(dc !== undefined ? { dc } : {}),
      ...(rolled.damageRoll !== undefined ? { damage: rolled.damageRoll.total } : {}),
      ...(damageType !== undefined ? { damageType } : {}),
      onSave,
      ...(onFail !== undefined ? { onFail } : {}),
      ...(concSource !== undefined ? { concentrationSource: concSource } : {}),
      effectSource,
      ongoing,
      globalEffects,
      ...(failRounds !== undefined ? { failRounds } : {}),
      roller: service.roller,
    });
    if (args.secret !== true) {
      pushCombatLedger(c, `${source !== undefined ? `${source}→` : ''}${label}：${outcomes.map((o) => o.skipped !== undefined ? `${o.name}跳过` : `${o.name} ${o.detail ?? ''}${o.saved === undefined ? '' : (o.saved ? '成功' : '失败')}`).join('；')}`, id);
    }
    lines.push(...saveOutcomeLines(outcomes));
    if (spentLine !== undefined) lines.push(spentLine);
    if (sourceCh !== undefined && sourceCh.kind !== 'monster' && isSpellSave) {
      lines.push(...hostileSpellcasterHints(c, sourceCh, { kind: 'spell', ...(spellName !== undefined ? { spellName } : {}) }));
    }
    lines.push(args.secret === true ? HIDDEN_ROLL_NOTE : SECRET_NOTE);
    return `${lines.join('\n')}${combatLedgerSuffix(c)}`;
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
        return { text: await run(input, { ...exec, concludeTurn: exec.concludeTurn?.bind(exec), label: `${name} ${brief}`, rolls: [] }) };
      },
    });
  };

  return { deps, service, manager, recordOf, mutate, rollId, sendersOf, memberId, whoOf, saveOutcomeLines, rerollAttack, rerollCheck, settleCheck, resolvePending, saveEffectText, register, names };
}

export type ToolKit = NonNullable<ReturnType<typeof createToolKit>>;
