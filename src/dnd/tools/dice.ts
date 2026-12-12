/** 掷骰与结算。工具说明与参数在这里注册，检定、反应和直接效果各自处理。 */
import { rollExpression } from '../dice.ts';
import { runApply } from './apply.ts';
import { MAX_BATCH_ATTACKS, MAX_BATCH_RIDERS, runCheck } from './check.ts';
import { HIDDEN_ROLL_NOTE, str, type ToolKit } from './shared.ts';

export function registerDiceTools(kit: ToolKit): void {
  const { register, service } = kit;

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
    CHECK_PROPERTIES,
    ['character', 'type'],
    (args, exec) => runCheck(kit, args, exec),
  );

  register(
    'dnd_apply',
    'Apply decided damage/heal/temp_hp/conditions (`target` or atomic `targets` batch; `damage_roll`/`heal_roll` roll once; no attack/save rolls—use `dnd_check`). '
    + 'Also resolves pending roll/movement: `reaction`, `ask_reactions`, `decline`, `settle` (once all answered), `cancel`. '
    + 'Sentinel counter: register `{by,name}` here, then `dnd_check reaction=true` after settle. Never manually remove 死亡 or heal dead monsters.',
    APPLY_PROPERTIES,
    [],
    (args, exec) => runApply(kit, args, exec),
  );
}

const CHECK_PROPERTIES = {
  character: { type: 'string', description: 'Roller name (or source for save `targets`).' },
  type: { type: 'string', enum: ['skill', 'ability', 'save', 'attack', 'death'] },
  skill: { type: 'string', description: 'skill: e.g. "察觉"/"stealth".' },
  ability: { type: 'string', description: 'ability/save name, or attack override (required for spell attacks).' },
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
  weapon: { type: 'string', description: 'attack: sheet weapon name (if missing, add via `dnd_character` first).' },
  damage: { type: 'string', description: 'attack: spell/special damage or extra dice added to `weapon`; save: full damage rolled once.' },
  damage_type: { type: 'string', description: 'e.g. 光耀/火焰 (radiant beats Undead Fortitude).' },
  advantage: { type: 'string', enum: ['none', 'advantage', 'disadvantage'] },
  crit_on: { type: 'integer', description: 'attack: min natural d20 for crit (18-20).' },
  bonus: { type: 'integer', description: 'Situational flat mod only (sheet bonuses are automatic).' },
  bonus_dice: { type: 'string', description: 'Extra d20 dice rolled by tool (e.g. "1d4"; never pre-roll).' },
  spend: { type: 'string', description: 'Resource spent BEFORE rolling (even on miss; player-declared only).' },
  spell_name: { type: 'string', description: 'Spell name (enables Counterspell/Shield reactions).' },
  spell_level: { type: 'integer', description: 'Spell level 0-9 (inferred from `spend`; Counterspell DC).' },
  is_spell: { type: 'boolean', description: 'false for non-spells (breath/traps; skips Counterspell).' },
  on_hit: {
    type: 'object',
    description: 'Pre-authorized conditional rider (e.g. Smite): resolves after final hit, doubles on crit, 0 cost on miss.',
    properties: {
      name: { type: 'string' }, damage: { type: 'string' }, damage_type: { type: 'string' }, spend: { type: 'string' },
      critical_only: { type: 'boolean', description: 'Spend only on final crit.' },
      defense: { type: 'string', enum: ['resistant', 'immune', 'vulnerable'] },
    }, required: ['damage', 'damage_type', 'spend'], additionalProperties: false,
  },
  secret: { type: 'boolean', description: 'Hidden roll/DC; still narrate outcome in reply.' },
  hold: { type: 'boolean', description: 'Combat: hold settlement for NPC/monster reaction (PC reactions auto-hold).' },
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
  declared_by: { type: 'string', description: 'PC action owner #U id (e.g. "U3"); omit for monsters/NPCs.' },
  reaction: { type: 'boolean', description: 'Off-turn/OA/contested roll (PC OA spends reaction & needs authorization).' },
  use_reaction: { type: 'boolean', description: 'Explicitly spend reaction for a check/save feature.' },
  concentration: { type: 'boolean', description: 'save: conc check (breaks on fail) or bind `on_fail_conditions` to caster concentration.' },
  rounds: { type: 'integer', description: 'save: duration rounds for `on_fail_conditions`.' },
  ignore_state_mods: { type: 'boolean', description: 'Bypass automatic 5e condition mods.' },
  skip_mastery: { type: 'boolean', description: '5R attack: skip optional weapon mastery trigger (e.g. Graze/Topple).' },
  cleave: { type: 'boolean', description: '5R attack: Cleave mastery extra strike (strips positive ability mod from damage & marks once-per-turn used).' },
  authorization: { type: 'string', description: 'PC OA one-use server token (auto-matched if already granted).' },
  dm_override: { type: 'boolean', description: 'Override delegated PC / reaction / OA authorization; explain in reply.' },
};

const APPLY_PROPERTIES = {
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
};
