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
    description: 'Exploration skill/ability checks, saves, traps & death saves (DC secret). AoE save: `targets`+`dc`+`damage` (rolled once). PC reaction window: `hold_for=[{by,name}]`, settle via `dnd_apply`. PC actions need `declared_by`; `spend` before rolling. Combat belongs to combat agent (`dnd_initiative start`, then stop).',
  },
  dnd_apply: {
    keys: ['target', 'targets', 'damage', 'damage_roll', 'heal', 'heal_roll', 'temp_hp', 'caster', 'slot_level', 'preserve_life', 'drop_concentration', 'concentration', 'rounds', 'damage_type', 'defense', 'crit', 'add_conditions', 'remove_conditions', 'override_size', 'override_footprint', 'size_delta', 'ignore_state_mods', 'reaction', 'ask_reactions', 'decline', 'settle', 'cancel', 'declared_by', 'dm_override'],
    description: 'Exploration damage/heal/temp_hp/conditions (`target` or atomic `targets` batch; `damage_roll`/`heal_roll` roll once), or resolve pending check/save (`reaction`/`decline`/`settle`/`cancel`/`ask_reactions`). Do not simulate attacks/combat turns.',
  },
  dnd_initiative: {
    keys: ['action', 'participants', 'room', 'bonus', 'surprised', 'rehearsal', 'rehearsal_hp', 'temporary_monsters', 'alerts'],
    description: 'Start combat for combat agent (`action=start`; optional `rehearsal`, `alerts`). Fixed total uses sheet `init_bonus`; temp dice go in `bonus={name:"1d8"}` (never double-add). Narrate opening and stop; combat agent takes over automatically.',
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

export const CONSULT_READONLY_TOOLS = ['dnd_lookup', 'dnd_srd', 'dnd_chronicle', 'dnd_faction'] as const;
export const CONSULT_FALLBACK_READONLY_TOOLS = ['dnd_lookup', 'dnd_srd'] as const;

const CONSULT_VIEWS: Record<string, { keys: string[]; actions: readonly string[]; description: string }> = {
  dnd_chronicle: {
    keys: ['action', 'query'],
    actions: ['search', 'list'],
    description: 'Read-only DM plot ledger during combat consult (`search` / `list` only; `add` / `close` writes are disabled while combat agent owns the campaign).',
  },
  dnd_faction: {
    keys: ['action', 'id', 'name', 'category'],
    actions: ['list', 'show'],
    description: 'Read-only DM faction table during combat consult (`list` / `show` only; `update` / `adjust` / `note` writes are disabled while combat agent owns the campaign).',
  },
};

export function consultTool(full: DndToolDefinition): DndToolDefinition | undefined {
  const view = CONSULT_VIEWS[full.name];
  if (view === undefined) return undefined;
  const properties = Object.fromEntries(view.keys.filter((key) => key in full.parameters.properties).map((key) => [key, full.parameters.properties[key]]));
  properties.action = { type: 'string', enum: [...view.actions] };
  return {
    ...full,
    description: view.description,
    parameters: { ...full.parameters, properties },
    async execute(args, exec) {
      const input = (args ?? {}) as Record<string, unknown>;
      const fullProps = full.parameters.properties;
      const unknownKeys = Object.keys(input).filter((key) => !(key in fullProps));
      if (unknownKeys.length > 0) {
        throw new Error(`${full.name}: 不认识的参数 ${unknownKeys.join('、')}（可用参数：${view.keys.join('、')}）`);
      }
      const restrictedKeys = Object.keys(input).filter((key) => !view.keys.includes(key));
      if (restrictedKeys.length > 0 || !view.actions.includes(String(input.action))) {
        const label = full.name === 'dnd_chronicle' ? '编年史' : (full.name === 'dnd_faction' ? '势力表' : full.name);
        throw new Error(`战斗咨询期主 DM 仅可只读查询${label}（${view.actions.join(' / ')}），不能在战斗代理接管期间写入团档`);
      }
      return full.execute(args, exec);
    },
  };
}

export const CONSULT_TOOL_OVERRIDES = Object.keys(CONSULT_VIEWS);
export type DndToolView = 'full' | 'narrative' | 'waiting' | 'consult' | 'combat';
