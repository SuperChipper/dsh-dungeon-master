/** 角色卡、资源和休息。 */
import type { Adventure } from '../adventure.ts';
import {
  type Campaign, type Character, type CharacterInput, type CharacterKind, changeInventory, companionStatusTag,
  delegationTag, fightRooms, leaveInitiative, removeCharacter, resolveDelegationInput, rest, setCharacterAbsent,
  setCharacterDelegation, setResource, upsertCharacter,
} from '../campaign.ts';
import {
  assertNoPending, findCharacter, inInitiative, isAbsent, isDmDelegated, requireCharacter, roomOf,
} from '../combat-state.ts';
import { npcAlive } from '../story.ts';
import { ABILITIES, rulesetOf } from '../rules.ts';
import { effectiveSpanOf, parseCreatureSize } from '../size.ts';
import { resolveSrdQuery, zhTable } from '../srd-lookup.ts';
import { mergeSpells, resolveSpells } from '../spell-links.ts';
import { hookHint } from '../hooks.ts';
import { advanceClocksOnRest } from '../clocks.ts';
import { adjustAnchorOnResize, assertCombatExit } from '../battlefield.ts';
import {
  REACTION_TIMINGS, ENTRY_KINDS, ACTION_KINDS,
  characterBrief, characterUpdateSummary, parseAbilities, parseReactions, parseSkills, parseSpellInputs, parseWeapons, sheet,
} from './character-card.ts';
import { applyClockFlags, moduleNpcNamed, reviveHint } from './story-lookup.ts';
import { numberedNames, requireSrdMonsterInput, srdList } from './srd-data.ts';
import { runResource } from './resource.ts';
import { type Exec, type ToolKit, int, str, strList } from './shared.ts';

type Args = Record<string, unknown>;

export function registerCharacterTools(kit: ToolKit): void {
  const { register } = kit;
  register(
    'dnd_character',
    'Manage PC/NPC/monster sheets (create/update/show/list/remove; ability default 10). '
    + 'Always `show` current sheet before answering/editing (never from memory); results are DM-only, so relay requested info in reply. '
    + 'Persist edits via `update` (omit unchanged fields); use `names` for batch update/brief show. '
    + 'Bind PCs with `player`+`player_id` (#U tag); record player/DM delegation immediately via `delegate`. '
    + 'Paused: PC create/update/show/list only (no remove/srd/count/room); never edit campaign JSON. '
    + 'Arrays (weapons/traits/reactions/skills/saves/spells) REPLACE existing values—prefer `append_notes`/`remove_notes`, `add_spells`/`remove_spells`, `add_items`/`remove_items`. '
    + 'Use structured fields for automatic bonuses and `dnd_resource set` for spell slots/resources. `srd`+`count` creates numbered SRD monsters.',
    CHARACTER_PROPERTIES, ['action'], (args, exec) => runCharacter(kit, args, exec),
  );
  register(
    'dnd_resource',
    'Track limited resources (spell slots, lay on hands, inspiration, class features, potions) & transferable concentration. '
    + 'set: create/update max (+Δmax adds uses); use: spend (player-declared only); restore: refill; transfer: move Hex/Hunter\'s Mark to new target at 0 slot cost after previous target drops to 0 HP. '
    + 'Reactions are built-in 0/1 (never create a resource). Paused: PC `set` only.',
    RESOURCE_PROPERTIES, ['action', 'character'], (args, exec) => runResource(kit, args, exec),
  );
  register(
    'dnd_rest',
    'Short or long rest for the party (or the listed characters). short: refills short-rest resources; spend hit dice '
    + 'with `hit_dice` ({"卡厄斯": 1}), the tool rolls and heals. long: full HP, all resources, half the hit dice back. '
    + 'Not during combat.',
    REST_PROPERTIES, ['kind'],
    (args, exec) => kit.mutate(exec, (c, adventure) => {
      const unknownKeys = Object.keys(args).filter((k) => !Object.hasOwn(REST_PROPERTIES, k));
      if (unknownKeys.length > 0) {
        throw new Error(`dnd_rest: 不认识的参数 ${unknownKeys.join('、')}（可用：kind、characters、hit_dice）`);
      }
      const rawKind = str(args.kind);
      if (rawKind !== 'short' && rawKind !== 'long') {
        throw new Error(`dnd_rest: kind 只能是 "short" 或 "long"，收到 ${JSON.stringify(args.kind)}`);
      }
      const spend: Record<string, number> = {};
      if (args.hit_dice !== undefined) {
        if (args.hit_dice === null || typeof args.hit_dice !== 'object' || Array.isArray(args.hit_dice)) {
          throw new Error('dnd_rest: hit_dice 要是对象（如 {"卡厄斯": 1}）');
        }
        for (const [k, v] of Object.entries(args.hit_dice as Record<string, unknown>)) {
          const n = int(v);
          if (n === undefined || n < 0) throw new Error(`dnd_rest: hit_dice["${k}"] 要是非负整数`);
          if (n > 0) spend[k] = n;
        }
      }
      if (rawKind === 'long' && Object.keys(spend).length > 0) {
        throw new Error('dnd_rest: 长休自动回满生命，不能传 hit_dice（花生命骰回血仅限短休 kind="short"）');
      }
      const results = rest(c, rawKind, strList(args.characters), spend, kit.service.roller);
      const clockRes = advanceClocksOnRest(c, rawKind);
      const flagLines = applyClockFlags(c, adventure, clockRes.setFlags);
      const body = `${rawKind === 'long' ? '长休' : '短休'}完成：\n${results.map((r) => `${r.name}：${r.lines.join('，') || '无变化'}`).join('\n')}`;
      const clockSection = [...clockRes.lines, ...flagLines];
      return clockSection.length > 0 ? `${body}\n${clockSection.join('\n')}` : body;
    }),
  );
}

const CHARACTER_PROPERTIES = {
  action: { type: 'string', enum: ['create', 'update', 'show', 'list', 'remove'] },
  name: { type: 'string', description: 'Exact name (create/update/show/remove); unknown -> list first.' },
  names: {
    type: 'array',
    items: { type: 'string' },
    description: 'update/show: batch multiple characters instead of `name`.',
  },
  srd: { type: 'string', description: 'create: SRD monster index (fills stats & immunities).' },
  condition_immunities: { type: 'array', items: { type: 'string' }, description: 'Replaces list, e.g. ["中毒","魅惑"].' },
  count: { type: 'integer', description: 'create: number of copies.' },
  room: { type: 'string', description: 'Room id. Moving combat monster outside removes from initiative; voluntary flee must use `dnd_position move` first.' },
  forced_move: { type: 'boolean', description: 'With room: teleport/forced/correction only (bypasses exit check; explain in reply).' },
  speed: { type: 'integer', description: 'Walk speed ft (default 30).' },
  fly_speed: { type: 'integer', description: 'Fly speed ft (enables z>0).' },
  hover: { type: 'boolean', description: 'Immune to airborne fall/crash when prone or speed=0.' },
  size: { type: 'string', description: 'tiny/small/medium(default)/large/huge/gargantuan (or 中文).' },
  footprint: { type: 'integer', description: 'Custom square width in 5-ft cells (1-8).' },
  reach: { type: 'integer', description: 'Default melee reach ft (default 5).' },
  reactions: {
    type: 'array',
    description: 'Replaces list; pauses attacks/spells for player. when: foe_attacks/attacked/attacking/damaged/enemy_crit/foe_casts.',
    items: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        when: { type: 'string', enum: REACTION_TIMINGS },
        resource: { type: 'string' },
        cost: { type: 'integer', description: 'Units spent (default 1).' },
        range: { type: 'integer', description: 'Trigger range ft.' },
        counter: { type: 'boolean', description: 'Grants counterattack (settle then `dnd_check reaction=true`).' },
        enter: { type: 'boolean', description: 'Triggers on entering reach (e.g. 长柄大师).' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  hit_die: { type: 'string', description: 'PC hit die, e.g. "d10".' },
  traits: {
    type: 'array',
    items: { type: 'string' },
    description: 'Replaces list; auto-handled passives/feats (不死坚韧/巨武器战斗/箭术/精灵精准/战地施法者/巨兽杀手/偷袭/精通至圣斩/祝福打击/神圣狂怒/凶蛮攻击/精通重击/卓越重击/集群战术/血腥狂乱/守护灵光/生命门徒/神佑医者). Never double-add.',
  },
  expertise: { type: 'array', items: { type: 'string' }, description: 'Double-proficiency skills.' },
  spells: {
    type: 'array',
    description: 'Replaces list (shown on 「法术/能力」 button). Spells: level 0-9 + `en` if non-SRD; class/item abilities: kind="feature"|"item".',
    items: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        level: { type: 'integer', description: '0-9 (default 0 for feature/item).' },
        kind: { type: 'string', enum: ENTRY_KINDS },
        action: { type: 'string', enum: ACTION_KINDS },
        resource: { type: 'string', description: 'Linked `dnd_resource` key.' },
        cost: { type: 'integer', description: 'Units per use (default 1).' },
        summary: { type: 'string', description: '1-line player summary.' },
        en: { type: 'string', description: 'English name if non-SRD.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  add_spells: { type: 'array', description: 'Add/replace spells by name (same shape as `spells`).', items: { type: 'object' } },
  remove_spells: { type: 'array', items: { type: 'string' }, description: 'Remove spells by name.' },
  add_items: { type: 'array', items: { type: 'string' }, description: 'Add items (cap homebrew rarity by party level: L1-4 Uncommon, L5-6 max +1, L7-10 Rare).' },
  remove_items: { type: 'array', items: { type: 'string' }, description: 'Remove items.' },
  gp_change: { type: 'integer', description: 'Gold delta (+/-).' },
  kind: {
    type: 'string',
    enum: ['pc', 'npc', 'monster'],
    description: 'npc=party ally (AC/HP shown); ALL foes (incl. named villains) must be monster.',
  },
  player: { type: 'string', description: 'PC player nickname.' },
  player_id: { type: 'string', description: 'PC owner #U id (e.g. "U3").' },
  class_name: { type: 'string' },
  level: { type: 'integer' },
  str: { type: 'integer' }, dex: { type: 'integer' }, con: { type: 'integer' },
  int: { type: 'integer' }, wis: { type: 'integer' }, cha: { type: 'integer' },
  skills: { type: 'array', items: { type: 'string' }, description: 'Proficient skills (replaces list).' },
  saves: { type: 'array', items: { type: 'string' }, description: 'Proficient saves (replaces list).' },
  max_hp: { type: 'integer' },
  max_hp_change: { type: 'integer', description: 'Delta to max HP (raise also adds to current HP); use with `names`.' },
  ac: { type: 'integer' },
  init_bonus: { type: 'integer', description: 'Fixed TOTAL initiative mod (replaces DEX; never put temp dice here or double-add in `dnd_initiative`).' },
  attack_bonus: { type: 'integer', description: 'Monsters/NPCs only.' },
  damage: { type: 'string', description: 'Monsters/NPCs default attack damage.' },
  weapons: {
    type: 'array',
    description: 'Replaces list. `damage` = weapon die only (e.g. 1d8).',
    items: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        damage: { type: 'string' },
        ability: { type: 'string', enum: ['str', 'dex', 'con', 'int', 'wis', 'cha'] },
        notes: { type: 'string', description: 'Type/properties/range.' },
        magic: { type: 'integer', description: '+N added to hit & damage.' },
        proficient: { type: 'boolean', description: 'false = no proficiency bonus.' },
        ranged: { type: 'boolean', description: 'Default: name has 弓/弩.' },
        two_handed: { type: 'boolean', description: 'Default: notes have 双手.' },
        mastery: { type: 'string', description: '5R weapon mastery: cleave/graze/nick/push/sap/slow/topple/vex (or 顺劈/擦伤/迅击/推击/削弱/缓速/击倒/扰敌).' },
        riders: {
          type: 'array',
          description: 'Extra on-hit damage (separate defense, doubled on crit).',
          items: {
            type: 'object',
            properties: {
              damage: { type: 'string' },
              damage_type: { type: 'string' },
            },
            required: ['damage', 'damage_type'],
            additionalProperties: false,
          },
        },
      },
      required: ['name', 'damage'],
      additionalProperties: false,
    },
  },
  notes: { type: 'string', description: 'Replaces ALL notes (mutually exclusive with append/remove_notes); prefer incremental edits.' },
  append_notes: { type: 'string', description: 'update: append text to notes.' },
  remove_notes: { type: 'array', items: { type: 'string' }, description: 'update: remove matching lines/segments.' },
  full: { type: 'boolean', description: 'update: return full sheet instead of compact diff.' },
  absent: { type: 'boolean', description: 'PC (active): true hides absent PC from party/initiative; false returns.' },
  companion_status: { type: 'string', enum: ['following', 'stationed', 'retired'], description: 'NPC allies: following(default)/stationed/retired.' },
  delegate: { type: 'string', description: 'PC update (active): teammate PC/nickname/#U/"dm", or "none"/"clear".' },
  delegate_player: { type: 'string', description: 'Optional display name when `delegate` is raw #U id.' },
  brief: { type: 'boolean', description: 'show: 1-line summary.' },
};

const RESOURCE_PROPERTIES = {
  action: { type: 'string', enum: ['set', 'use', 'restore', 'transfer'] },
  character: { type: 'string' },
  resource: { type: 'string', description: 'Resource key (required for set/use/restore; optional for transfer).' },
  amount: { type: 'integer', description: 'use/restore amount (default 1 / full refill).' },
  target: { type: 'string', description: 'transfer/targeted feature/single `apply_state` target.' },
  targets: { type: 'array', items: { type: 'string' }, description: 'Multi-target `apply_state`.' },
  apply_state: { type: 'string', description: 'use/transfer: attach/transfer structured buff/state (e.g. 脆弱诅咒/祝福术/护盾信仰/加速术/狂暴/闪避/妖火/无痕步/朦胧术).' },
  concentration: { type: 'boolean', description: 'apply_state: requires concentration (auto-detected for standard spells).' },
  drop_concentration: { type: 'boolean', description: 'Drop active concentration (use resource="专注" for 0 cost).' },
  slot_level: { type: 'integer', description: 'Spell slot level 1-9 (auto-inferred from resource name).' },
  rounds: { type: 'integer', description: 'apply_state: duration in 6s rounds (omit for standard 5e duration).' },
  hit_bonus: { type: 'integer', description: 'apply_state: flat attack bonus.' },
  ac_bonus: { type: 'integer', description: 'apply_state: flat AC bonus.' },
  action_cost: { type: 'string', enum: ['action', 'bonus', 'reaction', 'free'], description: 'Turn action slot spent.' },
  save_dc: { type: 'integer', minimum: 1, description: 'Ongoing effect DC (default caster spell DC).' },
  temp_hp: { type: 'integer', description: 'Optional temp HP override.' },
  ignore_state_mods: { type: 'boolean', description: 'transfer: allow before target reaches 0 HP.' },
  max: { type: 'integer', description: 'set: max uses.' },
  current: { type: 'integer', description: 'set: current uses (omit to refill / add +Δmax).' },
  reset: { type: 'string', enum: ['short', 'long', 'none'], description: 'set: rest reset rule.' },
};

const REST_PROPERTIES = {
  kind: { type: 'string', enum: ['short', 'long'] },
  characters: { type: 'array', items: { type: 'string' }, description: 'Omit for everyone in the party.' },
  hit_dice: { type: 'object', additionalProperties: { type: 'integer' }, description: 'short rest: character → dice to spend.' },
};

/** 5e 全施法者法术位表（施法者等级 1–20 → 1–9 环法术位上限） */
const FULL_CASTER_SLOTS: Readonly<Record<number, readonly number[]>> = {
  1: [2],
  2: [3],
  3: [4, 2],
  4: [4, 3],
  5: [4, 3, 2],
  6: [4, 3, 3],
  7: [4, 3, 3, 1],
  8: [4, 3, 3, 2],
  9: [4, 3, 3, 3, 1],
  10: [4, 3, 3, 3, 2],
  11: [4, 3, 3, 3, 2, 1],
  12: [4, 3, 3, 3, 2, 1],
  13: [4, 3, 3, 3, 2, 1, 1],
  14: [4, 3, 3, 3, 2, 1, 1],
  15: [4, 3, 3, 3, 2, 1, 1, 1],
  16: [4, 3, 3, 3, 2, 1, 1, 1],
  17: [4, 3, 3, 3, 2, 1, 1, 1, 1],
  18: [4, 3, 3, 3, 3, 1, 1, 1, 1],
  19: [4, 3, 3, 3, 3, 2, 1, 1, 1],
  20: [4, 3, 3, 3, 3, 2, 2, 1, 1],
};

function splitTopLevelClasses(className: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of className) {
    if ('(（[【'.includes(ch)) depth++;
    else if (depth && ')）]】'.includes(ch)) depth--;
    if (depth === 0 && '/／、；;'.includes(ch)) {
      if (cur.trim().length > 0) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim().length > 0) parts.push(cur.trim());
  return parts;
}

type CasterKind = 'full' | 'artificer' | 'half' | 'third' | 'warlock' | 'noncaster';

function classifyClassSegment(seg: string): CasterKind | undefined {
  // 先认邪术师，避免把「邪术师」误识别成「术士」
  if (/邪术师|warlock/i.test(seg)) return 'warlock';
  if (/奇械师|artificer/i.test(seg)) return 'artificer';
  if (/奥法骑士|诡术师|诡术浪客|eldritch\s*knight|arcane\s*trickster/i.test(seg)) return 'third';
  if (/诗人|牧师|德鲁伊|术士|法师|bard|cleric|druid|sorcerer|wizard/i.test(seg)) return 'full';
  if (/圣武士|圣骑士|游侠|paladin|ranger/i.test(seg)) return 'half';
  if (/战士|野蛮人|武僧|游荡者|盗贼|fighter|barbarian|monk|rogue/i.test(seg)) return 'noncaster';
  return undefined;
}

/** 按 5e PHB 规则（含单施法职业兼职与多施法职业兼职表、契约魔法独立计算）推导应有的法术位上限；无法确定等级拆分时返回 undefined */
export function computeExpected5eSlots(
  className: string | undefined,
  totalLevel: number,
): { standard: Record<number, number>; pact?: { slotLevel: number; max: number } } | undefined {
  if (!className || totalLevel < 1) return undefined;
  const rawParts = splitTopLevelClasses(className);
  if (rawParts.length === 0) return undefined;

  let warlockLv = 0, sum = 0;
  const spellcasters: Array<{ kind: CasterKind; level: number }> = [];
  for (const seg of rawParts) {
    const kind = classifyClassSegment(seg);
    const digits = /\d+/.exec(seg.replace(/（[^）]*）|\([^)]*\)/g, ' '));
    if (!kind || (!digits && rawParts.length > 1)) return;
    const level = digits ? Number(digits[0]) : totalLevel;
    if (rawParts.length > 1 && (!Number.isInteger(level) || level < 1)) return;
    sum += level;
    if (kind === 'warlock') warlockLv += level;
    else if (kind !== 'noncaster' && !(kind === 'half' && level < 2) && !(kind === 'third' && level < 3)) {
      spellcasters.push({ kind, level });
    }
  }
  if (sum !== totalLevel) return;

  // 只有多个施法职业才按兼职表向下取整。奇械师始终向上取整，契约魔法独立计算。
  const round = spellcasters.length > 1 ? Math.floor : Math.ceil;
  let casterLevel = 0;
  for (const { kind, level } of spellcasters) {
    if (kind === 'full') casterLevel += level;
    else if (kind === 'artificer') casterLevel += Math.ceil(level / 2);
    else casterLevel += round(level / (kind === 'half' ? 2 : 3));
  }
  const standard: Record<number, number> = {};
  FULL_CASTER_SLOTS[Math.min(20, casterLevel)]?.forEach((max, idx) => { standard[idx + 1] = max; });
  const pact = warlockLv >= 1
    ? {
      slotLevel: Math.min(5, Math.ceil(warlockLv / 2)),
      max: warlockLv === 1 ? 1 : warlockLv <= 10 ? 2 : warlockLv <= 16 ? 3 : 4,
    }
    : undefined;

  return { standard, ...(pact !== undefined ? { pact } : {}) };
}

/** 升级只补新增的额度。契约法术位升环时更名，保留已消耗的格数。 */
function syncLevelUpResources(c: Campaign, ch: Character, prev: Character): string[] {
  const delta = ch.level - prev.level;
  if (ch.kind !== 'pc' || (delta <= 0 && ch.className === prev.className)) return [];
  const synced: string[] = [];
  if (delta > 0) {
    for (const [key, r] of Object.entries(ch.resources ?? {})) {
      if (!key.startsWith('生命骰') || r.max >= ch.level) continue;
      const before = `${r.current}/${r.max}`;
      r.max = ch.level;
      r.current = Math.min(ch.level, r.current + delta);
      synced.push(`${key} ${before}→${r.current}/${r.max}`);
    }
  }
  const expected = computeExpected5eSlots(ch.className, ch.level);
  if (!expected) return synced;
  for (const [tier, max] of Object.entries(expected.standard)) {
    sync(`${tier}环法术位`, max, 'long');
  }
  if (expected.pact) {
    const oldKey = Object.keys(ch.resources ?? {}).find((k) => k.startsWith('契约法术位'));
    sync(`契约法术位（${expected.pact.slotLevel}环）`, expected.pact.max, 'short', oldKey);
  }
  return synced;

  function sync(key: string, max: number, reset: 'long' | 'short', oldKey = key) {
    const resources = ch.resources;
    const old = resources?.[oldKey];
    if (oldKey === key && old && old.max >= max) return;
    const before = old ? `${old.current}/${old.max}` : '未建';
    if (old && oldKey !== key) {
      delete resources[oldKey];
      resources[key] = old;
      max = Math.max(max, old.max);
    }
    const updated = setResource(c, ch.name, key, max, reset);
    synced.push(`${oldKey !== key ? oldKey + '→' : ''}${key} ${before}→${updated.current}/${updated.max}`);
  }
}

/** 暂停时可备好 PC 卡，但不能借写卡改战场或访问敌方数据。 */
function assertPausedSheet(c: Campaign, args: Args, names: string[]): void {
  if (c.active) return;
  const action = String(args.action);
  if (!['create', 'update', 'show', 'list'].includes(action)) throw new Error('停团时只支持 PC 建卡、改卡和查卡；不能移除角色');
  if (args.kind !== undefined && args.kind !== 'pc') throw new Error('停团时只能操作 PC 角色卡');
  if (args.absent !== undefined) throw new Error('停团时不能设置暂离，收团后所有 PC 自动归队');
  if (args.delegate !== undefined) throw new Error('停团时不能设置托管，开团后再设置或收团已自动解除');
  if (args.srd !== undefined || (int(args.count) ?? 1) > 1) throw new Error('停团时不能用 SRD 或 count 建怪；PC 一人一张卡');
  if (args.room !== undefined) throw new Error('停团写卡不能改变位置；移动请开团后用 dnd_move');
  if (action === 'list') return;
  for (const name of names.length ? names : [str(args.name) ?? '']) {
    const ch = action === 'create' ? findCharacter(c, name) : requireCharacter(c, name);
    if (ch !== undefined && ch.kind !== 'pc') throw new Error(`停团时只能操作 PC 角色卡：「${ch.name}」不是 PC`);
  }
}

function characterFields(
  kit: ToolKit, exec: Exec, args: Args, base: Omit<CharacterInput, 'name'> | undefined, room?: string,
): Omit<CharacterInput, 'name'> {
  if (args.append_notes !== undefined || args.remove_notes !== undefined) {
    if (args.notes !== undefined) throw new Error('notes 与 append_notes/remove_notes 不能同时传：全量重写用 notes，增量增删用 append_notes/remove_notes');
    if (args.action === 'create') throw new Error('建卡请直接传 notes；append_notes/remove_notes 仅用于 update');
  }
  const rawCompanion = str(args.companion_status);
  if (rawCompanion !== undefined && rawCompanion !== 'following' && rawCompanion !== 'stationed' && rawCompanion !== 'retired') {
    throw new Error(`companion_status 只能是 following / stationed / retired，收到 ${rawCompanion}`);
  }
  const rawSize = str(args.size);
  const parsedSize = parseCreatureSize(rawSize);
  if (rawSize !== undefined && parsedSize === undefined) {
    throw new Error(`未知体型「${rawSize}」；可用 tiny/small/medium/large/huge/gargantuan（微型/小型/中型/大型/巨型/超巨型）`);
  }
  const fields = {
    player: str(args.player), playerId: kit.memberId(exec, args.player_id, 'player_id'), companionStatus: rawCompanion,
    className: str(args.class_name), level: int(args.level), maxHp: int(args.max_hp),
    ac: int(args.ac), initBonus: int(args.init_bonus), attackBonus: int(args.attack_bonus), damage: str(args.damage), notes: str(args.notes),
    skills: parseSkills(strList(args.skills)), expertise: parseSkills(strList(args.expertise)), saves: parseAbilities(strList(args.saves)),
    weapons: parseWeapons(args.weapons), room, hitDie: str(args.hit_die), traits: strList(args.traits),
    speed: int(args.speed), flySpeed: int(args.fly_speed), hover: typeof args.hover === 'boolean' ? args.hover : undefined,
    size: parsedSize, footprint: int(args.footprint), reach: int(args.reach),
    reactions: parseReactions(args.reactions),
    conditionImmunities: strList(args.condition_immunities),
  } satisfies Partial<CharacterInput>;
  const abilities = { ...base?.abilities };
  for (const a of ABILITIES) {
    const score = int(args[a]);
    if (score !== undefined) abilities[a] = score;
  }
  // 只用显式传入的字段覆盖 SRD 模板；空数组、false 和 0 也是有效修改。
  const overrides = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  const kind = str(args.kind) as CharacterKind | undefined;
  return { ...base, ...overrides, kind: kind ?? (base ? 'monster' : undefined), abilities };
}

function updateNotes(ch: Character, remove: string[], append: string | undefined): string[] {
  if (!remove.length && !append) return [];
  const existing = ch.notes ?? '';
  let segments = existing.split(existing.includes('\n') ? '\n' : '；').map((s) => s.trim()).filter(Boolean);
  const removed: string[] = [], missed: string[] = [], added: string[] = [];
  for (const needle of remove) {
    const before = segments.length;
    segments = segments.filter((s) => !s.includes(needle));
    (segments.length < before ? removed : missed).push(needle);
  }
  for (const line of append?.split(/\r?\n/) ?? []) {
    const item = line.trim();
    if (!item || segments.includes(item)) continue;
    segments.push(item);
    added.push(item);
  }
  if (segments.length) ch.notes = segments.join('\n');
  else delete ch.notes;
  const notes: string[] = [];
  if (removed.length) notes.push(`备注已删去：${removed.join('、')}`);
  if (missed.length) notes.push(`备注未找到可删项：${missed.join('、')}`);
  if (added.length) notes.push(`备注已追加：${added.join('；')}`);
  return notes;
}

function assertNewCard(c: Campaign, adventure: Adventure, args: Args, name: string) {
  if (args.absent !== undefined) throw new Error('dnd_character create 不支持传 absent；建好卡后如需暂离请用 update absent=true');
  if (args.delegate !== undefined) throw new Error('dnd_character create 不支持传 delegate；建好卡后如需托管请用 update delegate=...');
  if (str(args.kind) === 'pc') return;
  // 具名 NPC 必须使用模组身份，以便其死亡、加入和剧情触发器保持一致。
  const npc = moduleNpcNamed(c, adventure, name);
  if (!npc) return;
  const label = `「${name}」是模组里的具名 NPC ${npc.name}(${npc.id})`;
  if (!npcAlive(c, npc.id)) throw new Error(`${label}。${reviveHint(npc)}`);
  throw new Error(`${label}：上场用 dnd_story npc ${npc.id} fight=true（同行用 join=true），数据照模组。确实是另一个生物就换个不含「${npc.name}」和他别名的名字。`);
}

async function resolveCardSpells(kit: ToolKit, args: Args, notes: string[]) {
  const spellArgs = args.spells === undefined ? undefined : parseSpellInputs(args.spells, 'spells');
  const addArgs = args.add_spells === undefined ? undefined : parseSpellInputs(args.add_spells, 'add_spells');
  const list = await srdList('spells');
  const slugOf = (name: string) => {
    const r = resolveSrdQuery(name, list, zhTable('spells'));
    return r.kind === 'exact' ? r.index : undefined;
  };
  async function resolve(entries: ReturnType<typeof parseSpellInputs>) {
    const result = await resolveSpells(entries, slugOf, kit.deps.checkUrl);
    notes.push(...result.notes);
    return result.spells;
  }
  return { spells: spellArgs && await resolve(spellArgs), add: addArgs && await resolve(addArgs) };
}

async function runCharacter(kit: ToolKit, args: Args, exec: Exec): Promise<string> {
  const { service, recordOf, whoOf } = kit;
  const action = String(args.action);
  const sessionKey = recordOf(exec).sessionKey;
  const { campaign } = service.active(sessionKey) ?? service.saved(sessionKey) ?? service.require(sessionKey);
  const names = strList(args.names) ?? [];
  assertPausedSheet(campaign, args, names);
  const briefs = (c: Campaign) => names.map((n) => characterBrief(c, requireCharacter(c, n))).join('\n');
  if (action === 'list') {
    const visible = campaign.active ? campaign.characters : campaign.characters.filter((ch) => ch.kind === 'pc');
    return visible.map((ch) => {
      const comp = companionStatusTag(ch);
      const room = roomOf(campaign, ch);
      return `${ch.name}${ch.player ? `〈${ch.player}〉` : ''} ${ch.kind} HP ${ch.hp}/${ch.maxHp}${comp ? ` [${comp}]` : ''}${isAbsent(ch) ? ' [暂离]' : (room ? ` @${room}` : '')}`;
    }).join('\n') || '还没有角色。';
  }
  if (action === 'show') {
    if (names.length) return briefs(campaign);
    const target = requireCharacter(campaign, String(args.name ?? ''));
    return args.brief === true ? characterBrief(campaign, target) : sheet(target, whoOf(exec), campaign);
  }

  // 先完成异步 SRD 查询与法术链接校验，避免在同步更新事务里等待网络。
  const srdIndex = action === 'create' ? str(args.srd) : undefined;
  const srd = srdIndex === undefined ? undefined : await requireSrdMonsterInput(srdIndex, rulesetOf(campaign));
  const spellNotes: string[] = [];
  if (srd?.fallbackFrom5r) spellNotes.push(`[回退 2014 SRD 5.1] 5R SRD 5.2 未收录或查询异常，已按 2014 SRD 5.1 建卡「${srdIndex}」`);
  const changes = args.spells !== undefined || args.add_spells !== undefined
    ? await resolveCardSpells(kit, args, spellNotes) : undefined;
  const newSpells = changes?.spells;
  const addSpells = changes?.add ?? [];
  const removeSpells = strList(args.remove_spells) ?? [];
  const addItems = strList(args.add_items) ?? [], removeItems = strList(args.remove_items) ?? [];
  const gpDelta = int(args.gp_change) ?? 0, hpDelta = int(args.max_hp_change) ?? 0;
  const removeNotes = strList(args.remove_notes) ?? [], append = str(args.append_notes);
  const room = str(args.room);
  let fields: Omit<CharacterInput, 'name'> | undefined;

  return kit.mutate(exec, (c, adventure) => {
    // 等待链接校验期间可能已经收团。批量修改只提交一次，任意一张校验失败都不落盘。
    assertPausedSheet(c, args, names);
    if (!names.length) return applyOne(c, adventure, str(args.name));
    if (action !== 'update') throw new Error('names 只用于 update 和 show。一次建多只怪用 count，移除一个个来');
    const personal = ['name', 'player', 'player_id', 'weapons', 'spells', 'add_spells', 'remove_spells', 'reactions', 'max_hp', 'class_name']
      .filter((key) => args[key] !== undefined);
    if (personal.length) throw new Error(`带 names 批量改时不能给 ${personal.join('、')}：这些是单个人的，分开改（上限统一加减用 max_hp_change）`);
    for (const name of names) applyOne(c, adventure, name);
    return `已更新 ${names.length} 个：\n${briefs(c)}`;
  }, { allowPaused: true });

  function updateControl(c: Campaign, character: Character, lines: string[]) {
    if (typeof args.absent === 'boolean') {
      const { changed, leftCombat } = setCharacterAbsent(c, character.name, args.absent);
      if (!args.absent && room !== undefined) character.room = room;
      const arrivals = service.checkIns.get(sessionKey)?.arrived;
      if (arrivals && character.playerId !== undefined) {
        if (args.absent) arrivals.delete(character.playerId);
        else arrivals.set(character.playerId, Date.now());
      }
      if (leftCombat) lines.unshift(`${character.name} 已暂时移出队伍并移出先攻表。`);
      else if (!args.absent && changed && c.initiative && !inInitiative(c, character.name)) {
        lines.unshift(`${character.name} 已归队（当前战斗进行中，如需入战请用 dnd_initiative join）。`);
      }
    }
    if (args.delegate !== undefined) {
      const target = resolveDelegationInput(c, str(args.delegate) ?? '', {
        resolveMemberId: (v) => kit.memberId(exec, v, 'delegate'),
        delegatePlayer: str(args.delegate_player),
      });
      const delRes = setCharacterDelegation(c, character.name, target);
      const tag = delegationTag(character);
      if (tag !== undefined) {
        lines.unshift(`${character.name} 已设为「${tag}」${isDmDelegated(character) ? '（DM 可直接代为行动、结束回合与触发反应窗口，原玩家绑定保留）' : '（受托玩家与原玩家均可行动、回应反应与点击回合按钮；DM 需临场代管亦可传 dm_override=true，原玩家绑定保留）'}。`);
      } else if (delRes.changed) {
        lines.unshift(`${character.name} 已解除托管，恢复原玩家控制。`);
      }
    }
  }

  function applyOne(c: Campaign, adventure: Adventure, name: string | undefined): string {
    if (!name) throw new Error('dnd_character: name 不能为空');
    if (args.room !== undefined || action === 'remove') assertNoPending(c, '换房间或移除角色');
    if (action === 'remove') return `已移除 ${removeCharacter(c, name).name}`;
    const prev = action === 'update' ? requireCharacter(c, name) : undefined;
    if (prev && room) {
      if (args.forced_move !== true) assertCombatExit(c, prev, String(args.room));
      if (isAbsent(prev) && args.absent !== false) throw new Error(`${prev.name} 已暂时移出队伍，改房间请先传 absent=false 归队`);
    }
    if (action === 'create') assertNewCard(c, adventure, args, name);
    fields ??= characterFields(kit, exec, args, srd?.input, room);
    const input = { ...fields, name: prev?.name ?? name };
    if (action === 'create') {
      if (input.kind && input.kind !== 'pc') input.room ??= c.currentRoom;
      const count = Math.min(20, int(args.count) ?? 1);
      if (count > 1) {
        const numbered = numberedNames(c, name, count);
        const cards = numbered.map((n) => upsertCharacter(c, { ...input, name: n }).character);
        return `已建卡 ${cards.length} 个：${numbered.join('、')}\n${sheet(cards[0]!, whoOf(exec), c)}`;
      }
      if (findCharacter(c, name)?.name === name) throw new Error(`已经有「${name}」了，改数据用 update，再加一只换个名字或传 count`);
    }
    const prevSpan = prev ? effectiveSpanOf(prev) : 1;
    const leftFight = room && !fightRooms(c).has(room);
    const { character, created } = upsertCharacter(c, input);
    const lines = [`${created ? '已建卡' : '已更新'}：`];
    if (!created && c.initiative !== undefined && effectiveSpanOf(character) !== prevSpan) {
      const resizeNote = adjustAnchorOnResize(c, character);
      if (resizeNote !== undefined) lines.push(resizeNote);
    }
    if (prev) updateControl(c, character, lines);
    // 战斗中离开交战区域要移出先攻表。
    if (!created && leftFight && inInitiative(c, character.name)) {
      const wasCurrent = c.initiative!.order[c.initiative!.turn]?.name === character.name;
      leaveInitiative(c, character.name);
      lines.unshift(`${character.name} 离开了交战区域，已移出先攻表${wasCurrent ? '；它的回合到此结束，接着调用 dnd_initiative next' : ''}。`);
    }

    if (addItems.length || removeItems.length || gpDelta) changeInventory(c, character.name, addItems, removeItems, gpDelta);
    if (newSpells || addSpells.length || removeSpells.length) {
      character.spells = mergeSpells(newSpells ?? character.spells ?? [], addSpells, removeSpells);
    }
    if (hpDelta) {
      character.maxHp = Math.max(1, character.maxHp + hpDelta);
      // 倒地的人不靠加上限站起来。
      if (hpDelta > 0 && character.hp > 0) character.hp += hpDelta;
      character.hp = Math.min(character.hp, character.maxHp);
    }
    const notesDiff = updateNotes(character, removeNotes, append);
    const synced = prev && args.sync_resources !== false ? syncLevelUpResources(c, character, prev) : [];
    if (names.length) return ''; // 批量改卡只返回最终摘要。
    if (synced.length) spellNotes.push(`升级/兼职自动同步资源：${synced.join('、')}`);
    const missing = new Set<string>();
    for (const spell of character.spells ?? []) {
      const key = spell.resource?.trim();
      if (key && !character.resources?.[key]) missing.add(key);
    }
    if (missing.size) spellNotes.push(`角色能力引用了尚未建立的资源「${[...missing].join('、')}」，请用 dnd_resource action="set" 补齐上限`);
    const who = whoOf(exec);
    lines.push(created || args.full === true ? sheet(character, who, c)
      : characterUpdateSummary(c, character, args, { who, addItems, removeItems, gpDelta, notesDiff }));
    if (spellNotes.length) lines.push(`【DM】${spellNotes.join('；')}`);
    const itemHint = addItems.length ? hookHint(c, addItems.join('\n')) : undefined;
    if (itemHint) lines.push(itemHint);
    return lines.join('\n');
  }
}
