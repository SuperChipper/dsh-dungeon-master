/** 战斗工具注册：先攻、战场与私下请示。 */
import { TERRAIN_KINDS, TERRAIN_SURFACES } from '../terrain.ts';
import { runInitiative } from './initiative.ts';
import { MOVEMENT_ACTIONS, runPosition, ZONE_OPTIONS } from './position.ts';
import { str, type ToolKit } from './shared.ts';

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
      question: { type: 'string', description: 'Concise, specific question for the main DM.' },
      context: { type: 'string', description: 'Optional brief combat context needed for the ruling.' },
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
  action: { type: 'string', enum: ['start', 'join', 'leave', 'reinforce', 'alert', 'pause', 'resume', 'ready', 'next', 'goto', 'end', 'status'] },
  participants: { type: 'array', items: { type: 'string' }, description: 'start/reinforce optional; join required; leave optional (or use `name`).' },
  room: { type: 'string', description: 'start/reinforce: fight room id (default party/fight room).' },
  from_room: { type: 'string', description: 'reinforce/alert: source room id/name.' },
  trigger: { type: 'string', description: 'reinforce: module trigger id; ready: trigger condition.' },
  ready_action: { type: 'string', description: 'ready: readied action.' },
  clear_ready: { type: 'boolean', description: 'ready: clear readied action for `name`.' },
  reason: { type: 'string', description: 'pause: short parley/standoff reason.' },
  alerts: {
    type: 'array',
    description: 'start: preset DM-only round alerts.',
    items: {
      type: 'object',
      properties: {
        at_round: { type: 'integer', minimum: 1 },
        text: { type: 'string' },
        from_room: { type: 'string' },
      },
      required: ['at_round', 'text'],
      additionalProperties: false,
    },
  },
  at_round: { type: 'integer', minimum: 1, description: 'alert: trigger round.' },
  text: { type: 'string', description: 'alert: DM reminder text.' },
  remove_alert_id: { type: 'integer', minimum: 1, description: 'alert: delete by id.' },
  bonus: {
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'start/join: extra initiative dice/mods `{name: expr}`, e.g. {"奇塔露":"1d8"}.',
  },
  surprised: { type: 'array', items: { type: 'string' }, description: 'start: surprised participants (R1 skipped).' },
  rehearsal: { type: 'boolean', description: 'start: dream/sparring rehearsal; snapshots HP/resources/map/state and auto-restores on end.' },
  rehearsal_hp: {
    type: 'object',
    additionalProperties: { type: 'integer' },
    description: 'start/join (rehearsal): temp starting HP `{name: hp}`.',
  },
  temporary_monsters: {
    type: 'array',
    items: { type: 'string' },
    description: 'start/join (rehearsal): temp monster names removed on end.',
  },
  keep_changes: { type: 'boolean', description: 'end (rehearsal): keep changes instead of restoring snapshot (default false).' },
  name: { type: 'string', description: 'goto/ready/leave: creature name.' },
  round: { type: 'integer', description: 'goto: round number.' },
  declared_by: { type: 'string', description: 'next (PC turn): player #U id (e.g. "U3").' },
  dm_override: { type: 'boolean', description: 'next: skip absent player turn; explain in reply.' },
};

const POSITION_PROPERTIES = {
  action: { type: 'string', enum: ['terrain', 'clear_terrain', 'set', ...Object.keys(MOVEMENT_ACTIONS), 'area', 'zone', 'remove_zone', 'show', 'remove'] },
  shape: {
    type: 'string',
    enum: ['sphere', 'cube', 'line', 'rect'],
    description: 'area(sphere/cube/line) / zone(sphere/rect): sphere=radius around x/y or `at`; cube/rect=NW corner x/y.',
  },
  size: { type: 'integer', description: 'area: radius/side/length in ft.' },
  at: { type: 'string', description: 'area/zone: center on creature/mark instead of x/y.' },
  caster: { type: 'string', description: 'area/zone: caster name (auto-binds concentration & spell DC).' },
  room: { type: 'string', description: 'terrain/zone: room id (default fight/party room).' },
  width: { type: 'integer', description: 'terrain: width in cells (max 40).' },
  height: { type: 'integer', description: 'terrain: height in cells (max 40).' },
  grid: { type: 'string', enum: ['square', 'hex'], description: 'terrain: "square" (default) or "hex" (5-ft odd-r).' },
  ceiling: { type: 'integer', description: 'terrain: ceiling height in ft (multiple of 5); caps z.' },
  areas: {
    type: 'array',
    description: 'terrain: rectangles (later overrides earlier; uncovered=floor; replaces room map).',
    items: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: TERRAIN_KINDS,
          description: 'wall/object block; difficult 2x cost; door walkable; outside=corridor beyond door.',
        },
        surface: { type: 'string', enum: TERRAIN_SURFACES, description: 'difficult only; auto-placement avoids all. Pit/lava require high flight (15+ ft).' },
        x: { type: 'integer' },
        y: { type: 'integer' },
        w: { type: 'integer', description: 'cells (default 1).' },
        h: { type: 'integer', description: 'cells (default 1).' },
        name: { type: 'string', description: 'Required for object; label for door/outside.' },
        to: { type: 'string', description: 'door/outside: target room id.' },
      },
      required: ['kind', 'x', 'y'],
      additionalProperties: false,
    },
  },
  placements: {
    type: 'array',
    description: 'set: explicit placements (x/y, `near`, `rank`, or `mark=true`); combinable with `formation`.',
    items: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        x: { type: 'integer' },
        y: { type: 'integer' },
        z: { type: 'integer', description: 'Altitude ft (multiple of 5, default 0).' },
        near: { type: 'string', description: 'Free cell near door/landmark/creature (or anchor with rank).' },
        mount: { type: 'string', description: 'Start mounted on this creature (auto-syncs cell & z; legally overlaps).' },
        rank: { type: 'string', enum: ['front', 'mid', 'back', '前排', '中排', '后排'], description: 'Auto-rank relative to foes.' },
        mark: { type: 'boolean', description: 'Landmark/uncarded captive (needs x/y).' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  formation: {
    type: 'object',
    description: 'set: auto rank formation (front/mid/back facing enemies); combine with enemy `placements` or `enemies`.',
    properties: {
      entry: { type: 'string', description: 'Entry door/landmark (auto-inferred if omitted).' },
      x: { type: 'integer' },
      y: { type: 'integer' },
      spacing: { type: 'string', enum: ['compact', 'normal', 'spread'], description: '5/10(default)/15 ft.' },
      front: { type: 'array', items: { type: 'string' } },
      mid: { type: 'array', items: { type: 'string' } },
      back: { type: 'array', items: { type: 'string' } },
      auto_rest: { type: 'boolean', description: 'Auto-rank omitted participating allies.' },
      enemies: {
        type: 'object',
        description: 'Optional enemy rank formation.',
        properties: {
          entry: { type: 'string' },
          x: { type: 'integer' },
          y: { type: 'integer' },
          spacing: { type: 'string', enum: ['compact', 'normal', 'spread'] },
          front: { type: 'array', items: { type: 'string' } },
          mid: { type: 'array', items: { type: 'string' } },
          back: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
  name: { type: 'string', description: 'move/remove/set: creature/mark; zone/remove_zone: zone name.' },
  x: { type: 'integer', description: 'Grid x.' },
  y: { type: 'integer', description: 'Grid y.' },
  near: { type: 'string', description: 'set (single): free cell near door/landmark/creature.' },
  mount: { type: 'string', description: 'mount / set (single): mount creature name (rider & mount share space and move together).' },
  z: { type: 'integer', description: 'move/dismount: altitude ft (multiple of 5; 0 to land).' },
  radius: { type: 'integer', description: 'zone(sphere): radius ft (multiple of 5).' },
  w: { type: 'integer', description: 'zone(rect): width cells.' },
  h: { type: 'integer', description: 'zone(rect): height cells.' },
  zone_height: { type: 'integer', description: 'zone: vertical height ft.' },
  obscured: { type: 'string', enum: ZONE_OPTIONS.obscured, description: 'zone: heavy/darkness blocks sight OA.' },
  difficult: { type: 'boolean', description: 'zone: 2x movement cost.' },
  damage: { type: 'string', description: 'zone: hazard dice (e.g. "2d4").' },
  damage_type: { type: 'string', description: 'zone: damage type.' },
  save_ability: { type: 'string', description: 'zone: save ability.' },
  save_dc: { type: 'integer', description: 'zone: save DC (inferred from `caster` if omitted).' },
  on_save: { type: 'string', enum: ZONE_OPTIONS.onSave, description: 'zone: default half.' },
  on_fail_conditions: { type: 'array', items: { type: 'string' }, description: 'zone: conditions on failed save.' },
  triggers: { type: 'array', items: { type: 'string', enum: ZONE_OPTIONS.triggers }, description: 'zone: default ["enter","turn_start"].' },
  per_step: { type: 'boolean', description: 'zone: damage per 5 ft moved inside.' },
  rounds: { type: 'integer', description: 'zone: duration in rounds.' },
  concentration: { type: 'boolean', description: 'zone: bind to `caster` concentration.' },
  spend: { type: 'string', description: 'zone: resource key spent atomically.' },
  is_spell: { type: 'boolean', description: 'zone: false for non-spell hazards (no Counterspell).' },
  spell_level: { type: 'integer', description: 'zone: 1-9 for Counterspell.' },
  target_side: { type: 'string', enum: ZONE_OPTIONS.targetSide, description: 'zone: default "all".' },
  to: { type: 'string', description: 'move: creature(adjacent)/door/outside/obstacle/landmark; swap alias.' },
  adjacent_to: { type: 'string', description: 'move: alias for `to` creature.' },
  away_from: { type: 'string', description: 'move: move away from creature (up to speed/`feet`).' },
  swap: { type: 'string', description: 'move/swap: ally name to swap cells with (0-reaction consent).' },
  feet: { type: 'integer', description: 'move: max distance ft.' },
  keep_adjacent: { type: 'string', description: 'move: stay adjacent to this creature.' },
  dash: { type: 'boolean', description: 'move: Dash (2x speed).' },
  drag: { type: 'string', description: 'move: drag adjacent creature (2x cost).' },
  disengage: { type: 'boolean', description: 'move: Disengage (no OA).' },
  teleport: { type: 'boolean', description: 'move: teleportation (Misty Step/Dimension Door/etc.); bypasses walls/enemies/OA and spends 0 walk speed (use `feet` for max range).' },
  crawl: { type: 'boolean', description: 'move (倒地): crawl at 2x cost instead of auto-standing.' },
  squeeze: { type: 'boolean', description: 'move (Large+): squeeze 1 size smaller (2x cost, adds 挤压).' },
  enter_hazards: { type: 'boolean', description: 'move: walk straight through hazards instead of detouring.' },
  ignore_state_mods: { type: 'boolean', description: 'move: bypass automatic condition move restrictions.' },
  from: { type: 'string', description: 'show: list distances from creature.' },
  text_grid: { type: 'boolean', description: 'show: include ASCII grid.' },
  declared_by: { type: 'string', description: 'move/swap (PC): player #U id (e.g. "U3").' },
  ally_declared_by: { type: 'string', description: 'swap (PC ally): ally player #U id if already agreed; omit to open consent buttons.' },
  ally_dm_override: { type: 'boolean', description: 'swap: ally explicitly delegated PC (needs `ally_declared_by`).' },
  reaction: { type: 'boolean', description: 'move: off-turn movement (does not use turn speed).' },
  use_reaction: { type: 'boolean', description: 'move: spends mover reaction (0/1).' },
  dm_override: { type: 'boolean', description: 'move: delegated PC move; explain in reply.' },
};
