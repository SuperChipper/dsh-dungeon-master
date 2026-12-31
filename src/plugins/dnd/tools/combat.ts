/** 战斗工具注册：先攻、战场与私下请示。 */
import { TERRAIN_KINDS, TERRAIN_SURFACES } from '../../../dnd/terrain.ts';
import { runInitiative } from './initiative.ts';
import { MOVEMENT_ACTIONS, runPosition, ZONE_OPTIONS } from './position.ts';
import { str, type ToolKit } from './shared.ts';
import * as param from './parameters.ts';

export function registerCombatTools(kit: ToolKit): void {
  const { register, recordOf } = kit;
  register(
    'dnd_initiative',
    'Combat initiative. start: roll room/participants (`surprised` skips R1 & blocks reactions; fixed total uses sheet `init_bonus`, temp dice go in `bonus={name:"1d8"}`, never double-add). '
    + 'next: end current turn (PC turn needs `declared_by`). join/leave: add latecomers or remove fleeing/off-battle combatants without ending combat. '
    + 'reinforce: pull guards from `from_room` (auto-spawns unvisited encounter) or fire `trigger` into fight room and join. '
    + 'alert: manage DM-only round reminders. pause/resume: suspend combat for parley without losing state. '
    + 'ready: record/clear Ready Action (expires next turn start). goto/end/status: move pointer, exit combat, show order.',
    INITIATIVE_PROPERTIES, ['action'], (args, exec) => runInitiative(kit, args, exec),
  );
  register(
    'dnd_position',
    'Combat battle grid (5 ft/cell, x east, y south, diagonals 5 ft); sole truth for distance/adjacency/OA. '
    + 'terrain/clear_terrain: define room map (persisted, replaces room map) or clear custom map back to module art. '
    + 'set: initial/join/forced placement ONLY (never bypass OA); use `formation` + enemy `placements`, `mount` or `name`+`x/y`/`near`. Draft map: draw terrain first or specify x/y per creature. '
    + 'mount/dismount: mount/dismount a willing creature within 5 ft (costs half speed; rider and mount legally share cells and move together—never fake riding with `z`; controlled mounts may move on the rider\'s turn). '
    + 'move/swap: creature movement or consenting ally cell-swap (`swap`). Prefer intent (`to`/`away_from`/`feet`/`keep_adjacent`); auto-detours hazards unless `enter_hazards=true` (always call `move`, never eyeball reach). Pass `teleport=true` (with optional `feet` range) for Misty Step/Dimension Door to bypass walls/enemies/OA without spending walk speed. '
    + 'Pauses before OA -> resolve `dnd_check attack reaction=true` -> `dnd_apply target=mover settle=true`; `swap` pauses for 0-reaction consent unless `ally_declared_by` given. '
    + 'area: preview AoE coverage. zone/remove_zone: persistent hazard/obscurement zones (optional `spend`, auto-expires). '
    + 'show/remove: list positions/distances (use `dnd_map` for image) or drop mark/placement (stepping outside uses `move to` outside, not `remove`).',
    POSITION_PROPERTIES, ['action'], (args, exec) => runPosition(kit, args, exec),
  );
  register(
    'dnd_consult_dm',
    'Combat subagent ONLY (max 1 call per turn): privately consult the main DM (read-only; reply is never sent to group chat) when a ruling depends on pre-combat verbal agreements, split-party off-battle rulings, or module adaptation choices not found in the campaign save, `dnd_chronicle`, or `dnd_lookup`. Do NOT use for standard 5e rules or data already available in `dnd_srd`/`dnd_lookup`/`dnd_chronicle`.',
    {
      question: param.text('Concise, specific question for the main DM.'),
      context: param.text('Optional brief combat context needed for the ruling.'),
    },
    ['question'],
    (args, exec) => {
      const record = recordOf(exec);
      const question = str(args.question);
      if (question === undefined) throw new Error('dnd_consult_dm 需要提供非空 question');
      const { combatAgents } = kit.manager;
      if (!combatAgents) throw new Error('dnd_consult_dm 仅限独立战斗子代理启用时使用');
      return combatAgents.consultMainDm(record, { question, context: str(args.context) }, exec.signal ? { signal: exec.signal } : undefined);
    },
  );
}

const INITIATIVE_PROPERTIES = {
  action: param.choice(['start', 'join', 'leave', 'reinforce', 'alert', 'pause', 'resume', 'ready', 'next', 'goto', 'end', 'status']),
  participants: param.strings('start/reinforce optional; join required; leave optional (or use `name`).'),
  room: param.text('start/reinforce: fight room id (default party/fight room).'),
  from_room: param.text('reinforce/alert: source room id/name.'),
  trigger: param.text('reinforce: module trigger id; ready: trigger condition.'),
  ready_action: param.text('ready: readied action.'),
  clear_ready: param.flag('ready: clear readied action for `name`.'),
  reason: param.text('pause: short parley/standoff reason.'),
  alerts: param.rows('start: preset DM-only round alerts.', ['at_round', 'text'], {
    at_round: { type: 'integer', minimum: 1 },
    text: param.text(),
    from_room: param.text(),
  }),
  at_round: { type: 'integer', minimum: 1, description: 'alert: trigger round.' },
  text: param.text('alert: DM reminder text.'),
  remove_alert_id: { type: 'integer', minimum: 1, description: 'alert: delete by id.' },
  bonus: param.map(param.text(), 'start/join: extra initiative dice/mods `{name: expr}`, e.g. {"奇塔露":"1d8"}.'),
  surprised: param.strings('start: surprised participants (R1 skipped).'),
  rehearsal: param.flag('start: dream/sparring rehearsal; snapshots HP/resources/map/state and auto-restores on end.'),
  rehearsal_hp: param.map(param.integer(), 'start/join (rehearsal): temp starting HP `{name: hp}`.'),
  temporary_monsters: param.strings('start/join (rehearsal): temp monster names removed on end.'),
  keep_changes: param.flag('end (rehearsal): keep changes instead of restoring snapshot (default false).'),
  name: param.text('goto/ready/leave: creature name.'),
  round: param.integer('goto: round number.'),
  declared_by: param.text('next (PC turn): player #U id (e.g. "U3").'),
  dm_override: param.flag('next: skip absent player turn; explain in reply.'),
};

const POSITION_PROPERTIES = {
  action: param.choice(['terrain', 'clear_terrain', 'set', ...Object.keys(MOVEMENT_ACTIONS), 'area', 'zone', 'remove_zone', 'show', 'remove']),
  shape: param.choice(['sphere', 'cube', 'line', 'rect'], 'area(sphere/cube/line) / zone(sphere/rect): sphere=radius around x/y or `at`; cube/rect=NW corner x/y.'),
  size: param.integer('area: radius/side/length in ft.'),
  at: param.text('area/zone: center on creature/mark instead of x/y.'),
  caster: param.text('area/zone: caster name (auto-binds concentration & spell DC).'),
  room: param.text('terrain/zone: room id (default fight/party room).'),
  width: param.integer('terrain: width in cells (max 40).'),
  height: param.integer('terrain: height in cells (max 40).'),
  grid: param.choice(['square', 'hex'], 'terrain: "square" (default) or "hex" (5-ft odd-r).'),
  ceiling: param.integer('terrain: ceiling height in ft (multiple of 5); caps z.'),
  areas: param.rows('terrain: rectangles (later overrides earlier; uncovered=floor; replaces room map).', ['kind', 'x', 'y'], {
    kind: param.choice(TERRAIN_KINDS, 'wall/object block; difficult 2x cost; door walkable; outside=corridor beyond door.'),
    surface: param.choice(TERRAIN_SURFACES, 'difficult only; auto-placement avoids all. Pit/lava require high flight (15+ ft).'),
    x: param.integer(),
    y: param.integer(),
    w: param.integer('cells (default 1).'),
    h: param.integer('cells (default 1).'),
    name: param.text('Required for object; label for door/outside.'),
    to: param.text('door/outside: target room id.'),
  }),
  placements: param.rows('set: explicit placements (x/y, `near`, `rank`, or `mark=true`); combinable with `formation`.', ['name'], {
    name: param.text(),
    x: param.integer(),
    y: param.integer(),
    z: param.integer('Altitude ft (multiple of 5, default 0).'),
    near: param.text('Free cell near door/landmark/creature (or anchor with rank).'),
    mount: param.text('Start mounted on this creature (auto-syncs cell & z; legally overlaps).'),
    rank: param.choice(['front', 'mid', 'back', '前排', '中排', '后排'], 'Auto-rank relative to foes.'),
    mark: param.flag('Landmark/uncarded captive (needs x/y).'),
  }),
  formation: {
    type: 'object',
    description: 'set: auto rank formation (front/mid/back facing enemies); combine with enemy `placements` or `enemies`.',
    properties: {
      entry: param.text('Entry door/landmark (auto-inferred if omitted).'),
      x: param.integer(),
      y: param.integer(),
      spacing: param.choice(['compact', 'normal', 'spread'], '5/10(default)/15 ft.'),
      front: param.strings(),
      mid: param.strings(),
      back: param.strings(),
      auto_rest: param.flag('Auto-rank omitted participating allies.'),
      enemies: {
        type: 'object',
        description: 'Optional enemy rank formation.',
        properties: {
          entry: param.text(),
          x: param.integer(),
          y: param.integer(),
          spacing: param.choice(['compact', 'normal', 'spread']),
          front: param.strings(),
          mid: param.strings(),
          back: param.strings(),
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
  name: param.text('move/remove/set: creature/mark; zone/remove_zone: zone name.'),
  x: param.integer('Grid x.'),
  y: param.integer('Grid y.'),
  near: param.text('set (single): free cell near door/landmark/creature.'),
  mount: param.text('mount / set (single): mount creature name (rider & mount share space and move together).'),
  z: param.integer('move/dismount: altitude ft (multiple of 5; 0 to land).'),
  radius: param.integer('zone(sphere): radius ft (multiple of 5).'),
  w: param.integer('zone(rect): width cells.'),
  h: param.integer('zone(rect): height cells.'),
  zone_height: param.integer('zone: vertical height ft.'),
  obscured: param.choice(ZONE_OPTIONS.obscured, 'zone: heavy/darkness blocks sight OA.'),
  difficult: param.flag('zone: 2x movement cost.'),
  damage: param.text('zone: hazard dice (e.g. "2d4").'),
  damage_type: param.text('zone: damage type.'),
  save_ability: param.text('zone: save ability.'),
  save_dc: param.integer('zone: save DC (inferred from `caster` if omitted).'),
  on_save: param.choice(ZONE_OPTIONS.onSave, 'zone: default half.'),
  on_fail_conditions: param.strings('zone: conditions on failed save.'),
  triggers: { type: 'array', items: param.choice(ZONE_OPTIONS.triggers), description: 'zone: default ["enter","turn_start"].' },
  per_step: param.flag('zone: damage per 5 ft moved inside.'),
  rounds: param.integer('zone: duration in rounds.'),
  concentration: param.flag('zone: bind to `caster` concentration.'),
  spend: param.text('zone: resource key spent atomically.'),
  is_spell: param.flag('zone: false for non-spell hazards (no Counterspell).'),
  spell_level: param.integer('zone: 1-9 for Counterspell.'),
  target_side: param.choice(ZONE_OPTIONS.targetSide, 'zone: default "all".'),
  to: param.text('move: creature(adjacent)/door/outside/obstacle/landmark; swap alias.'),
  adjacent_to: param.text('move: alias for `to` creature.'),
  away_from: param.text('move: move away from creature (up to speed/`feet`).'),
  swap: param.text('move/swap: ally name to swap cells with (0-reaction consent).'),
  feet: param.integer('move: max distance ft.'),
  keep_adjacent: param.text('move: stay adjacent to this creature.'),
  dash: param.flag('move: Dash (2x speed).'),
  drag: param.text('move: drag adjacent creature (2x cost).'),
  disengage: param.flag('move: Disengage (no OA).'),
  teleport: param.flag('move: teleportation (Misty Step/Dimension Door/etc.); bypasses walls/enemies/OA and spends 0 walk speed (use `feet` for max range).'),
  crawl: param.flag('move (倒地): crawl at 2x cost instead of auto-standing.'),
  squeeze: param.flag('move (Large+): squeeze 1 size smaller (2x cost, adds 挤压).'),
  enter_hazards: param.flag('move: walk straight through hazards instead of detouring.'),
  ignore_state_mods: param.flag('move: bypass automatic condition move restrictions.'),
  from: param.text('show: list distances from creature.'),
  text_grid: param.flag('show: include ASCII grid.'),
  declared_by: param.text('move/swap (PC): player #U id (e.g. "U3").'),
  ally_declared_by: param.text('swap (PC ally): ally player #U id if already agreed; omit to open consent buttons.'),
  ally_dm_override: param.flag('swap: ally explicitly delegated PC (needs `ally_declared_by`).'),
  reaction: param.flag('move: off-turn movement (does not use turn speed).'),
  use_reaction: param.flag('move: spends mover reaction (0/1).'),
  dm_override: param.flag('move: delegated PC move; explain in reply.'),
};
