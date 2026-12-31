/** 掷骰与结算。工具说明与参数在这里注册，检定、反应和直接效果各自处理。 */
import { rollExpression } from '../../../dnd/dice.ts';
import { DEFENSE_NAMES } from '../../../dnd/save-effect.ts';
import { runApply } from './apply.ts';
import { MAX_BATCH_ATTACKS, MAX_BATCH_RIDERS, runCheck } from './check.ts';
import { HIDDEN_ROLL_NOTE, str, type ToolKit } from './shared.ts';
import * as param from './parameters.ts';

export function registerDiceTools(kit: ToolKit): void {
  const { register, service } = kit;

  register(
    'dnd_roll',
    'Roll dice for the D&D game (damage, random tables, anything not covered by dnd_check). Never invent dice '
    + 'results yourself: always call this. Supports NdM, NdMkhX/klX, constants joined by + or -, e.g. "2d6+3", "4d6kh3".',
    {
      expression: param.text('Dice expression, e.g. "1d8+2".'),
      reason: param.text('What the roll is for, e.g. "长剑伤害".'),
      secret: param.flag('DM-only roll: do not tell players the number.'),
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
  character: param.text('Roller name (or source for save `targets`).'),
  type: param.choice(['skill', 'ability', 'save', 'attack', 'death']),
  skill: param.text('skill: e.g. "察觉"/"stealth".'),
  ability: param.text('ability/save name, or attack override (required for spell attacks).'),
  dc: param.integer('Secret DC.'),
  target: param.text('attack: target name.'),
  attacks: {
    type: 'array', minItems: 2, maxItems: MAX_BATCH_ATTACKS,
    description: 'Batch same-turn strikes (same attacker/target/weapon); stops on reaction, conc save or downed target. Use single calls for resource spends/choices.',
    items: {
      type: 'object', additionalProperties: false,
      properties: {
        damage: param.text('Strike damage (extra dice if weapon set).'),
        damage_type: param.text(),
        riders: {
          type: 'array', minItems: 1, maxItems: MAX_BATCH_RIDERS,
          description: 'Unconditional extra damage (separate defense; no resource spend).',
          items: {
            type: 'object', additionalProperties: false, required: ['damage', 'damage_type'],
            properties: { damage: param.text(), damage_type: param.text() },
          },
        },
      },
    },
  },
  // 模型只看到对象形式；运行时仍兼容旧的字符串目标。
  targets: param.rows('save: saving creatures (use even for 1 target; `character`=source).', ['name'], {
    name: param.text(),
    advantage: param.choice(['none', 'advantage', 'disadvantage']),
    bonus: param.integer(),
    bonus_dice: param.text('Per-target save dice (overrides global; ""=none; never pre-roll).'),
    defense: param.choice(Object.keys(DEFENSE_NAMES)),
  }),
  on_save: param.choice(['half', 'none'], 'save: default half.'),
  on_fail_conditions: param.strings('save: conditions applied to failing targets.'),
  defense: param.choice(Object.keys(DEFENSE_NAMES), 'Target damage defense.'),
  weapon: param.text('attack: sheet weapon name (if missing, add via `dnd_character` first).'),
  damage: param.text('attack: spell/special damage or extra dice added to `weapon`; save: full damage rolled once.'),
  damage_type: param.text('e.g. 光耀/火焰 (radiant beats Undead Fortitude).'),
  advantage: param.choice(['none', 'advantage', 'disadvantage']),
  crit_on: param.integer('attack: min natural d20 for crit (18-20).'),
  bonus: param.integer('Situational flat mod only (sheet bonuses are automatic).'),
  bonus_dice: param.text('Extra d20 dice rolled by tool (e.g. "1d4"; never pre-roll).'),
  spend: param.text('Resource spent BEFORE rolling (even on miss; player-declared only).'),
  spell_name: param.text('Spell name (enables Counterspell/Shield reactions).'),
  spell_level: param.integer('Spell level 0-9 (inferred from `spend`; Counterspell DC).'),
  is_spell: param.flag('false for non-spells (breath/traps; skips Counterspell).'),
  on_hit: {
    type: 'object',
    description: 'Pre-authorized conditional rider (e.g. Smite): resolves after final hit, doubles on crit, 0 cost on miss.',
    properties: {
      name: param.text(), damage: param.text(), damage_type: param.text(), spend: param.text(),
      critical_only: param.flag('Spend only on final crit.'),
      defense: param.choice(Object.keys(DEFENSE_NAMES)),
    }, required: ['damage', 'damage_type', 'spend'], additionalProperties: false,
  },
  secret: param.flag('Hidden roll/DC; still narrate outcome in reply.'),
  hold: param.flag('Combat: hold settlement for NPC/monster reaction (PC reactions auto-hold).'),
  hold_for: param.rows('Hold and prompt specific players with buttons (DM checks eligibility).', ['by', 'name'], { by: param.text(), name: param.text() }),
  declared_by: param.text('PC action owner #U id (e.g. "U3"); omit for monsters/NPCs.'),
  reaction: param.flag('Off-turn/OA/contested roll (PC OA spends reaction & needs authorization).'),
  use_reaction: param.flag('Explicitly spend reaction for a check/save feature.'),
  concentration: param.flag('save: conc check (breaks on fail) or bind `on_fail_conditions` to caster concentration.'),
  rounds: param.integer('save: duration rounds for `on_fail_conditions`.'),
  ignore_state_mods: param.flag('Bypass automatic 5e condition mods.'),
  skip_mastery: param.flag('5R attack: skip optional weapon mastery trigger (e.g. Graze/Topple).'),
  cleave: param.flag('5R attack: Cleave mastery extra strike (strips positive ability mod from damage & marks once-per-turn used).'),
  authorization: param.text('PC OA one-use server token (auto-matched if already granted).'),
  dm_override: param.flag('Override delegated PC / reaction / OA authorization; explain in reply.'),
};

const APPLY_PROPERTIES = {
  target: param.text('Single target or pending roll/move target (mutually exclusive with `targets`).'),
  targets: {
    type: 'array', minItems: 1, maxItems: 20,
    description: 'Atomic batch (inherits top-level fields unless overridden; cannot combine with pending reaction/move).',
    items: {
      type: 'object', properties: {
        name: param.text(), damage: param.integer(), heal: param.integer(), temp_hp: param.integer(),
        damage_type: param.text(), defense: param.choice(Object.keys(DEFENSE_NAMES)),
        add_conditions: param.strings(), remove_conditions: param.strings(),
        override_size: param.text(), override_footprint: param.integer(), size_delta: param.integer(),
        drop_concentration: param.flag(), rounds: param.integer(),
      }, required: ['name'], additionalProperties: false,
    },
  },
  damage: param.integer(),
  damage_roll: param.text('Roll damage once for all targets (instead of `damage`).'),
  heal_roll: param.text('Roll heal once for all targets (instead of `heal`).'),
  defense: param.choice(Object.keys(DEFENSE_NAMES)),
  damage_type: param.text('e.g. 光耀/心灵 (radiant beats Undead Fortitude).'),
  crit: param.flag(),
  heal: param.integer(),
  temp_hp: param.integer(),
  caster: param.text('Healer/caster name (auto heal bonuses & conc binding).'),
  spell_name: param.text('Direct spell name (e.g. 魔法飞弹; triggers Shield/Counterspell).'),
  slot_level: param.integer('Spell slot level 1-9.'),
  preserve_life: param.flag('保全生命: cap heal at half effective max HP.'),
  drop_concentration: param.flag('Break target concentration & clear bound effects/zones.'),
  concentration: param.flag('Bind `add_conditions` to `caster` concentration.'),
  rounds: param.integer('Duration rounds for `add_conditions`.'),
  add_conditions: param.strings(),
  remove_conditions: param.strings(),
  override_size: param.text('Dynamic size tied to `add_conditions` (auto-reverts).'),
  override_footprint: param.integer('Custom footprint width (1-8) with `override_size`.'),
  size_delta: param.integer('Relative size step shift (+/-; 变巨术/缩小术 auto-apply).'),
  save_dc: { type: 'integer', minimum: 1, description: 'DC for directly applied ongoing repeat-save effect.' },
  wake_by: param.text('Action spent to wake `target` (use with `declared_by`).'),
  wake_effect: param.text('Specific effect to wake from.'),
  reaction: {
    type: 'object',
    description: 'Pending roll reaction (`target`=attacked or roller): attack_mod/ac_mod/damage_mod/reroll/counterspell/spend. PCs need authorization (auto-matched) or `dm_override=true`.',
    properties: {
      by: param.text(),
      name: param.text(),
      authorization: param.text('One-use server token (optional if granted or dm_override).'),
      dm_override: param.flag('Bypass auth/declined for delegated PC or ruling; explain in reply.'),
      attack_mod: param.text('Added to pending d20 total (e.g. "-1d6", "+10").'),
      ac_mod: param.integer('Attacks: added to target AC (e.g. 5).'),
      damage_mod: param.text('Added to damage (e.g. "-1d6").'),
      reroll: param.choice(['d20'], 'Reroll d20 (replaces old roll & recomputes outcome).'),
      spend: param.text('Resource spent.'),
      spend_amount: param.integer('Units spent (default ReactionDef.cost or 1).'),
      counterspell: param.flag('Resolve 法术反制 against pending spell.'),
      spell_ability: param.text('Counterspell casting ability (int/wis/cha; auto-inferred).'),
      slot_level: param.integer('Reaction spell slot level 1-9.'),
      save_dc: { type: 'integer', minimum: 1, description: '5R Counterspell save DC (defaults to 8 + prof + casting mod).' },
    },
    required: ['by', 'name'],
    additionalProperties: false,
  },
  ask_reactions: param.rows('Add manual PC reaction to CURRENT pending roll (cannot combine with reaction/decline/settle/cancel).', ['by', 'name'], { by: param.text(), name: param.text() }),
  decline: param.strings('Characters declining reaction (or skipped if absent; say in reply).'),
  settle: param.flag('Apply pending roll once all answered.'),
  cancel: param.flag('Drop pending roll (spent resources remain; full revert uses `dnd_undo`).'),
  ignore_state_mods: param.flag('Bypass automatic 狂暴/石化 resistance & 倒地 stand-up cost.'),
  declared_by: param.text('Optional #U owner cross-check (not reaction consent).'),
  dm_override: param.flag('Bypass PC reaction/swap auth/locks for delegated PC or ruling; explain in reply.'),
};
