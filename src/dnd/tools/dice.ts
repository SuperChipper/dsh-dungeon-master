/** 掷骰与结算：dnd_roll、dnd_check、dnd_apply。 */
import { rollD20,rollExpression } from '../dice.ts';
import {
type PendingAttack,
type PendingRider,
type PendingCheck,
type PendingSpell,activateShield,applyDamage,applyEffectConditions,
armorClass,assertCanAct,assertDeclaredByOwner,assertNoPending,attackModifier,
changeCondition,checkAllAirborneCrashes,checkModifier,deathSave,findCharacter,
findWeapon,grantTempHp,hasActiveShield,heal,hexbladeCurseOn,inInitiative,is5r,isDelegated,isDmDelegated,isRangedWeapon,pushCombatLedger,pushLog,reactionWindow,requireCharacter,
requireInitiative,requireResource,rulesetOf,setPendingRoll,usesElvenAccuracy,useResource,weaponAttackModifier,spendReaction,wakeFromEffect
} from '../campaign.ts';
import {
activeEffectDefsFor,assertTurnActionAllowed,breakConcentration,collectHitRiders,computeAttackStateMods,computeCheckStateMods,computeDefenseStateMod,
computeSaveStateMods,concentratingSpellNames,defaultStateRounds,effectiveMaxHp,ensureTurnState,formatStateModSummary,hasCondition,hasUsedOncePerTurn,isDefaultConcentrationState,isTransferableState,markOncePerTurnUsed,movementSpeedInfo,normalizeCondition,prepareOngoingEffect,recordTurnSpellCast,removeActiveState,transferConcentration,unhandledCombatPassives,type CollectedRider
} from '../conditions.ts';
import { resolveEffectDef } from '../custom-effects.ts';
import { buildFormulaContext,evalIntFormula } from '../formula.ts';
import { ABILITY_NAMES,type Ability,type Skill,SKILLS,parseAbility,parseSkill,proficiencyBonus,skillLabel } from '../rules.ts';
import { gridOf } from '../grid.ts';
import { SIZE_NAMES, effectiveSizeOf, effectiveSpanOf, parseCreatureSize } from '../size.ts';
import {
adjustAnchorOnResize,attackRangeNote,canReact,cellOf,combatDistanceFeet,combatReachabilityHint,weaponReach
} from '../battlefield.ts';
import {
assertReactionAuthorized,eligibleReactors,eligibleSpellReactors,holdNotice,hostileSpellcasterHints,
manualReactors,
mergeReactors
} from '../pending-attack.ts';
import {
DEFENSE_NAMES,parseDefense,
parseSaveTargets,saveDamage
} from '../save-effect.ts';
import { resolveMovement } from '../movement.ts';
import {
SECRET_NOTE,
HIDDEN_ROLL_NOTE,attackExpression,
rollAttackDamage,
rollCollectedRiders,
onHitArg,settleAttackDamage,settleWeaponMastery,str,
int,
strList,advantageOf,hpLine,combatLedgerSuffix,critExpression,type Exec,type ToolKit
} from './shared.ts';

const MAX_BATCH_ATTACKS = 6;
const MAX_BATCH_RIDERS = 3;
const BATCH_ATTACK_KEYS = ['character', 'type', 'target', 'weapon', 'ability', 'damage_type', 'advantage', 'crit_on', 'bonus', 'declared_by', 'skip_mastery', 'attacks'];

const BARDIC_INSPIRATION_KEY_RE = /^(诗人激励|诗人激励骰|激励骰|Bardic Inspiration)$/i;

/** 掷骰消耗资源：若传「诗人激励」且角色身上持有 [诗人激励] 状态，优先消耗该状态，避免误扣兼职诗人的资源池或要求非诗人建假资源。 */
function spendCheckResource(
  c: Parameters<typeof useResource>[0],
  ch: ReturnType<typeof requireCharacter>,
  spendKey: string,
): { note: string; key?: string } {
  if (BARDIC_INSPIRATION_KEY_RE.test(spendKey.trim()) && hasCondition(ch, '诗人激励')) {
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

function batchObject(value: unknown, keys: string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 必须是对象`);
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error(`${label} 只能给 ${keys.join('、')}`);
  return value as Record<string, unknown>;
}

function validateBatchDamage(expression: string): void {
  // 校验普通命中和重击，但绝不消耗真正的骰子。
  for (const expr of [expression, critExpression(expression)]) {
    if (!Number.isSafeInteger(rollExpression(expr, (sides) => sides).total)) throw new Error('伤害超出骰子数值范围');
  }
}

export function registerDiceTools(kit: ToolKit): void {
  const { deps, service, recordOf, mutate, rollId, sendersOf, memberId, resolvePending, saveEffectText, register } = kit;

  register(
    'dnd_roll',
    'Roll dice for the D&D game (damage, random tables, anything not covered by dnd_check). Never invent dice '
    + 'results yourself: always call this. Supports NdM, NdMkhX/klX, constants joined by + or -, e.g. "2d6+3", "4d6kh3".',
    {
      expression: { type: 'string', description: 'Dice expression, e.g. "1d8+2".' },
      reason: { type: 'string', description: 'What the roll is for, e.g. "长剑伤害".' },
      secret: { type: 'boolean', description: 'DM-only roll: do not tell players the number.' },
    },
    ['expression'],
    (args) => {
      const expression = str(args.expression);
      if (expression === undefined) throw new Error('dnd_roll: expression 不能为空');
      const result = rollExpression(expression, service.roller);
      const reason = str(args.reason);
      return `${reason ? `${reason}：` : ''}${result.detail}${args.secret === true ? HIDDEN_ROLL_NOTE : ''}`;
    },
  );

  register(
    'dnd_check',
    'Resolve a d20 roll (skill/ability/save/attack/death); DC/AC stay hidden. Hits auto-roll/apply damage (crit doubles dice). '
    + 'Save AoE: ONE call with `type=save`, `character`=source, `targets`, `dc`, `ability`, `damage`, `on_save`, `on_fail_conditions` (never loop or pre-roll). '
    + 'Spell attacks: pass casting `ability` + `damage`/`damage_type`/`spend`. Contested/OA/off-turn: `reaction=true`. '
    + 'Returns `#R` roll id (undo via `dnd_undo roll=R12`). Pre-authorized conditional rider (e.g. Smite on hit): use `on_hit` (0 cost on final miss; never assume consent).',
    {
      character: { type: 'string', description: 'Roller name (or source for save `targets`).' },
      type: { type: 'string', enum: ['skill', 'ability', 'save', 'attack', 'death'] },
      skill: { type: 'string', description: 'skill: e.g. "察觉"/"stealth".' },
      ability: {
        type: 'string',
        description: 'ability/save name, or attack override (required for spell attacks).',
      },
      dc: { type: 'integer', description: 'Secret DC.' },
      target: { type: 'string', description: 'attack: target name.' },
      attacks: {
        type: 'array', minItems: 2, maxItems: MAX_BATCH_ATTACKS,
        description: 'Batch same-turn strikes (same attacker/target/weapon); stops on reaction, conc save or downed target. Use single calls for resource spends/choices.',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            damage: { type: 'string', description: 'Strike damage (extra dice if weapon set).' },
            damage_type: { type: 'string' },
            riders: {
              type: 'array', minItems: 1, maxItems: MAX_BATCH_RIDERS,
              description: 'Unconditional extra damage (separate defense; no resource spend).',
              items: {
                type: 'object', additionalProperties: false, required: ['damage', 'damage_type'],
                properties: { damage: { type: 'string' }, damage_type: { type: 'string' } },
              },
            },
          },
        },
      },
      targets: {
        type: 'array',
        description: 'save: saving creatures (use even for 1 target; `character`=source).',
        // 只用对象形式：不确定宿主/模型端是否支持 anyOf；运行时仍兼容纯字符串
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            advantage: { type: 'string', enum: ['none', 'advantage', 'disadvantage'] },
            bonus: { type: 'integer' },
            bonus_dice: { type: 'string', description: 'Per-target save dice (overrides global; ""=none; never pre-roll).' },
            defense: { type: 'string', enum: ['resistant', 'immune', 'vulnerable'] },
          },
          required: ['name'],
          additionalProperties: false,
        },
      },
      on_save: { type: 'string', enum: ['half', 'none'], description: 'save: default half.' },
      on_fail_conditions: {
        type: 'array',
        items: { type: 'string' },
        description: 'save: conditions applied to failing targets.',
      },
      defense: {
        type: 'string',
        enum: ['resistant', 'immune', 'vulnerable'],
        description: 'Target damage defense.',
      },
      weapon: {
        type: 'string',
        description: 'attack: sheet weapon name (if missing, add via `dnd_character` first).',
      },
      damage: {
        type: 'string',
        description: 'attack: spell/special damage or extra dice added to `weapon`; save: full damage rolled once.',
      },
      damage_type: { type: 'string', description: 'e.g. 光耀/火焰 (radiant beats Undead Fortitude).' },
      advantage: { type: 'string', enum: ['none', 'advantage', 'disadvantage'] },
      crit_on: {
        type: 'integer',
        description: 'attack: min natural d20 for crit (18-20).',
      },
      bonus: {
        type: 'integer',
        description: 'Situational flat mod only (sheet bonuses are automatic).',
      },
      bonus_dice: {
        type: 'string',
        description: 'Extra d20 dice rolled by tool (e.g. "1d4"; never pre-roll).',
      },
      spend: {
        type: 'string',
        description: 'Resource spent BEFORE rolling (even on miss; player-declared only).',
      },
      spell_name: {
        type: 'string',
        description: 'Spell name (enables Counterspell/Shield reactions).',
      },
      spell_level: {
        type: 'integer',
        description: 'Spell level 0-9 (inferred from `spend`; Counterspell DC).',
      },
      is_spell: {
        type: 'boolean',
        description: 'false for non-spells (breath/traps; skips Counterspell).',
      },
      on_hit: {
        type: 'object',
        description: 'Pre-authorized conditional rider (e.g. Smite): resolves after final hit, doubles on crit, 0 cost on miss.',
        properties: {
          name: { type: 'string' }, damage: { type: 'string' }, damage_type: { type: 'string' }, spend: { type: 'string' },
          critical_only: { type: 'boolean', description: 'Spend only on final crit.' },
          defense: { type: 'string', enum: ['resistant', 'immune', 'vulnerable'] },
        }, required: ['damage', 'damage_type', 'spend'], additionalProperties: false,
      },
      secret: {
        type: 'boolean',
        description: 'Hidden roll/DC; still narrate outcome in reply.',
      },
      hold: {
        type: 'boolean',
        description: 'Combat: hold settlement for NPC/monster reaction (PC reactions auto-hold).',
      },
      hold_for: {
        type: 'array',
        description: 'Hold and prompt specific players with buttons (DM checks eligibility).',
        items: {
          type: 'object',
          properties: { by: { type: 'string' }, name: { type: 'string' } },
          required: ['by', 'name'],
          additionalProperties: false,
        },
      },
      declared_by: {
        type: 'string',
        description: 'PC action owner #U id (e.g. "U3"); omit for monsters/NPCs.',
      },
      reaction: {
        type: 'boolean',
        description: 'Off-turn/OA/contested roll (PC OA spends reaction & needs authorization).',
      },
      use_reaction: { type: 'boolean', description: 'Explicitly spend reaction for a check/save feature.' },
      concentration: { type: 'boolean', description: 'save: conc check (breaks on fail) or bind `on_fail_conditions` to caster concentration.' },
      rounds: { type: 'integer', description: 'save: duration rounds for `on_fail_conditions`.' },
      ignore_state_mods: { type: 'boolean', description: 'Bypass automatic 5e condition mods.' },
      skip_mastery: { type: 'boolean', description: '5R attack: skip optional weapon mastery trigger (e.g. Graze/Topple).' },
      cleave: { type: 'boolean', description: '5R attack: Cleave mastery extra strike (strips positive ability mod from damage & marks once-per-turn used).' },
      authorization: { type: 'string', description: 'PC OA one-use server token (auto-matched if already granted).' },
      dm_override: {
        type: 'boolean',
        description: 'Override delegated PC / reaction / OA authorization; explain in reply.',
      },
    },
    ['character', 'type'],
    (args, exec) => args.attacks === undefined ? checkOne(args, exec) : checkBatch(args, exec),
  );

  function checkBatch(args: Record<string, unknown>, exec: Exec): string {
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
    if (target.hp <= 0 || hasCondition(target, '死亡')) throw new Error('目标已经倒下，不能批量攻击');
    const weaponName = str(args.weapon);
    const weapon = weaponName === undefined || (actor.kind !== 'pc' && (actor.weapons?.length ?? 0) === 0)
      ? undefined : findWeapon(actor, weaponName);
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
      const riders: CollectedRider[] = (Array.isArray(extras) ? extras : []).map((value) => {
        const rider = batchObject(value, ['damage', 'damage_type'], `${label}附伤`);
        const expression = str(rider.damage), damageType = str(rider.damage_type);
        if (expression === undefined || damageType === undefined) throw new Error(`${label}附伤要同时给 damage、damage_type`);
        validateBatchDamage(expression);
        return { label: damageType, expression, damageType };
      });
      return { ...(damage === undefined ? {} : { damage }), ...(damageType === undefined ? {} : { damageType }), riders };
    });

    let rolled = 0, settled = 0, hits = 0, damage = 0;
    let stop: string | undefined;
    let failed = false;
    const lines: string[] = [];
    const total = strikes.length;
    for (const [index, strike] of strikes.entries()) {
      try {
        // 独立落盘及骰号，让下一击读取新状态，也让 dnd_undo 能只退最后一击。
        const result = checkOne({ ...args, damage: strike.damage, damage_type: strike.damageType ?? args.damage_type },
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
    const splitMoveHint = !failed && rolled < total && stop === '目标已倒下' && final !== undefined && finalActor !== undefined
      ? combatReachabilityHint(final, finalActor, service.globalEffects(), { always: true })
      : undefined;
    const splitMoveLine = splitMoveHint !== undefined
      ? `\n【拆分移动提示】${actor.name} 还有 ${total - rolled} 击未掷；${splitMoveHint}。`
      : '';
    return `${lines.join('\n')}\n${summary}${splitMoveLine}\n${SECRET_NOTE}${final === undefined ? '' : combatLedgerSuffix(final)}`;
  }

  function checkOne(args: Record<string, unknown>, exec: Exec, batch?: BatchStrike): string {
    return mutate(exec, (c) => {
      const type = String(args.type);
      if (args.on_hit !== undefined && type !== 'attack') throw new Error('on_hit 只用于攻击');
      const actorForOverride = findCharacter(c, String(args.character ?? ''));
      const overrideExemptFromDeclaredBy = args.reaction === true
        || args.use_reaction === true
        || (actorForOverride !== undefined && isDelegated(actorForOverride));
      if (args.dm_override === true && str(args.declared_by) === undefined && !overrideExemptFromDeclaredBy) {
        throw new Error('dnd_check: dm_override 还要给 declared_by（提出委托的玩家编号，如 U4），并在回复里写明是谁委托的（若角色已打托管标记或为反应覆盖则免填 declared_by）');
      }
      const actOptions = (combatOnly = false) => ({
        declaredBy: memberId(exec, args.declared_by, 'declared_by'),
        reaction: args.reaction === true,
        dmOverride: args.dm_override === true,
        recentSenders: sendersOf(exec),
        ignoreStateMods: args.ignore_state_mods === true,
        combatOnly,
      });
      // 挂起的条件在掷骰前查完：查不过就什么都没掷，不会「掷完报错、重来一次换个点数」
      const wantHold = args.hold === true || args.hold_for !== undefined;
      const holdFor = wantHold ? manualReactors(c, args.hold_for) : [];
      if (wantHold) {
        if (c.initiative === undefined && type === 'attack') throw new Error('攻击待结算只在战斗中用，先用 dnd_initiative start');
        if (args.secret === true) throw new Error('暗骰不能挂起：挂起要把成败告诉玩家，才好决定用不用反应');
        if (type === 'death') throw new Error('死亡豁免不挂起');
        assertNoPending(c, '再挂起一笔');
      }
      const targets = type === 'save' ? parseSaveTargets(args.targets) : undefined;
      if (targets !== undefined && targets.length > 0) {
        assertNoPending(c, '结算豁免效果');
        // character 是施法者/来源：是角色卡上的人就按主动行动校验并从他身上扣资源；陷阱之类的来源不校验
        const source = findCharacter(c, String(args.character ?? ''));
        if (source !== undefined) {
          if (args.reaction === true && c.initiative !== undefined) c.initiative.rebrief = true;
          assertCanAct(c, source, actOptions(true));
          if (args.use_reaction === true) {
            assertDeclaredByOwner(source, { declaredBy: memberId(exec, args.declared_by, 'declared_by'), recentSenders: sendersOf(exec), dmOverride: args.dm_override === true }, '反应');
            spendReaction(c, source.name);
          }
        }
        return saveEffectText(c, args, targets, source?.name ?? str(args.character) ?? '效果', source !== undefined, exec, wantHold ? holdFor : undefined);
      }
      const ch = requireCharacter(c, String(args.character ?? ''));
      const onHit = onHitArg(args.on_hit);
      if (onHit !== undefined) {
        requireResource(ch, onHit.spend);
        const weaponName = str(args.weapon);
        const weapon = weaponName === undefined || (ch.kind !== 'pc' && (ch.weapons?.length ?? 0) === 0) ? undefined : findWeapon(ch, weaponName);
        if (attackExpression(ch, weapon, str(args.damage)) === undefined) throw new Error('on_hit 要先给 weapon 或基础 damage');
      }
      const adv = advantageOf(args.advantage);
      const secret = args.secret === true;
      if (type === 'save' && (str(args.damage) !== undefined || (strList(args.on_fail_conditions)?.length ?? 0) > 0)) {
        assertNoPending(c, '结算豁免效果');
        // 没有 targets 但带了伤害或失败状态：掷豁免的人自己承受（踩中陷阱、被定身），走同一套结算
        const defense = parseDefense(args.defense);
        return saveEffectText(c, args, [{ name: ch.name, ...(defense !== undefined ? { defense } : {}) }], undefined, true, exec, wantHold ? holdFor : undefined);
      }
      // 豁免和死亡豁免是被动发生的，不需要宣告；攻击和检定是主动行动
      if (type !== 'save' && type !== 'death') {
        // 打断回合顺序的反应/借机攻击之后，下一个 PC 回合重新给完整的停手提示
        if (args.reaction === true && c.initiative !== undefined) c.initiative.rebrief = true;
        assertCanAct(c, ch, actOptions(type === 'attack'));
      }
      if (type === 'attack') {
        const state = c.initiative;
        if (args.reaction !== true && args.ignore_state_mods !== true) assertTurnActionAllowed(ensureTurnState(c), ch, 'attack');
        const movement = state?.movement;
        const target = requireCharacter(c, String(args.target ?? ''));
        if (state?.pending !== undefined) assertNoPending(c, '再结算攻击');
        if (movement !== undefined && movement.swapWith !== undefined) {
          throw new Error(`先处理 ${movement.target} 与 ${movement.swapWith} 的换位确认窗口（用 dnd_apply target="${movement.target}" settle=true 或 decline=["${movement.swapWith}"]），换位确认不是借机攻击`);
        }
        const dmOverride = args.dm_override === true;
        const oaTargetMatches = movement !== undefined
          && (movement.target === target.name || state?.mounts?.[target.name] === movement.target);
        if (movement !== undefined && !(args.reaction === true && oaTargetMatches
          && movement.reactors.some((r) => r.character === ch.name)
          && (!movement.declined.includes(ch.name) || dmOverride) && !movement.used.some((r) => r.by === ch.name))) {
          throw new Error(`先处理 ${movement.target} 的借机窗口，只能由名单中的角色对移动者（或坐骑上的骑手）进行借机攻击`);
        }
        if (args.reaction === true && state !== undefined) {
          if (!inInitiative(c, ch.name)) {
            throw new Error(`${ch.name} 不在当前战斗的参战名单（先攻表）里，不能发动反应攻击；如确已中途参战请先调用 dnd_initiative action=join`);
          }
          if (!canReact(ch)) throw new Error(`${ch.name} 现在做不了反应`);
          const weaponName = str(args.weapon);
          const weapon = weaponName === undefined || (ch.kind !== 'pc' && (ch.weapons?.length ?? 0) === 0) ? undefined : findWeapon(ch, weaponName);
          const from = cellOf(c, ch), to = cellOf(c, target);
          if (movement !== undefined && weapon !== undefined && weaponReach(weapon, true) === undefined) throw new Error('借机攻击必须使用近战武器');
          const maxReach = weapon === undefined ? Math.max(5, ch.reach ?? 5) : (weaponReach(weapon, movement !== undefined) ?? Infinity);
          if ((movement !== undefined || weapon !== undefined) && from !== undefined && to !== undefined && from.room === to.room && combatDistanceFeet(c, from, ch, to, target, gridOf(c.battlemaps?.[from.room])) > maxReach) {
            throw new Error('反应近战攻击够不到目标；借机必须在移动触发处结算，不是走完后隔空攻击');
          }
          const counter = state.counterAttacks?.find((r) => r.by === ch.name && r.target === target.name);
          const prepaid = counter !== undefined;
          const chosen = !prepaid && movement !== undefined
            ? (movement.claimed.find((r) => r.character === ch.name
                && typeof r.authorization === 'string'
                && r.authorization.length > 0
                && (args.authorization === undefined || args.authorization === '' || r.authorization === args.authorization))
              ?? (isDmDelegated(ch) || dmOverride ? movement.reactors.find((r) => r.character === ch.name) : undefined))
            : undefined;
          if (!prepaid && movement !== undefined) {
            assertReactionAuthorized(movement, ch, chosen?.reaction ?? '借机攻击', args.authorization, { dmOverride });
            if (dmOverride) movement.declined = movement.declined.filter((n) => n !== ch.name);
          }
          if (!prepaid && movement === undefined && ch.kind === 'pc' && ch.playerId !== undefined && !isDmDelegated(ch) && !dmOverride) {
            // 不能绕过窗口，直接用 reaction=true + 玩家编号替本人宣告。
            const blocked = state.reacted?.includes(ch.name);
            throw new Error(blocked ? `${ch.name} 的反应已经用过` : 'PC 反应攻击需要本次借机窗口授权，或已授权的还击；declared_by 不能代替同意（若已托管或需 DM 覆盖，请设 delegate="dm" 或传 dm_override=true）');
          }
          if (args.declared_by !== undefined && !dmOverride) assertDeclaredByOwner(ch, { declaredBy: memberId(exec, args.declared_by, 'declared_by'), recentSenders: sendersOf(exec) }, '反应攻击');
          if (prepaid) state.counterAttacks = state.counterAttacks?.filter((r) => r !== counter);
          else spendReaction(c, ch.name);
          if (movement !== undefined) {
            movement.used.push({ by: ch.name, name: chosen?.reaction ?? '借机攻击', effect: dmOverride && !isDmDelegated(ch) ? 'DM 覆盖授权并消耗反应' : '已宣告并消耗反应' });
            movement.claimed = movement.claimed.filter((r) => r.character !== ch.name);
          }
        }
      }
      if (args.use_reaction === true && !(type === 'attack' && args.reaction === true)) {
        assertNoPending(c, '单独消耗反应；当前窗口请用带 authorization 的 dnd_apply reaction 处理');
        assertDeclaredByOwner(ch, { declaredBy: memberId(exec, args.declared_by, 'declared_by'), recentSenders: sendersOf(exec), dmOverride: args.dm_override === true }, '反应');
        spendReaction(c, ch.name);
      }
      const spendKey = str(args.spend);
      const bonusDice = str(args.bonus_dice);

      if (type === 'death') {
        const spent = spendKey === undefined ? undefined : spendCheckResource(c, ch, spendKey);
        const spentNote = spent === undefined ? '' : `\n${spent.note}`;
        const id = rollId(c, exec);
        const r = deathSave(c, ch.name, service.roller);
        return `${r.name} 死亡豁免 ${r.detail}：${{ success: '成功', failure: '失败', stable: '三次成功，伤势稳定', dead: '死亡', revived: '天然 20，恢复 1 HP 醒来' }[r.outcome]}（成功 ${r.successes}/3，失败 ${r.failures}/3） #R${id}${spentNote}${combatLedgerSuffix(c)}`;
      }

      if (type === 'attack') {
        if (c.initiative?.movement === undefined) assertNoPending(c, '再结算攻击');
        const targetName = str(args.target);
        if (targetName === undefined) throw new Error('dnd_check: 攻击需要 target');
        const target = requireCharacter(c, targetName);
        if (batch !== undefined && (c.initiative === undefined || !inInitiative(c, target.name) || target.hp <= 0 || hasCondition(target, '死亡'))) {
          throw new Error('战斗或目标状态已变，不能继续批量攻击');
        }
        const weaponName = str(args.weapon);
        // srd 建的怪只有卡面上的攻击加值和伤害，没有武器列表：「咬」报错后 DM 只能战斗中逐只补武器。
        // 没有武器列表的怪直接用卡面数值，武器名只当描述；PC 写错武器名仍然报错
        const cardAttack = weaponName !== undefined && ch.kind !== 'pc' && (ch.weapons?.length ?? 0) === 0;
        const weapon = weaponName === undefined || cardAttack ? undefined : findWeapon(ch, weaponName);
        const label = weapon?.name ?? (cardAttack ? weaponName : undefined);
        const override = str(args.ability);
        const ability = override !== undefined ? parseAbility(override) : (weapon === undefined ? undefined : weapon.ability ?? 'str');
        const attackAbility = ability ?? (ch.attackBonus !== undefined ? undefined : (ch.abilities.dex > ch.abilities.str ? 'dex' : 'str'));
        const spiritAdv = c.initiative?.fightingSpirit?.includes(ch.name) === true && (weapon !== undefined || (ch.kind !== 'pc' && override === undefined));
        const fromCell = cellOf(c, ch);
        const toCell = cellOf(c, target);
        const distanceFt = fromCell !== undefined && toCell !== undefined && fromCell.room === toCell.room
          ? combatDistanceFeet(c, fromCell, ch, toCell, target, gridOf(c.battlemaps?.[fromCell.room]))
          : undefined;
        const damageType = str(args.damage_type);
        const explicitDefense = parseDefense(args.defense);
        const globalEffects = service.globalEffects();
        const isRanged = weapon !== undefined ? isRangedWeapon(weapon) : false;
        const hasWeapon = weapon !== undefined || (ch.kind !== 'pc' && override === undefined);
        // 先跑结构化状态计算（若被魅惑不能攻击目标则在扣资源与掷骰前直接拦截）
        const stateMods = args.ignore_state_mods === true
          ? undefined
          : computeAttackStateMods(c, ch, target, {
            ...(distanceFt !== undefined ? { distanceFt } : {}),
            isRanged,
            hasWeapon,
            explicitAdvantage: adv,
            ...(bonusDice !== undefined ? { explicitBonusDice: bonusDice } : {}),
            fightingSpirit: spiritAdv,
            globalEffects,
          });
        const defenseMod = args.ignore_state_mods === true
          ? { defense: explicitDefense }
          : computeDefenseStateMod(target, damageType, explicitDefense, c, globalEffects);
        const defense = defenseMod.defense;

        const isCleaveStrike = args.cleave === true;
        if (isCleaveStrike) {
          if (!is5r(c)) throw new Error('cleave 顺劈追击仅在 5R（2024）规则下生效');
          if (weapon?.mastery !== 'cleave') {
            throw new Error(`顺劈追击（cleave=true）需要装备带「顺劈（cleave）」精通词条的武器`);
          }
          if (args.ignore_state_mods !== true && hasUsedOncePerTurn(ensureTurnState(c), ch.name, '武器精通:顺劈')) {
            throw new Error(`${ch.name} 本回合已使用过「顺劈（Cleave）」额外攻击（每回合 1 次）`);
          }
        }

        const spellName = str(args.spell_name);
        const spent = spendKey === undefined ? undefined : spendCheckResource(c, ch, spendKey);
        const slotMatch = spent?.key === undefined ? null : /([1-9])\s*环/.exec(spent.key);
        const isOwnTurnForSpell = c.initiative?.order[c.initiative.turn]?.name === ch.name;
        const spellWarn = slotMatch !== null && (is5r(c) || args.reaction !== true) && isOwnTurnForSpell
          ? recordTurnSpellCast(
            ensureTurnState(c),
            ch.name,
            spellName ?? label ?? spent!.key!,
            Number(slotMatch[1]),
            args.reaction === true ? 'reaction' : 'action',
            { ruleset: rulesetOf(c), spentSlot: true },
          )
          : undefined;
        let smiteBonusWarn: string | undefined;
        if (is5r(c) && isOwnTurnForSpell && spellName !== undefined && /至圣斩|神圣斩击|smite/i.test(spellName)) {
          const ts = ensureTurnState(c);
          if (ts !== undefined && ts.actor === ch.name) {
            if (ts.bonusUsed !== undefined) {
              smiteBonusWarn = `【动作经济提醒】${ch.name} 本回合此前已使用过附赠动作（${ts.bonusUsed}），5R「${spellName}」需消耗附赠动作`;
            } else {
              ts.bonusUsed = spellName;
            }
          }
        }
        const spentNote = [
          spent === undefined ? '' : spent.note,
          spellWarn ?? '',
          smiteBonusWarn ?? '',
        ].filter(Boolean).map((s) => `\n${s}`).join('');
        const extraRoll = bonusDice === undefined ? undefined : rollExpression(bonusDice, service.roller);
        let autoDiceTotal = 0;
        const autoDiceDetails: string[] = [];
        for (const expr of stateMods?.autoDice ?? []) {
          const m = /^([+-])(.+)$/.exec(expr)!;
          const r = rollExpression(m[2]!, service.roller);
          autoDiceTotal += m[1] === '-' ? -r.total : r.total;
          autoDiceDetails.push(`${m[1]}${r.detail}`);
        }
        const stateHitBonus = stateMods?.hitBonus ?? 0;
        const bonus = (int(args.bonus) ?? 0) + (extraRoll?.total ?? 0) + stateHitBonus + autoDiceTotal;
        const extraNote = extraRoll === undefined ? '' : `（含额外骰 ${extraRoll.detail}）`;

        if (args.reaction !== true && c.initiative !== undefined) {
          const ts = ensureTurnState(c);
          if (ts !== undefined && ts.actor === ch.name) ts.attacks += 1;
        }
        if (isCleaveStrike) {
          markOncePerTurnUsed(c, ch.name, '武器精通:顺劈');
        }

        const effectiveAdv = stateMods !== undefined ? stateMods.advantage : (spiritAdv ? (adv === 'disadvantage' ? 'none' : 'advantage') : adv);
        const spiritNote = spiritAdv && adv !== 'advantage' && stateMods === undefined ? '（战斗英姿）' : '';
        const elvenAccuracy = usesElvenAccuracy(ch, attackAbility);
        const modifier = weapon !== undefined ? weaponAttackModifier(ch, weapon, ability) : attackModifier(ch, ability);
        const id = rollId(c, exec);
        const roll = rollD20(modifier + bonus, effectiveAdv, service.roller, { elvenAccuracy });
        if (stateMods?.vexApplied === true) removeActiveState(target, '扰敌', ch.name);
        if (stateMods?.sapApplied === true) removeActiveState(ch, '削弱');
        const cursed = hexbladeCurseOn(c, ch.name, target.name) !== undefined
          || (target.conditions.some((cond) => cond.includes('咒剑诅咒')) && ch.resources?.['咒剑诅咒'] !== undefined);
        const rawCritOn = int(args.crit_on);
        const critThreshold = Math.min(
          rawCritOn !== undefined ? Math.max(18, Math.min(20, rawCritOn)) : 20,
          cursed ? 19 : 20,
          stateMods?.critThreshold ?? 20,
        );
        const naturalCrit = roll.natural >= critThreshold;
        const targetAc = armorClass(c, target, globalEffects);
        const hit = naturalCrit || (roll.natural !== 1 && roll.total >= targetAc);
        const autoCritOnHit = stateMods?.autoCritOnHit === true;
        const effectiveCrit = naturalCrit || (hit && autoCritOnHit);
        const verdictText = naturalCrit
          ? '重击！'
          : (hit
            ? (autoCritOnHit ? '命中（近距麻痹/昏迷自动重击！）' : '命中')
            : (roll.natural === 1 ? '天然 1，失手' : '未命中'));

        const modExtras: string[] = [...(stateMods?.hitBonusReasons ?? []), ...autoDiceDetails];
        if (hit && autoCritOnHit && stateMods?.autoCritReason !== undefined) modExtras.push(stateMods.autoCritReason);
        if (hit && defenseMod.reason !== undefined) modExtras.push(defenseMod.reason);
        const stateSummary = stateMods !== undefined
          ? formatStateModSummary(stateMods.advReasons, stateMods.disadvReasons, effectiveAdv, modExtras)
          : undefined;
        const stateSuffix = stateSummary !== undefined ? ` ${stateSummary}` : '';

        const lines = [`${ch.name}${label !== undefined ? `（${label}）` : ''} 攻击 ${target.name}：${roll.detail}${spiritNote}${extraNote}${stateSuffix}${target.kind === 'monster' ? '' : ` vs AC ${targetAc}`} → ${verdictText} #R${id}${spentNote}`];
        for (const n of stateMods?.notes ?? []) lines.push(`【状态提示】${n}`);

        const rawExtra = str(args.damage);
        const collected = collectHitRiders(c, ch, target, {
          ...(weapon !== undefined ? { weapon } : {}),
          ...(attackAbility !== undefined ? { ability: attackAbility } : {}),
          isRanged,
          effectiveAdvantage: effectiveAdv,
          ...(rawExtra !== undefined ? { explicitExtraDamage: rawExtra } : {}),
          ...(damageType !== undefined ? { mainDamageType: damageType } : {}),
          ignoreStateMods: args.ignore_state_mods === true,
          globalEffects,
        });
        for (const sn of collected.skippedNotes) lines.push(`【防重算】${sn}`);
        const riders = batch === undefined ? collected.riders : [...collected.riders, ...batch.riders];

        let extra = rawExtra;
        let curseNote = '';
        const curseBonus = cursed ? proficiencyBonus(ch.level) : 0;
        const hasBaseDamage = weapon !== undefined || extra !== undefined || ch.damage !== undefined;
        if (curseBonus > 0 && hasBaseDamage) {
          if (extra !== undefined && /^\+?\d+$/.test(extra) && Number(extra) === curseBonus) {
            curseNote = `（含咒剑诅咒 +${curseBonus}）`;
          } else {
            extra = extra !== undefined ? `${extra}+${curseBonus}` : String(curseBonus);
            curseNote = `（含咒剑诅咒 +${curseBonus}）`;
          }
        }
        const explicitSpellLevel = int(args.spell_level);
        const spellLevel = explicitSpellLevel ?? (slotMatch !== null ? Number(slotMatch[1]) : undefined);
        const isSpellAttack = args.is_spell !== false && (
          args.is_spell === true
          || spellName !== undefined
          || spellLevel !== undefined
          || slotMatch !== null
          || (weapon === undefined && override !== undefined && (attackAbility === 'int' || attackAbility === 'wis' || attackAbility === 'cha'))
        );
        const expression = attackExpression(ch, weapon, extra, { omitPositiveAbilityMod: isCleaveStrike });
        const activeMastery = is5r(c) && weapon?.mastery !== undefined ? weapon.mastery : undefined;
        const skipMastery = args.skip_mastery === true;
        const autoAtk = c.initiative === undefined
          ? []
          : eligibleReactors(c, ch, target, { hit, crit: effectiveCrit, natural: roll.natural, ...(damageType !== undefined ? { damageType } : {}) });
        const autoSpell = c.initiative !== undefined && isSpellAttack && (hit || wantHold)
          ? eligibleSpellReactors(c, ch, { ...(spellName !== undefined ? { spellName } : {}), targets: [target.name] })
          : [];
        const auto = mergeReactors(autoAtk, autoSpell);
        const reactors = mergeReactors(auto, holdFor);
        // 能反应的人在场就先不落账；DM 手动挂起（hold / hold_for）时天然 1 也挂：重掷能改掉它
        const hold = c.initiative !== undefined && (wantHold || (roll.natural !== 1 && auto.length > 0));
        const pushHitPassiveNotes = (): void => {
          for (const cn of collected.conditionalNotes) lines.push(`【条件被动】${cn}`);
          if (args.ignore_state_mods !== true) {
            const unhandled = unhandledCombatPassives(ch, c, globalEffects);
            if (unhandled.length > 0) {
              lines.push(`【未注册被动提醒】${ch.name} 有未入引擎的战斗被动：${unhandled.join('、')}（如本击满足条件请核对结算；常驻机制可用 dnd_rule define 注册后自动结算）`);
            }
          }
        };
        let settledDamage = 0;
        let needsConcentrationSave = false;
        if (hold) {
          const dmg = hit && expression !== undefined ? rollAttackDamage(ch, weapon, expression, effectiveCrit, service.roller, rulesetOf(c)) : undefined;
          const pendingRiders: PendingRider[] = riders.map((r) => {
            const rDef = args.ignore_state_mods === true ? undefined : computeDefenseStateMod(target, r.damageType, undefined, c, globalEffects).defense;
            const shouldRoll = hit && (!r.critOnly || effectiveCrit);
            const rolled = shouldRoll
              ? rollExpression(!r.critOnly && effectiveCrit ? critExpression(r.expression) : r.expression, service.roller)
              : undefined;
            return {
              label: r.label,
              expression: r.expression,
              damageType: r.damageType,
              ...(rolled !== undefined ? { rawDamage: rolled.total, detail: rolled.detail } : {}),
              ...(rDef !== undefined ? { defense: rDef } : {}),
              ...(r.oncePerTurnRule !== undefined ? { oncePerTurnRule: r.oncePerTurnRule } : {}),
              ...(r.critOnly === true ? { critOnly: true } : {}),
            };
          });
          if (dmg !== undefined) {
            const activePreview = pendingRiders.filter((r) => !r.critOnly || effectiveCrit);
            const riderPreview = activePreview.length > 0
              ? `；附伤 ${activePreview.map((r) => `${r.label} ${r.detail ?? r.expression} ${r.damageType}`).join(' + ')}`
              : '';
            lines.push(`伤害（还没扣）${dmg.detail}${curseNote}${riderPreview}`);
          }
          if (hit) pushHitPassiveNotes();
          pushCombatLedger(c, `${ch.name}${label !== undefined ? `（${label}）` : ''}→${target.name}：${roll.detail}${spiritNote}${extraNote}${stateSuffix} → ${verdictText}（待反应）`, id);
          const p: PendingAttack = {
            kind: 'attack', seq: id, at: Date.now(), attacker: ch.name, target: target.name, natural: roll.natural, rollDetail: roll.detail,
            total: roll.total, modifier: roll.modifier, advantage: effectiveAdv, ac: targetAc, crit: naturalCrit,
            ...(autoCritOnHit ? { autoCritOnHit: true } : {}),
            reactors,
            ...(elvenAccuracy ? { elvenAccuracy: true } : {}),
            ...(critThreshold < 20 ? { critThreshold } : {}),
            attackMod: 0, acMod: 0, damageMod: 0, declined: [], claimed: [], used: [],
            ...(weapon !== undefined ? { weapon: weapon.name } : {}),
            ...(extra !== undefined ? { extraDamage: extra } : {}),
            ...(dmg !== undefined ? { rawDamage: dmg.total, damageDetail: dmg.detail } : {}),
            ...(damageType !== undefined ? { damageType } : {}),
            ...(defense !== undefined ? { defense } : {}),
            ...(onHit !== undefined ? { onHit } : {}),
            ...(pendingRiders.length > 0 ? { riders: pendingRiders } : {}),
            ...(spellName !== undefined ? { spellName } : {}),
            ...(spellLevel !== undefined ? { spellLevel } : {}),
            ...(spent?.key !== undefined && slotMatch !== null ? { casterSpentSlot: { key: spent.key, amount: 1 } } : {}),
            ...(activeMastery !== undefined ? { mastery: activeMastery, ...(attackAbility !== undefined ? { masteryAbility: attackAbility } : {}), ...(skipMastery ? { skipMastery: true } : {}) } : {}),
            ...(isCleaveStrike ? { cleaveStrike: true } : {}),
          };
          requireInitiative(c).pending = p;
          lines.push(holdNotice(p));
          deps.onPendingAttack?.(recordOf(exec));
        } else if (hit) {
          if (expression === undefined) {
            pushCombatLedger(c, `${ch.name}${label !== undefined ? `（${label}）` : ''}→${target.name}：${roll.detail}${spiritNote}${extraNote}${stateSuffix} → ${verdictText}`, id);
            lines.push('没有伤害表达式：传 weapon（角色卡上的武器），或用 dnd_roll 掷伤害（重击时骰子翻倍）再 dnd_apply 扣血。');
            pushHitPassiveNotes();
          } else {
            const dmg = rollAttackDamage(ch, weapon, expression, effectiveCrit, service.roller, rulesetOf(c));
            const rolledRiders = rollCollectedRiders(c, target, riders, effectiveCrit, service.roller, args.ignore_state_mods === true, globalEffects);
            const amount = saveDamage(dmg.total, false, 'half', defense);
            const riderLedger = rolledRiders.length > 0
              ? ` + 附伤(${rolledRiders.map((r) => `${r.label} ${r.detail} ${r.damageType}`).join(' + ')})`
              : '';
            pushCombatLedger(c, `${ch.name}${label !== undefined ? `（${label}）` : ''}→${target.name}：${roll.detail}${spiritNote}${extraNote}${stateSuffix} → ${verdictText}，伤害 ${dmg.detail}${curseNote}${riderLedger}`, id);
            lines.push(`伤害 ${dmg.detail}${curseNote}${defense !== undefined ? `，${DEFENSE_NAMES[defense]} → ${amount}` : ''}`);
            const settlement = settleAttackDamage(c, ch.name, target.name, dmg.total, effectiveCrit, damageType, defense, onHit, service.roller, rolledRiders, globalEffects);
            settledDamage = settlement.damage;
            needsConcentrationSave = settlement.needsConcentrationSave;
            lines.push(...settlement.lines);
            pushHitPassiveNotes();
          }
          if (activeMastery !== undefined) {
            lines.push(...settleWeaponMastery(c, {
              attacker: ch,
              target,
              mastery: activeMastery,
              ability: attackAbility,
              hit: true,
              ...(damageType !== undefined ? { damageType } : {}),
              ...(explicitDefense !== undefined ? { explicitDefense } : {}),
              skipMastery,
              cleaveStrike: isCleaveStrike,
              ignoreStateMods: args.ignore_state_mods === true,
              roller: service.roller,
              globalEffects,
            }));
          }
        } else {
          pushCombatLedger(c, `${ch.name}${label !== undefined ? `（${label}）` : ''}→${target.name}：${roll.detail}${spiritNote}${extraNote}${stateSuffix} → ${verdictText}`, id);
          if (activeMastery !== undefined) {
            lines.push(...settleWeaponMastery(c, {
              attacker: ch,
              target,
              mastery: activeMastery,
              ability: attackAbility,
              hit: false,
              ...(damageType !== undefined ? { damageType } : {}),
              ...(explicitDefense !== undefined ? { explicitDefense } : {}),
              skipMastery,
              cleaveStrike: isCleaveStrike,
              ignoreStateMods: args.ignore_state_mods === true,
              roller: service.roller,
              globalEffects,
            }));
          }
        }
        if (ch.kind !== 'monster' && !hold) {
          if (isSpellAttack) {
            lines.push(...hostileSpellcasterHints(c, ch, { kind: 'spell', ...(spellName !== undefined ? { spellName } : {}) }));
          }
          if (hit && target.kind === 'monster') {
            lines.push(...hostileSpellcasterHints(c, ch, { kind: 'attack', target, attackTotal: roll.total, targetAc, crit: effectiveCrit }));
          }
        }
        const rangeNote = attackRangeNote(c, ch, target, { ...(weapon !== undefined ? { weapon } : {}), reaction: args.reaction === true, advantage: effectiveAdv });
        if (rangeNote !== undefined) lines.push(rangeNote);
        if (batch !== undefined) {
          const stop = hold ? `#R${id} 待结算，先处理反应窗口`
            : target.hp <= 0 || hasCondition(target, '死亡') ? '目标已倒下'
              : needsConcentrationSave ? '先结算本击触发的专注豁免'
                : undefined;
          batch.result = { hit, damage: settledDamage, pending: hold, ...(stop === undefined ? {} : { stop }) };
          return lines.join('\n');
        }
        lines.push(SECRET_NOTE);
        return `${lines.join('\n')}${combatLedgerSuffix(c)}`;
      }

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
      const kind = type as 'skill' | 'ability' | 'save';
      const label = skill !== undefined ? `${skillLabel(skill)}检定` : `${ABILITY_NAMES[ability]}${kind === 'save' ? '豁免' : '检定'}`;
      const dc = int(args.dc);
      const spent = spendKey === undefined ? undefined : spendCheckResource(c, ch, spendKey);
      const spentNote = spent === undefined ? '' : `\n${spent.note}`;

      if (kind === 'save' && args.ignore_state_mods !== true) {
        const globalEffects = service.globalEffects();
        const vsTags = [
          ...(args.concentration === true ? ['concentration'] : []),
          ...(str(args.damage_type) !== undefined ? [str(args.damage_type)!] : []),
        ];
        const saveMods = computeSaveStateMods(ch, ability, {
          explicitAdvantage: adv,
          ...(bonusDice !== undefined ? { explicitBonusDice: bonusDice } : {}),
          vsTags,
          campaign: c,
          globalEffects,
        });
        if (saveMods.autoFail) {
          const id = rollId(c, exec);
          const concBroken = args.concentration === true
            ? [...breakConcentration(c, ch.name, '专注豁免失败'), ...checkAllAirborneCrashes(c, service.roller, globalEffects)]
            : [];
          const concLine = concBroken.length > 0 ? `\n${concBroken.join('；')}` : '';
          return `${ch.name} ${label}：自动失败（${saveMods.autoFailReason ?? '状态限制'}）${dc !== undefined ? ' → 失败' : ''} #R${id}${spentNote}${concLine}\n${secret ? HIDDEN_ROLL_NOTE : SECRET_NOTE}${combatLedgerSuffix(c)}`;
        }
        const extraRoll = bonusDice === undefined ? undefined : rollExpression(bonusDice, service.roller);
        let autoDiceTotal = 0;
        const autoDiceDetails: string[] = [];
        for (const expr of saveMods.autoDice) {
          const m = /^([+-])(.+)$/.exec(expr)!;
          const r = rollExpression(m[2]!, service.roller);
          autoDiceTotal += m[1] === '-' ? -r.total : r.total;
          autoDiceDetails.push(`${m[1]}${r.detail}`);
        }
        const bonus = (int(args.bonus) ?? 0) + (extraRoll?.total ?? 0) + autoDiceTotal + saveMods.flatBonus;
        const extraNote = extraRoll === undefined ? '' : `（含额外骰 ${extraRoll.detail}）`;
        const id = rollId(c, exec);
        const roll = rollD20(checkModifier(ch, kind, ability, skill) + bonus, saveMods.advantage, service.roller);
        const stateSummary = formatStateModSummary(
          saveMods.advReasons,
          saveMods.disadvReasons,
          saveMods.advantage,
          [...saveMods.flatBonusReasons, ...autoDiceDetails],
        );
        const stateSuffix = stateSummary !== undefined ? ` ${stateSummary}` : '';
        const passed = dc === undefined ? undefined : roll.total >= dc;
        const verdict = passed === undefined
          ? ''
          : ` → ${passed ? '成功' : '失败'}${roll.natural === 20 ? '（天然 20）' : (roll.natural === 1 ? '（天然 1）' : '')}`;
        const concBroken = passed === false && args.concentration === true && !wantHold
          ? [...breakConcentration(c, ch.name, '专注豁免失败'), ...checkAllAirborneCrashes(c, service.roller, globalEffects)]
          : [];
        const concLine = concBroken.length > 0 ? `\n${concBroken.join('；')}` : '';
        const head = `${ch.name} ${label}：${roll.detail}${extraNote}${stateSuffix}${verdict} #R${id}${spentNote}${concLine}`;
        if (wantHold) {
          const p: PendingCheck = {
            kind: 'roll', seq: id, at: Date.now(), attacker: ch.name, target: ch.name, label,
            rolls: [{ name: ch.name, natural: roll.natural, modifier: roll.modifier, advantage: saveMods.advantage, total: roll.total, detail: `${roll.detail}${extraNote}${stateSuffix}`, mod: 0 }],
            ...(dc !== undefined ? { dc } : {}),
            ...(args.concentration === true ? { concentrationCheck: true } : {}),
            damageMod: 0, reactors: holdFor, declined: [], claimed: [], used: [],
          };
          setPendingRoll(c, p);
          deps.onPendingAttack?.(recordOf(exec));
          return `${head}\n${holdNotice(p)}\n${SECRET_NOTE}${combatLedgerSuffix(c)}`;
        }
        return `${head}\n${secret ? HIDDEN_ROLL_NOTE : SECRET_NOTE}${combatLedgerSuffix(c)}`;
      }

      const checkMods = (kind === 'skill' || kind === 'ability') && args.ignore_state_mods !== true
        ? computeCheckStateMods(c, ch, ability, { explicitAdvantage: adv })
        : undefined;
      const effectiveCheckAdv = checkMods !== undefined ? checkMods.advantage : adv;
      const extraRoll = bonusDice === undefined ? undefined : rollExpression(bonusDice, service.roller);
      const bonus = (int(args.bonus) ?? 0) + (extraRoll?.total ?? 0) + (checkMods?.flatBonus ?? 0);
      const extraNote = extraRoll === undefined ? '' : `（含额外骰 ${extraRoll.detail}）`;
      const id = rollId(c, exec);
      const roll = rollD20(checkModifier(ch, kind, ability, skill) + bonus, effectiveCheckAdv, service.roller);
      const stateSummary = checkMods !== undefined
        ? formatStateModSummary(checkMods.advReasons, checkMods.disadvReasons, effectiveCheckAdv, checkMods.flatBonusReasons)
        : undefined;
      const stateSuffix = stateSummary !== undefined ? ` ${stateSummary}` : '';
      const verdict = dc === undefined
        ? ''
        : ` → ${roll.total >= dc ? '成功' : '失败'}${roll.natural === 20 ? '（天然 20）' : (roll.natural === 1 ? '（天然 1）' : '')}`;
      const concBroken = kind === 'save' && dc !== undefined && roll.total < dc && args.concentration === true && !wantHold
        ? breakConcentration(c, ch.name, '专注豁免失败')
        : [];
      const concLine = concBroken.length > 0 ? `\n${concBroken.join('；')}` : '';
      const noteLines = (checkMods?.notes ?? []).map((n) => `\n【状态提示】${n}`).join('');
      const head = `${ch.name} ${label}：${roll.detail}${extraNote}${stateSuffix}${verdict} #R${id}${spentNote}${concLine}${noteLines}`;
      if (wantHold) {
        const p: PendingCheck = {
          kind: 'roll', seq: id, at: Date.now(), attacker: ch.name, target: ch.name, label,
          rolls: [{ name: ch.name, natural: roll.natural, modifier: roll.modifier, advantage: effectiveCheckAdv, total: roll.total, detail: `${roll.detail}${extraNote}${stateSuffix}`, mod: 0 }],
          ...(dc !== undefined ? { dc } : {}),
          ...(kind === 'save' && args.concentration === true ? { concentrationCheck: true } : {}),
          damageMod: 0, reactors: holdFor, declined: [], claimed: [], used: [],
        };
        setPendingRoll(c, p);
        deps.onPendingAttack?.(recordOf(exec));
        return `${head}\n${holdNotice(p)}\n${SECRET_NOTE}${combatLedgerSuffix(c)}`;
      }
      return `${head}\n${secret ? HIDDEN_ROLL_NOTE : SECRET_NOTE}${combatLedgerSuffix(c)}`;
    });
  }

  register(
    'dnd_apply',
    'Apply decided damage/heal/temp_hp/conditions (`target` or atomic `targets` batch; `damage_roll`/`heal_roll` roll once; no attack/save rolls—use `dnd_check`). '
    + 'Also resolves pending roll/movement: `reaction`, `ask_reactions`, `decline`, `settle` (once all answered), `cancel`. '
    + 'Sentinel counter: register `{by,name}` here, then `dnd_check reaction=true` after settle. Never manually remove 死亡 or heal dead monsters.',
    {
      target: { type: 'string', description: 'Single target or pending roll/move target (mutually exclusive with `targets`).' },
      targets: {
        type: 'array', minItems: 1, maxItems: 20,
        description: 'Atomic batch (inherits top-level fields unless overridden; cannot combine with pending reaction/move).',
        items: {
          type: 'object', properties: {
            name: { type: 'string' }, damage: { type: 'integer' }, heal: { type: 'integer' }, temp_hp: { type: 'integer' },
            damage_type: { type: 'string' }, defense: { type: 'string', enum: ['resistant', 'immune', 'vulnerable'] },
            add_conditions: { type: 'array', items: { type: 'string' } }, remove_conditions: { type: 'array', items: { type: 'string' } },
            override_size: { type: 'string' }, override_footprint: { type: 'integer' }, size_delta: { type: 'integer' },
            drop_concentration: { type: 'boolean' }, rounds: { type: 'integer' },
          }, required: ['name'], additionalProperties: false,
        },
      },
      damage: { type: 'integer' },
      damage_roll: { type: 'string', description: 'Roll damage once for all targets (instead of `damage`).' },
      heal_roll: { type: 'string', description: 'Roll heal once for all targets (instead of `heal`).' },
      defense: { type: 'string', enum: ['resistant', 'immune', 'vulnerable'] },
      damage_type: { type: 'string', description: 'e.g. 光耀/心灵 (radiant beats Undead Fortitude).' },
      crit: { type: 'boolean' },
      heal: { type: 'integer' },
      temp_hp: { type: 'integer' },
      caster: { type: 'string', description: 'Healer/caster name (auto heal bonuses & conc binding).' },
      spell_name: { type: 'string', description: 'Direct spell name (e.g. 魔法飞弹; triggers Shield/Counterspell).' },
      slot_level: { type: 'integer', description: 'Spell slot level 1-9.' },
      preserve_life: { type: 'boolean', description: '保全生命: cap heal at half effective max HP.' },
      drop_concentration: { type: 'boolean', description: 'Break target concentration & clear bound effects/zones.' },
      concentration: { type: 'boolean', description: 'Bind `add_conditions` to `caster` concentration.' },
      rounds: { type: 'integer', description: 'Duration rounds for `add_conditions`.' },
      add_conditions: { type: 'array', items: { type: 'string' } },
      remove_conditions: { type: 'array', items: { type: 'string' } },
      override_size: { type: 'string', description: 'Dynamic size tied to `add_conditions` (auto-reverts).' },
      override_footprint: { type: 'integer', description: 'Custom footprint width (1-8) with `override_size`.' },
      size_delta: { type: 'integer', description: 'Relative size step shift (+/-; 变巨术/缩小术 auto-apply).' },
      save_dc: { type: 'integer', minimum: 1, description: 'DC for directly applied ongoing repeat-save effect.' },
      wake_by: { type: 'string', description: 'Action spent to wake `target` (use with `declared_by`).' },
      wake_effect: { type: 'string', description: 'Specific effect to wake from.' },
      reaction: {
        type: 'object',
        description: 'Pending roll reaction (`target`=attacked or roller): attack_mod/ac_mod/damage_mod/reroll/counterspell/spend. PCs need authorization (auto-matched) or `dm_override=true`.',
        properties: {
          by: { type: 'string' },
          name: { type: 'string' },
          authorization: { type: 'string', description: 'One-use server token (optional if granted or dm_override).' },
          dm_override: { type: 'boolean', description: 'Bypass auth/declined for delegated PC or ruling; explain in reply.' },
          attack_mod: { type: 'string', description: 'Added to pending d20 total (e.g. "-1d6", "+10").' },
          ac_mod: { type: 'integer', description: 'Attacks: added to target AC (e.g. 5).' },
          damage_mod: { type: 'string', description: 'Added to damage (e.g. "-1d6").' },
          reroll: {
            type: 'string',
            enum: ['d20'],
            description: 'Reroll d20 (replaces old roll & recomputes outcome).',
          },
          spend: { type: 'string', description: 'Resource spent.' },
          spend_amount: { type: 'integer', description: 'Units spent (default ReactionDef.cost or 1).' },
          counterspell: { type: 'boolean', description: 'Resolve 法术反制 against pending spell.' },
          spell_ability: { type: 'string', description: 'Counterspell casting ability (int/wis/cha; auto-inferred).' },
          slot_level: { type: 'integer', description: 'Reaction spell slot level 1-9.' },
          save_dc: { type: 'integer', minimum: 1, description: '5R Counterspell save DC (defaults to 8 + prof + casting mod).' },
        },
        required: ['by', 'name'],
        additionalProperties: false,
      },
      ask_reactions: {
        type: 'array',
        description: 'Add manual PC reaction to CURRENT pending roll (cannot combine with reaction/decline/settle/cancel).',
        items: { type: 'object', properties: { by: { type: 'string' }, name: { type: 'string' } }, required: ['by', 'name'], additionalProperties: false },
      },
      decline: {
        type: 'array',
        items: { type: 'string' },
        description: 'Characters declining reaction (or skipped if absent; say in reply).',
      },
      settle: { type: 'boolean', description: 'Apply pending roll once all answered.' },
      cancel: { type: 'boolean', description: 'Drop pending roll (spent resources remain; full revert uses `dnd_undo`).' },
      ignore_state_mods: { type: 'boolean', description: 'Bypass automatic 狂暴/石化 resistance & 倒地 stand-up cost.' },
      declared_by: { type: 'string', description: 'Optional #U owner cross-check (not reaction consent).' },
      dm_override: { type: 'boolean', description: 'Bypass PC reaction/swap auth/locks for delegated PC or ruling; explain in reply.' },
    },
    [],
    (args, exec) => mutate(exec, (c) => {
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
      if (args.targets !== undefined && (args.settle === true || args.cancel === true || args.reaction !== undefined || args.decline !== undefined || args.ask_reactions !== undefined)) {
        throw new Error('批量 targets 不能和反应/待结算混用；先处理停止点');
      }
      if (args.settle === true || args.cancel === true || args.reaction !== undefined || args.decline !== undefined || args.ask_reactions !== undefined) {
        if (c.initiative?.pending === undefined && c.initiative?.movement !== undefined) {
          if (args.ask_reactions !== undefined) throw new Error('移动借机名单由路径和触及范围计算；ask_reactions 只用于待结算骰子');
          if (args.reaction !== undefined) throw new Error('移动借机用 dnd_check type=attack reaction=true 结算，不用 dnd_apply reaction 改数值');
          const text = resolveMovement(c, args, { roller: service.roller, globalEffects: service.globalEffects() });
          if (c.initiative?.movement !== undefined) deps.onPendingAttack?.(recordOf(exec));
          else deps.onTurnChange?.(recordOf(exec));
          return text;
        }
        const { text, reopened } = resolvePending(c, args, exec);
        const remaining = reactionWindow(c);
        if (remaining?.kind === 'move') deps.onPendingAttack?.(recordOf(exec));
        else if (remaining === undefined && c.initiative !== undefined) deps.onTurnChange?.(recordOf(exec));
        else if (reopened) deps.onPendingAttack?.(recordOf(exec));
        return text;
      }
      const batch = args.targets !== undefined;
      if (batch && args.target !== undefined) throw new Error('target 和 targets 二选一');
      if (batch && (!Array.isArray(args.targets) || args.targets.length === 0 || args.targets.length > 20)) throw new Error('targets 要是 1-20 项的数组');
      if (batch) assertNoPending(c, '批量结算');
      const seen = new Set<string>();
      const resolved = (batch ? args.targets as unknown[] : [{ name: args.target }]).map((raw) => {
        const item = raw as Record<string, unknown> | null;
        const ch = requireCharacter(c, String(item?.name ?? ''));
        if (seen.has(ch.name)) throw new Error(`targets 重复列出「${ch.name}」，不会重复扣血`);
        seen.add(ch.name);
        const values = { ...args, ...item };
        for (const key of ['damage', 'heal', 'temp_hp']) {
          if (values[key] !== undefined && (typeof values[key] !== 'number' || !Number.isInteger(values[key]) || (values[key] as number) < 0)) throw new Error(`${ch.name} 的 ${key} 要是非负整数`);
        }
        if (values.defense !== undefined && parseDefense(values.defense) === undefined) throw new Error(`${ch.name} 的 defense 不认识`);
        return { ch, values };
      });
      if (args.damage !== undefined && args.damage_roll !== undefined) throw new Error('damage 和 damage_roll 二选一');
      if (args.heal !== undefined && args.heal_roll !== undefined) throw new Error('heal 和 heal_roll 二选一');
      for (const { ch, values } of resolved) {
        const hasDmg = int(values.damage) !== undefined || str(args.damage_roll) !== undefined;
        const hasHeal = int(values.heal) !== undefined || str(args.heal_roll) !== undefined;
        if (hasDmg && hasHeal) {
          throw new Error(`不能对同一目标「${ch.name}」同时传 damage 和 heal；请分清本次是受伤还是治疗（若需修正角色卡生命上限请用 dnd_character update）`);
        }
      }
      const globalEffects = service.globalEffects();
      const casterName = str(args.caster);
      const casterCh = casterName !== undefined ? requireCharacter(c, casterName) : undefined;
      const spellName = str(args.spell_name);
      if (casterCh !== undefined && spellName !== undefined && args.ignore_state_mods !== true) {
        const turn = ensureTurnState(c);
        assertTurnActionAllowed(turn, casterCh, 'action');
        if (turn?.actor === casterCh.name && hasCondition(casterCh, '迟缓术')) turn.actionUsed ??= spellName;
      }
      const slotLevel = int(args.slot_level);
      const damageRoll = str(args.damage_roll) === undefined ? undefined : rollExpression(String(args.damage_roll), service.roller);
      const healRoll = str(args.heal_roll) === undefined ? undefined : rollExpression(String(args.heal_roll), service.roller);
      const rollSeqId = damageRoll !== undefined || healRoll !== undefined ? rollId(c, exec) : undefined;
      if (c.initiative !== undefined && casterCh?.kind === 'monster'
        && (spellName !== undefined || (slotLevel !== undefined && str(args.damage_type) === '力场'))) {
        const effSpellName = spellName ?? '魔法飞弹';
        const mmTargets = resolved.flatMap(({ ch, values }) => {
          const dmg = int(values.damage) ?? damageRoll?.total;
          if (dmg === undefined || dmg <= 0) return [];
          const explicitDef = parseDefense(values.defense);
          const def = args.ignore_state_mods === true
            ? explicitDef
            : computeDefenseStateMod(ch, str(values.damage_type), explicitDef, c, globalEffects).defense;
          return [{ name: ch.name, damage: dmg, ...(def !== undefined ? { defense: def } : {}) }];
        });
        const spellReactors = mmTargets.length > 0
          ? eligibleSpellReactors(c, casterCh, { spellName: effSpellName, targets: mmTargets.map((t) => t.name) })
          : [];
        if (spellReactors.length > 0) {
          const id = rollSeqId ?? rollId(c, exec);
          const p: PendingSpell = {
            kind: 'spell',
            seq: id,
            at: Date.now(),
            attacker: casterCh.name,
            target: mmTargets[0]!.name,
            reactors: spellReactors,
            declined: [],
            claimed: [],
            used: [],
            spellName: effSpellName,
            spellLevel: slotLevel ?? 1,
            effect: {
              kind: 'magic_missile',
              targets: mmTargets,
              ...(damageRoll !== undefined ? { damageDetail: damageRoll.detail } : {}),
              damageType: str(args.damage_type) ?? '力场',
            },
          };
          requireInitiative(c).pending = p;
          deps.onPendingAttack?.(recordOf(exec));
          const summary = damageRoll !== undefined
            ? `${casterCh.name} 施放「${effSpellName}」伤害 ${damageRoll.detail}（还没扣） #R${id}`
            : `${casterCh.name} 施放「${effSpellName}」（伤害还没扣） #R${id}`;
          return `${summary}\n${holdNotice(p)}\n${SECRET_NOTE}`;
        }
      }
      const lines: string[] = [];
      if (rollSeqId !== undefined) {
        if (damageRoll !== undefined) lines.push(`公共伤害 ${damageRoll.detail} #R${rollSeqId}`);
        if (healRoll !== undefined) lines.push(`公共治疗 ${healRoll.detail} #R${rollSeqId}`);
      }
      let blessedHealerApplied = false;
      const allAddedNorms = new Set(
        resolved.flatMap(({ values }) => (strList(values.add_conditions) ?? []).map(normalizeCondition)),
      );
      if (casterCh !== undefined && args.concentration !== false && allAddedNorms.size > 0) {
        const hasConcAddition = args.concentration === true || [...allAddedNorms].some((n) => isDefaultConcentrationState(c, n, globalEffects));
        if (hasConcAddition) {
          const prevDifferent = concentratingSpellNames(c, casterCh.name).filter((sName) => !allAddedNorms.has(normalizeCondition(sName)));
          if (prevDifferent.length > 0) {
            const brokenPrev = [...breakConcentration(c, casterCh.name, '施放新的专注效果'), ...checkAllAirborneCrashes(c, service.roller, globalEffects)];
            lines.push(...brokenPrev);
          }
        }
      }
      const prevSpans = c.initiative !== undefined
        ? new Map(c.characters.map((x) => [x.name, effectiveSpanOf(x)]))
        : undefined;
      const isMagicMissileDirect = (spellName !== undefined && /^(?:魔法飞弹|Magic Missile)$/i.test(spellName.trim()))
        || (c.initiative !== undefined && casterCh?.kind === 'monster' && spellName === undefined && slotLevel !== undefined && str(args.damage_type) === '力场');
      for (const { ch, values } of resolved) {
        const details: string[] = [];
        const rawOverrideSize = str(values.override_size);
        const overrideSize = rawOverrideSize !== undefined ? parseCreatureSize(rawOverrideSize) : undefined;
        if (rawOverrideSize !== undefined && overrideSize === undefined) {
          throw new Error(`未知 override_size「${rawOverrideSize}」；可用 tiny/small/medium/large/huge/gargantuan（微型/小型/中型/大型/巨型/超巨型）`);
        }
        const overrideFootprint = int(values.override_footprint);
        const sizeDelta = int(values.size_delta);
        const damage = int(values.damage) ?? damageRoll?.total;
        let healing = int(values.heal) ?? healRoll?.total;
        const temp = int(values.temp_hp);
        if (damage !== undefined && damage > 0) {
          if (isMagicMissileDirect && hasActiveShield(c, ch)) {
            details.push(`${ch.name} 有「护盾术」保护，完全免疫「${spellName ?? '魔法飞弹'}」伤害`);
          } else {
            const explicitDef = parseDefense(values.defense);
            const defMod = args.ignore_state_mods === true
              ? { defense: explicitDef }
              : computeDefenseStateMod(ch, str(values.damage_type), explicitDef, c, globalEffects);
            const amount = saveDamage(damage, false, 'half', defMod.defense);
            const reasonNote = defMod.reason !== undefined ? `（${defMod.reason} → ${amount}）` : '';
            details.push(`${hpLine(applyDamage(c, ch.name, amount, { crit: args.crit === true, damageType: str(values.damage_type), roller: service.roller, globalEffects }))}${reasonNote}`);
          }
        }
        if (healing !== undefined && healing > 0) {
          const healNotes: string[] = [];
          let capHalf = args.preserve_life === true;
          if (casterCh !== undefined && args.ignore_state_mods !== true) {
            const ctx = buildFormulaContext(casterCh, slotLevel !== undefined ? { slotLevel } : {});
            for (const { def } of activeEffectDefsFor(casterCh, c.customEffects, globalEffects)) {
              const hm = def.healMod;
              if (hm === undefined) continue;
              if (hm.capAtHalfMaxHp) capHalf = true;
              if (slotLevel !== undefined && slotLevel >= 1 && hm.bonusFormula !== undefined) {
                const extra = evalIntFormula(hm.bonusFormula, ctx);
                if (extra > 0) {
                  healing += extra;
                  healNotes.push(`${def.name}+${extra}`);
                }
              }
              if (!blessedHealerApplied && ch.name !== casterCh.name && slotLevel !== undefined && slotLevel >= 1 && hm.selfHealOnOtherFormula !== undefined && !casterCh.conditions.includes('死亡')) {
                const selfGain = evalIntFormula(hm.selfHealOnOtherFormula, ctx);
                if (selfGain > 0) {
                  blessedHealerApplied = true;
                  const selfRes = heal(c, casterCh.name, selfGain);
                  lines.push(`【${def.name}】${hpLine(selfRes)}`);
                }
              }
            }
          }
          if (capHalf) {
            const halfCap = Math.floor(effectiveMaxHp(ch, c) / 2);
            const allowed = Math.max(0, halfCap - ch.hp);
            if (healing > allowed) {
              healing = allowed;
              healNotes.push(`半血上限 ${halfCap}`);
            }
          }
          if (healing > 0) {
            details.push(`${hpLine(heal(c, ch.name, healing))}${healNotes.length > 0 ? `（${healNotes.join('，')}）` : ''}`);
          } else if (healNotes.length > 0) {
            details.push(`${ch.name} 已达治疗上限（${healNotes.join('，')}），恢复 0 HP`);
          }
        }
        if (temp !== undefined && temp > 0) details.push(hpLine(grantTempHp(c, ch.name, temp)));
        if (values.drop_concentration === true) {
          const broken = [...breakConcentration(c, ch.name, '主动解除专注'), ...checkAllAirborneCrashes(c, service.roller, globalEffects)];
          details.push(broken.length > 0 ? broken.join('；') : `${ch.name} 当前没有维持中的专注效果`);
        }
        const addRounds = int(values.rounds);
        const addList = strList(values.add_conditions) ?? [];
        const saveDc = int(values.save_dc);
        let matchedRepeatSave = false;
        for (const cond of addList) {
          const normCond = normalizeCondition(cond);
          if (normCond === '诗人激励' && hasCondition(ch, '诗人激励') && args.ignore_state_mods !== true) {
            const existingSrc = ch.activeStates?.find((s) => normalizeCondition(s.name) === '诗人激励')?.source;
            details.push(
              `【去重拦截】${ch.name} 此前已持有「诗人激励」${existingSrc ? `（来自 ${existingSrc}）` : ''}，`
              + '5e 规则同一生物不可同时持有多颗（如刚误扣了吟游诗人的次数请用 dnd_resource restore 退回；确需替换传 ignore_state_mods=true）',
            );
            continue;
          }
          if (normCond === '护盾术') {
            if (hasActiveShield(c, ch) && args.ignore_state_mods !== true) {
              details.push(`【去重拦截】${ch.name} 的「护盾术」已在生效中（+5 AC 且免疫魔法飞弹，持续至自己下回合开始）`);
              continue;
            }
            activateShield(c, ch);
            details.push(`${ch.name} 激活「护盾术」（+5 AC 并免疫魔法飞弹，持续至自己下回合开始）`);
            continue;
          }
          // 兼容模型用 dnd_apply 转移「脆弱诅咒/猎人印记」等可转移专注：自动识别在场维持该专注的施法者并无损转移 source 与剩余轮数
          if (isTransferableState(c, normCond, globalEffects)) {
            const curTurnActor = c.initiative?.order[c.initiative.turn]?.name;
            let transferCaster = casterCh;
            if (transferCaster === undefined) {
              if (curTurnActor !== undefined && concentratingSpellNames(c, curTurnActor).includes(normCond)) {
                transferCaster = findCharacter(c, curTurnActor);
              } else {
                const candidates = c.characters.filter((x) => x.name !== ch.name && concentratingSpellNames(c, x.name).includes(normCond));
                if (candidates.length === 1) transferCaster = candidates[0];
              }
            }
            if (transferCaster !== undefined && concentratingSpellNames(c, transferCaster.name).includes(normCond)) {
              const tr = transferConcentration(c, transferCaster, ch, {
                spellName: normCond,
                force: args.ignore_state_mods === true,
                globalEffects,
              });
              pushLog(c, `${transferCaster.name} 将「${tr.spellName}」专注转移至 ${ch.name}`);
              details.push(`已将 ${transferCaster.name} 的「${tr.spellName}」专注转移至 ${ch.name}（剩 ${tr.roundsLeft} 轮）`);
              continue;
            }
          }
          const def = resolveEffectDef(normCond, c.customEffects, globalEffects);
          const missingDc = def?.ongoing?.repeatSave !== undefined && saveDc === undefined;
          const ongoing = missingDc ? undefined : prepareOngoingEffect(def, saveDc);
          if (ongoing?.repeatSave !== undefined) matchedRepeatSave = true;
          if (missingDc) details.push(`「${def.name}」已按直接挂状态处理。需要自动复豁免时请给原始 save_dc，或用 dnd_check spell_name 一次结算。`);
          const autoConc = casterCh !== undefined && (args.concentration === true || (args.concentration !== false && isDefaultConcentrationState(c, normCond, globalEffects)));
          const effRounds = addRounds ?? (ongoing !== undefined ? def?.defaultRounds : undefined)
            ?? (autoConc || normCond === '诗人激励' ? defaultStateRounds(normCond, slotLevel, c, globalEffects) : undefined);
          const { immune } = applyEffectConditions(c, ch, def?.ongoing?.conditions ?? [cond], {
            ...(casterCh !== undefined ? { source: casterCh.name } : {}),
            ...(autoConc ? { concentration: true, replaceConcentration: false } : {}),
            ...(effRounds !== undefined ? { roundsLeft: effRounds } : {}),
            ...(overrideSize !== undefined ? { overrideSize } : {}),
            ...(overrideFootprint !== undefined ? { overrideFootprint } : {}),
            ...(sizeDelta !== undefined && sizeDelta !== 0 ? { sizeDelta } : {}),
            ongoing,
            roller: service.roller,
            globalEffects,
          });
          if (immune.length > 0) details.push(`免疫「${immune.join('、')}」`);
        }
        if (saveDc !== undefined && addList.length > 0 && !matchedRepeatSave) {
          details.push(`已传入 save_dc=${saveDc}，但「${addList.join('、')}」未匹配到带自动复豁免的效果规则，不会自动回合复豁免；如需自动复豁免，请改传对应效果/法术名（如「人类定身术」「怪物定身术」「迟缓术」，或先用 dnd_rule 注册 ongoing），或用 dnd_check(type="save", spell_name=...) 一次结算。`);
        }
        const removals = strList(values.remove_conditions) ?? [];
        // 先移除非“倒地”状态（例如同一步挣脱擒抱并起身），再结算起身半速校验
        for (const cond of removals) {
          if (normalizeCondition(cond) !== '倒地') changeCondition(c, ch.name, cond, false, { roller: service.roller, globalEffects });
        }
        for (const cond of removals) {
          if (normalizeCondition(cond) !== '倒地') continue;
          const hadProne = hasCondition(ch, '倒地');
          if (hadProne && args.ignore_state_mods !== true && c.initiative !== undefined
            && c.initiative.order[c.initiative.turn]?.name === ch.name && ch.hp > 0) {
            const moveInfo = movementSpeedInfo(ch, 30, undefined, c);
            if (moveInfo.zeroSpeed) {
              throw new Error(`${ch.name} 当前速度为 0（${moveInfo.zeroReasons.join('、')}），不能消耗半速起身（若受特殊效果直接扶起请传 ignore_state_mods=true）`);
            }
            const ts = ensureTurnState(c);
            if (ts !== undefined && ts.stoodUp !== true) {
              const standCost = Math.floor(moveInfo.baseSpeed / 2);
              const isDashed = c.initiative.dashed?.includes(ch.name) === true;
              const avail = moveInfo.baseSpeed * (isDashed ? 2 : 1);
              const prevMoved = c.initiative.moved?.[ch.name] ?? 0;
              if (prevMoved + standCost > avail) {
                throw new Error(`${ch.name} 剩余移动力不足以起身（需 ${standCost} 尺，本回合已移动 ${prevMoved}/${avail} 尺）`);
              }
              (c.initiative.moved ??= {})[ch.name] = prevMoved + standCost;
              ts.stoodUp = true;
              details.push(`起身消耗 ${standCost} 尺移动力（本回合移动 ${prevMoved + standCost}/${avail} 尺）`);
            }
          }
          changeCondition(c, ch.name, cond, false, { roller: service.roller, globalEffects });
        }
        if (details.length === 0) details.push(ch.kind === 'monster' ? `${ch.name} 状态已更新` : `${ch.name} HP ${ch.hp}/${ch.maxHp}`);
        details.push(`状态：${ch.conditions.join('、') || '无'}`);
        lines.push(details.join('；'));
      }
      if (prevSpans !== undefined) {
        for (const ch of c.characters) {
          const beforeSpan = prevSpans.get(ch.name);
          const afterSpan = effectiveSpanOf(ch);
          if (beforeSpan === undefined || beforeSpan === afterSpan || cellOf(c, ch) === undefined) continue;
          if (afterSpan > beforeSpan) {
            const resizeNote = adjustAnchorOnResize(c, ch);
            if (resizeNote !== undefined) lines.push(resizeNote);
          } else {
            lines.push(`${ch.name} 体型恢复为${SIZE_NAMES[effectiveSizeOf(ch)]}${afterSpan > 1 ? `（${afterSpan}×${afterSpan}）` : '（1×1）'}`);
          }
        }
      }
      if (c.initiative !== undefined && casterCh !== undefined && casterCh.kind !== 'monster'
        && (spellName !== undefined || slotLevel !== undefined)) {
        lines.push(...hostileSpellcasterHints(c, casterCh, { kind: 'spell', ...(spellName !== undefined ? { spellName } : {}) }));
      }
      return `${lines.join('\n')}${combatLedgerSuffix(c)}`;
    }),
  );
}
