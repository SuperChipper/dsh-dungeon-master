/** 主 DM 保留探索所需的同名工具，完整战斗参数只给战斗代理。执行仍委托原处理器。 */
export interface DndToolDefinition {
  name: string;
  description: string;
  parameters: { type: string; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
  output: unknown;
  execute(args: unknown, exec: never): Promise<unknown>;
}

const NARRATIVE_VIEWS: Record<string, { keys: string[]; description: string; types?: string[] }> = {
  dnd_check: {
    keys: ['character', 'type', 'skill', 'ability', 'dc', 'targets', 'on_save', 'on_fail_conditions', 'rounds', 'defense', 'damage', 'damage_type', 'advantage', 'bonus', 'bonus_dice', 'spend', 'secret', 'concentration', 'ignore_state_mods', 'hold', 'hold_for', 'declared_by', 'dm_override'],
    types: ['skill', 'ability', 'save', 'death'],
    description: 'Exploration skill/ability checks, saves, traps and death saves; roll honestly, keep DCs secret. For a save effect use targets, dc and damage (rolled once), with per-target bonus_dice/defense and failure conditions. When a PC may react to an exploration check/save (e.g. Chronal Shift, Silvery Barbs, Flash of Genius), pass hold_for=[{by,name}] to open a reaction window and settle it via dnd_apply. Player-declared actions need declared_by; spend consumes before rolling. Attacks and combat positioning belong to the combat agent: start with dnd_initiative, then stop and let it take over.',
  },
  dnd_apply: {
    keys: ['target', 'targets', 'damage', 'damage_roll', 'heal', 'heal_roll', 'temp_hp', 'caster', 'slot_level', 'preserve_life', 'drop_concentration', 'concentration', 'rounds', 'damage_type', 'defense', 'crit', 'add_conditions', 'remove_conditions', 'override_size', 'override_footprint', 'size_delta', 'ignore_state_mods', 'reaction', 'ask_reactions', 'decline', 'settle', 'cancel', 'declared_by', 'dm_override'],
    description: 'Apply already-decided damage/healing, temporary HP or conditions during exploration, or resolve an exploration pending check/save opened by dnd_check(hold_for) via reaction/decline/settle/cancel/ask_reactions. target for one, targets=[{name,...}] for an atomic batch. damage_roll/heal_roll roll once; per-target values override defaults. Do not use this to simulate attacks or resolve combat turns; the combat agent owns those.',
  },
  dnd_initiative: {
    keys: ['action', 'participants', 'room', 'bonus', 'surprised', 'rehearsal', 'rehearsal_hp', 'temporary_monsters', 'alerts'],
    description: 'Start combat for the combat agent. action=start; give participants, room, surprised and optional round `alerts` ([{at_round,text,from_room?}]) as appropriate. For dream/illusion/sparring fights that should not permanently alter HP, resources or the real room map, pass rehearsal=true (plus optional rehearsal_hp and temporary_monsters). Check each sheet: init_bonus is the fixed TOTAL, temporary dice go in bonus={name:"1d8"}; never add a fixed bonus twice. After success, narrate the opening and stop; the combat agent prepares positions and handles all turns/reactions automatically after your reply.',
  },
};

export function narrativeTool(full: DndToolDefinition): DndToolDefinition | undefined {
  const view = NARRATIVE_VIEWS[full.name];
  if (view === undefined) return undefined;
  const properties = Object.fromEntries(view.keys.filter((key) => key in full.parameters.properties).map((key) => [key, full.parameters.properties[key]]));
  if (view.types !== undefined) properties.type = { type: 'string', enum: view.types };
  if (full.name === 'dnd_initiative') properties.action = { type: 'string', enum: ['start'] };
  return {
    ...full, description: view.description, parameters: { ...full.parameters, properties },
    async execute(args, exec) {
      const input = (args ?? {}) as Record<string, unknown>;
      const fullProps = full.parameters.properties;
      const unknownKeys = Object.keys(input).filter((key) => !(key in fullProps));
      if (unknownKeys.length > 0) {
        throw new Error(`${full.name}: 不认识的参数 ${unknownKeys.join('、')}（可用参数：${view.keys.join('、')}）`);
      }
      const restrictedKeys = Object.keys(input).filter((key) => !view.keys.includes(key));
      if (restrictedKeys.length > 0
        || (view.types !== undefined && !view.types.includes(String(input.type)))
        || (full.name === 'dnd_initiative' && input.action !== 'start')) {
        throw new Error('主 DM 只负责探索和开战；战斗、攻击与回合结算交给战斗代理，不能用战斗专用参数绕过工具分工');
      }
      return full.execute(args, exec);
    },
  };
}

export const NARRATIVE_TOOL_OVERRIDES = Object.keys(NARRATIVE_VIEWS);
export type DndToolView = 'full' | 'narrative' | 'waiting';
