/** 角色卡与资源：dnd_character、dnd_resource、dnd_rest。 */
import type { Adventure } from '../adventure.ts';
import {
type Campaign,type Character,type CharacterInput,type CharacterKind,type CompanionStatus,type PendingSpell,activateShield,applyEffectConditions,assertNoPending,changeInventory,checkAllAirborneCrashes,companionStatusTag,delegationTag,fightingSpiritTempHp,findCharacter,grantTempHp,hasActiveShield,hexbladeKillHeal,inInitiative,is5r,isAbsent,isDmDelegated,isOut,fightRooms,leaveInitiative,pushLog,reactionBlocked,removeCharacter,requireCharacter,requireInitiative,requireResource,resolveDelegationInput,rest,
restoreReaction,
restoreResource,
roomOf,
rulesetOf,
setCharacterAbsent,
setCharacterDelegation,
setHexbladeCurse,
setResource,spendReaction,upsertCharacter,
useResource
} from '../campaign.ts';
import {
npcAlive
} from '../story.ts';
import { ABILITIES,type Ability,abilityModifier,proficiencyBonus } from '../rules.ts';
import { effectiveSpanOf, parseCreatureSize } from '../size.ts';
import {
assertTurnActionAllowed,breakConcentration,concentratingOn,defaultStateRounds,ensureTurnState,hasCondition,isDefaultConcentrationState,isTransferableState,normalizeCondition,prepareOngoingEffect,recordTurnSpellCast,transferConcentration,upsertActiveState
} from '../conditions.ts';
import { resolveEffectDef } from '../custom-effects.ts';
import { buildFormulaContext,evalIntFormula } from '../formula.ts';
import { inferSpellSaveDc } from '../zones.ts';
import { resolveSrdQuery,zhTable } from '../srd-lookup.ts';
import { type CardSpell,mergeSpells,resolveSpells } from '../spell-links.ts';
import { hookHint } from '../hooks.ts';
import { advanceClocksOnRest } from '../clocks.ts';
import { adjustAnchorOnResize, assertCombatExit, canReact } from '../battlefield.ts';
import { eligibleSpellReactors, holdNotice, hostileSpellcasterHints } from '../pending-attack.ts';
import {
applyClockFlags,
SECRET_NOTE,
parseReactions,str,
int,
strList,moduleNpcNamed,
reviveHint,sheet,
characterBrief,
characterUpdateSummary,
parseSkills,
parseSpellInputs,
parseWeapons,
parseAbilities,srdList,requireSrdMonsterInput,
numberedNames,combatLedgerSuffix,type ToolKit
} from './shared.ts';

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
    if (ch === '(' || ch === '（' || ch === '[' || ch === '【') depth++;
    else if ((ch === ')' || ch === '）' || ch === ']' || ch === '】') && depth > 0) depth--;
    if (depth === 0 && (ch === '/' || ch === '／' || ch === '、' || ch === '；' || ch === ';')) {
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
  if (/吟游诗人|诗人|牧师|德鲁伊|术士|法师|bard|cleric|druid|sorcerer|wizard/i.test(seg)) return 'full';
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

  const parsed: Array<{ kind: CasterKind; level: number }> = [];
  if (rawParts.length === 1) {
    const seg = rawParts[0]!;
    const kind = classifyClassSegment(seg);
    if (kind === undefined) return undefined;
    const stripped = seg.replace(/（[^）]*）|\([^)]*\)/g, ' ');
    const m = /(\d+)\s*级?/.exec(stripped);
    const lv = m !== null ? Number(m[1]) : totalLevel;
    if (lv !== totalLevel) return undefined;
    parsed.push({ kind, level: lv });
  } else {
    let sum = 0;
    for (const seg of rawParts) {
      const kind = classifyClassSegment(seg);
      if (kind === undefined) return undefined;
      const stripped = seg.replace(/（[^）]*）|\([^)]*\)/g, ' ');
      const m = /(\d+)\s*级?/.exec(stripped);
      if (m === null) return undefined;
      const lv = Number(m[1]);
      if (!Number.isInteger(lv) || lv < 1) return undefined;
      sum += lv;
      parsed.push({ kind, level: lv });
    }
    if (sum !== totalLevel) return undefined;
  }

  // PHB p.164：只有拥有 >= 2 个「施法（Spellcasting）」特性职业时才按兼职施法者等级相加；单施法职业（如游侠5/游荡者2、邪术师6/诗人1）按该职业自身法术位表
  const spellcasters = parsed.filter((p) =>
    (p.kind === 'full' && p.level >= 1)
    || (p.kind === 'artificer' && p.level >= 1)
    || (p.kind === 'half' && p.level >= 2)
    || (p.kind === 'third' && p.level >= 3),
  );

  let effectiveCasterLevel = 0;
  if (spellcasters.length === 1) {
    const only = spellcasters[0]!;
    if (only.kind === 'full') effectiveCasterLevel = only.level;
    else if (only.kind === 'artificer' || only.kind === 'half') effectiveCasterLevel = Math.ceil(only.level / 2);
    else if (only.kind === 'third') effectiveCasterLevel = Math.ceil(only.level / 3);
  } else if (spellcasters.length >= 2) {
    for (const sc of spellcasters) {
      if (sc.kind === 'full') effectiveCasterLevel += sc.level;
      else if (sc.kind === 'artificer') effectiveCasterLevel += Math.ceil(sc.level / 2);
      else if (sc.kind === 'half') effectiveCasterLevel += Math.floor(sc.level / 2);
      else if (sc.kind === 'third') effectiveCasterLevel += Math.floor(sc.level / 3);
    }
  }

  const standard: Record<number, number> = {};
  const row = FULL_CASTER_SLOTS[Math.min(20, effectiveCasterLevel)];
  if (row !== undefined) {
    row.forEach((max, idx) => {
      if (max > 0) standard[idx + 1] = max;
    });
  }

  const warlockLv = parsed.filter((p) => p.kind === 'warlock').reduce((acc, p) => acc + p.level, 0);
  const pact = warlockLv >= 1
    ? {
      slotLevel: Math.min(5, Math.ceil(warlockLv / 2)),
      max: warlockLv === 1 ? 1 : warlockLv <= 10 ? 2 : warlockLv <= 16 ? 3 : 4,
    }
    : undefined;

  return { standard, ...(pact !== undefined ? { pact } : {}) };
}

/** PC 升级或兼职改动时自动补齐新增生命骰与 5e 法术位上限（保留已消耗格数，新增上限自动以可用态补入） */
function syncLevelUpResources(
  c: Campaign,
  ch: Character,
  prevLevel: number | undefined,
  prevClassName: string | undefined,
): string[] {
  if (ch.kind !== 'pc') return [];
  const synced: string[] = [];
  if (prevLevel !== undefined && ch.level > prevLevel && ch.resources !== undefined) {
    const delta = ch.level - prevLevel;
    for (const [rk, rr] of Object.entries(ch.resources)) {
      if (rk.startsWith('生命骰') && rr.max < ch.level) {
        const before = `${rr.current}/${rr.max}`;
        rr.max = ch.level;
        rr.current = Math.min(ch.level, rr.current + delta);
        synced.push(`${rk} ${before}→${rr.current}/${rr.max}`);
      }
    }
  }

  const classChanged = ch.className !== prevClassName;
  const leveledUp = prevLevel !== undefined && ch.level > prevLevel;
  if (!leveledUp && !classChanged) return synced;

  const expected = computeExpected5eSlots(ch.className, ch.level);
  if (expected === undefined) return synced;

  for (const [tierStr, expMax] of Object.entries(expected.standard)) {
    const tier = Number(tierStr);
    const key = `${tier}环法术位`;
    const existing = ch.resources?.[key];
    if (existing === undefined || existing.max < expMax) {
      const before = existing !== undefined ? `${existing.current}/${existing.max}` : '未建';
      const updated = setResource(c, ch.name, key, expMax, 'long');
      synced.push(`${key} ${before}→${updated.current}/${updated.max}`);
    }
  }

  if (expected.pact !== undefined) {
    const { slotLevel, max: pactMax } = expected.pact;
    const targetKey = `契约法术位（${slotLevel}环）`;
    const existingEntry = Object.entries(ch.resources ?? {}).find(([k]) => k.startsWith('契约法术位'));
    if (existingEntry === undefined) {
      const updated = setResource(c, ch.name, targetKey, pactMax, 'short');
      synced.push(`${targetKey} 未建→${updated.current}/${updated.max}`);
    } else {
      const [oldKey, oldRes] = existingEntry;
      if (oldKey !== targetKey || oldRes.max < pactMax) {
        const newMax = Math.max(oldRes.max, pactMax);
        const gained = Math.max(0, newMax - oldRes.max);
        const newCur = Math.min(newMax, oldRes.current + gained);
        if (oldKey !== targetKey && ch.resources !== undefined) delete ch.resources[oldKey];
        ch.resources = { ...(ch.resources ?? {}), [targetKey]: { current: newCur, max: newMax, reset: 'short' } };
        synced.push(`${oldKey !== targetKey ? `${oldKey}→${targetKey}` : targetKey} ${oldRes.current}/${oldRes.max}→${newCur}/${newMax}`);
      }
    }
  }
  return synced;
}

/** 暂停时可备好 PC 卡，但不能借写卡改战场或访问敌方数据。 */
function assertPausedSheet(c: Campaign, args: Record<string, unknown>): void {
  if (c.active) return;
  const action = String(args.action);
  if (!['create', 'update', 'show', 'list'].includes(action)) throw new Error('停团时只支持 PC 建卡、改卡和查卡；不能移除角色');
  if (args.kind !== undefined && args.kind !== 'pc') throw new Error('停团时只能操作 PC 角色卡');
  if (args.absent !== undefined) throw new Error('停团时不能设置暂离，收团后所有 PC 自动归队');
  if (args.delegate !== undefined) throw new Error('停团时不能设置托管，开团后再设置或收团已自动解除');
  if (args.srd !== undefined || (int(args.count) ?? 1) > 1) throw new Error('停团时不能用 SRD 或 count 建怪；PC 一人一张卡');
  if (args.room !== undefined) throw new Error('停团写卡不能改变位置；移动请开团后用 dnd_move');
  if (action === 'list') return;
  const several = strList(args.names);
  for (const name of several !== undefined && several.length > 0 ? several : [str(args.name) ?? '']) {
    const ch = action === 'create' ? findCharacter(c, name) : requireCharacter(c, name);
    if (ch !== undefined && ch.kind !== 'pc') throw new Error(`停团时只能操作 PC 角色卡：「${ch.name}」不是 PC`);
  }
}

export function registerCharacterTools(kit: ToolKit): void {
  const { deps, service, recordOf, mutate, rollId, memberId, whoOf, register } = kit;

  register(
    'dnd_character',
    'Manage PC/NPC/monster sheets (create/update/show/list/remove; ability default 10). '
    + 'Always `show` current sheet before answering/editing (never from memory); results are DM-only, so relay requested info in reply. '
    + 'Persist edits via `update` (omit unchanged fields); use `names` for batch update/brief show. '
    + 'Bind PCs with `player`+`player_id` (#U tag); record player/DM delegation immediately via `delegate`. '
    + 'Paused: PC create/update/show/list only (no remove/srd/count/room); never edit campaign JSON. '
    + 'Arrays (weapons/traits/reactions/skills/saves/spells) REPLACE existing values—prefer `append_notes`/`remove_notes`, `add_spells`/`remove_spells`, `add_items`/`remove_items`. '
    + 'Use structured fields for automatic bonuses and `dnd_resource set` for spell slots/resources. `srd`+`count` creates numbered SRD monsters.',
    {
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
      room: {
        type: 'string',
        description: 'Room id. Moving combat monster outside removes from initiative; voluntary flee must use `dnd_position move` first.',
      },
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
            when: { type: 'string', enum: ['foe_attacks', 'attacked', 'attacking', 'damaged', 'enemy_crit', 'foe_casts'] },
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
            kind: { type: 'string', enum: ['spell', 'feature', 'item'] },
            action: { type: 'string', enum: ['action', 'bonus', 'reaction', 'free', 'passive'] },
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
      max_hp_change: {
        type: 'integer',
        description: 'Delta to max HP (raise also adds to current HP); use with `names`.',
      },
      ac: { type: 'integer' },
      init_bonus: {
        type: 'integer',
        description: 'Fixed TOTAL initiative mod (replaces DEX; never put temp dice here or double-add in `dnd_initiative`).',
      },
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
    },
    ['action'],
    async (args, exec) => {
      const action = String(args.action);
      const key = recordOf(exec).sessionKey;
      const { campaign } = service.active(key) ?? service.saved(key) ?? service.require(key);
      assertPausedSheet(campaign, args);
      if (action === 'list' || action === 'show') {
        if (action === 'list') {
          const visible = campaign.active ? campaign.characters : campaign.characters.filter((ch) => ch.kind === 'pc');
          return visible.length === 0
            ? '还没有角色。'
            : visible.map((ch) => {
              const comp = companionStatusTag(ch);
              return `${ch.name}${ch.player ? `〈${ch.player}〉` : ''} ${ch.kind} HP ${ch.hp}/${ch.maxHp}${comp ? ` [${comp}]` : ''}${isAbsent(ch) ? ' [暂离]' : (roomOf(campaign, ch) ? ` @${roomOf(campaign, ch)}` : '')}`;
            }).join('\n');
        }
        const several = strList(args.names);
        if (several !== undefined && several.length > 0) {
          // 一次看几个人只给一行摘要：整张卡连着贴几张，比分开调还费上下文
          return several.map((n) => characterBrief(campaign, requireCharacter(campaign, n))).join('\n');
        }
        const target = requireCharacter(campaign, String(args.name ?? ''));
        return args.brief === true ? characterBrief(campaign, target) : sheet(target, whoOf(exec), campaign);
      }
      // SRD 数据先取回来（网络请求不能放进同步的 mutate 里）
      const srdIndex = action === 'create' ? str(args.srd) : undefined;
      const srdResult = srdIndex === undefined ? undefined : await requireSrdMonsterInput(srdIndex, rulesetOf(campaign));
      const srdBase = srdResult?.input;
      // 法术链接要联网验，放在改存档之前：验不过整张卡都不动
      const spellArgs = args.spells === undefined ? undefined : parseSpellInputs(args.spells, 'spells');
      const addSpellArgs = args.add_spells === undefined ? undefined : parseSpellInputs(args.add_spells, 'add_spells');
      const spellNotes: string[] = [];
      if (srdResult?.fallbackFrom5r === true && srdIndex !== undefined) {
        spellNotes.push(`[回退 2014 SRD 5.1] 5R SRD 5.2 未收录或查询异常，已按 2014 SRD 5.1 建卡「${srdIndex}」`);
      }
      let newSpells: CardSpell[] | undefined;
      let addSpells: CardSpell[] = [];
      if (spellArgs !== undefined || addSpellArgs !== undefined) {
        const list = await srdList('spells');
        const slugOf = (name: string): string | undefined => {
          const r = resolveSrdQuery(name, list, zhTable('spells'));
          return r.kind === 'exact' ? r.index : undefined;
        };
        if (spellArgs !== undefined) {
          const r = await resolveSpells(spellArgs, slugOf, deps.checkUrl);
          newSpells = r.spells;
          spellNotes.push(...r.notes);
        }
        if (addSpellArgs !== undefined) {
          const r = await resolveSpells(addSpellArgs, slugOf, deps.checkUrl);
          addSpells = r.spells;
          spellNotes.push(...r.notes);
        }
      }
      const removeSpells = strList(args.remove_spells) ?? [];
      /** 改一张卡，返回给模型看的文字。抛错时整次调用不落盘，批量改到一半失败也不会只改了前几个 */
      const applyOne = (c: Campaign, adventure: Adventure, name: string | undefined): string => {
        if (name === undefined) throw new Error('dnd_character: name 不能为空');
        if (args.room !== undefined || action === 'remove') assertNoPending(c, '换房间或移除角色');
        if (action === 'update' && str(args.room) !== undefined && args.forced_move !== true) assertCombatExit(c, requireCharacter(c, name), String(args.room));
        if (action === 'update' && isAbsent(requireCharacter(c, name)) && str(args.room) !== undefined && args.absent !== false) {
          throw new Error(`${requireCharacter(c, name).name} 已暂时移出队伍，改房间请先传 absent=false 归队`);
        }
        if (action === 'create' && args.absent !== undefined) {
          throw new Error('dnd_character create 不支持传 absent；建好卡后如需暂离请用 update absent=true');
        }
        if (action === 'create' && args.delegate !== undefined) {
          throw new Error('dnd_character create 不支持传 delegate；建好卡后如需托管请用 update delegate=...');
        }
        if (action === 'remove') return `已移除 ${removeCharacter(c, name).name}`;
        if (action === 'create' && str(args.kind) !== 'pc') {
          // 11-05 黑蜘蛛被现场建成「黑蜘蛛·内兹纳尔」，死讯没挂到模组的内兹纳上，神庙的剧本还让他再出场一次
          const npc = moduleNpcNamed(c, adventure, name);
          if (npc !== undefined && !npcAlive(c, npc.id)) throw new Error(`「${name}」是模组里的具名 NPC ${npc.name}(${npc.id})。${reviveHint(npc)}`);
          if (npc !== undefined) {
            throw new Error(`「${name}」是模组里的具名 NPC ${npc.name}(${npc.id})：上场用 dnd_story npc ${npc.id} fight=true（同行用 join=true），数据照模组。确实是另一个生物就换个不含「${npc.name}」和他别名的名字。`);
          }
        }
        if (action === 'update' && findCharacter(c, name) === undefined) throw new Error(`找不到角色「${name}」，要新建用 create`);
        const prevExisting = action === 'update' ? findCharacter(c, name) : undefined;
        const prevLevel = prevExisting?.level;
        const prevClassName = prevExisting?.className;
        const abilities: Partial<Record<Ability, number>> = { ...srdBase?.abilities };
        for (const a of ABILITIES) {
          const v = int(args[a]);
          if (v !== undefined) abilities[a] = v;
        }
        const input: CharacterInput = { ...srdBase, name: action === 'update' ? requireCharacter(c, name).name : name, abilities };
        const kind = str(args.kind) ?? (srdBase !== undefined ? 'monster' : undefined);
        if (kind !== undefined) input.kind = kind as CharacterKind;
        if (args.notes !== undefined && (args.append_notes !== undefined || args.remove_notes !== undefined)) {
          throw new Error('notes 与 append_notes/remove_notes 不能同时传：全量重写用 notes，增量增删用 append_notes/remove_notes');
        }
        if (action === 'create' && (args.append_notes !== undefined || args.remove_notes !== undefined)) {
          throw new Error('建卡请直接传 notes；append_notes/remove_notes 仅用于 update');
        }
        const rawCompanion = str(args.companion_status);
        if (rawCompanion !== undefined && rawCompanion !== 'following' && rawCompanion !== 'stationed' && rawCompanion !== 'retired') {
          throw new Error(`companion_status 只能是 following / stationed / retired，收到 ${rawCompanion}`);
        }
        const rawSize = str(args.size);
        const parsedSize = rawSize !== undefined ? parseCreatureSize(rawSize) : undefined;
        if (rawSize !== undefined && parsedSize === undefined) {
          throw new Error(`未知体型「${rawSize}」；可用 tiny/small/medium/large/huge/gargantuan（微型/小型/中型/大型/巨型/超巨型）`);
        }
        const prevSpan = prevExisting !== undefined ? effectiveSpanOf(prevExisting) : 1;
        const optional = {
          player: str(args.player), playerId: memberId(exec, args.player_id, 'player_id'), className: str(args.class_name), level: int(args.level), maxHp: int(args.max_hp),
          companionStatus: rawCompanion as CompanionStatus | undefined,
          ac: int(args.ac), initBonus: int(args.init_bonus), attackBonus: int(args.attack_bonus), damage: str(args.damage), notes: str(args.notes),
          skills: parseSkills(strList(args.skills)), expertise: parseSkills(strList(args.expertise)), saves: parseAbilities(strList(args.saves)),
          weapons: parseWeapons(args.weapons), room: str(args.room), hitDie: str(args.hit_die), traits: strList(args.traits),
          speed: int(args.speed), flySpeed: int(args.fly_speed), hover: typeof args.hover === 'boolean' ? args.hover : undefined,
          size: parsedSize, footprint: int(args.footprint), reach: int(args.reach),
          reactions: parseReactions(args.reactions),
          conditionImmunities: Array.isArray(args.condition_immunities) ? strList(args.condition_immunities) ?? [] : undefined,
        };
        for (const [k, v] of Object.entries(optional)) {
          if (v !== undefined) (input as unknown as Record<string, unknown>)[k] = v;
        }
        // 新建的怪物/NPC 默认放在队伍主位置，才会进这个房间的先攻
        if (action === 'create' && input.room === undefined && input.kind !== undefined && input.kind !== 'pc') input.room = c.currentRoom;

        const count = action === 'create' ? Math.min(Math.max(int(args.count) ?? 1, 1), 20) : 1;
        if (count > 1) {
          const names = numberedNames(c, name, count);
          const made = names.map((n) => upsertCharacter(c, { ...input, name: n }).character);
          return `已建卡 ${made.length} 个：${names.join('、')}\n${sheet(made[0]!, whoOf(exec), c)}`;
        }
        if (action === 'create' && findCharacter(c, name)?.name === name) throw new Error(`已经有「${name}」了，改数据用 update，再加一只换个名字或传 count`);
        const roomsBefore = fightRooms(c);
        const { character, created } = upsertCharacter(c, input);
        const lines = [`${created ? '已建卡' : '已更新'}：`];
        if (!created && c.initiative !== undefined && effectiveSpanOf(character) !== prevSpan) {
          const resizeNote = adjustAnchorOnResize(c, character);
          if (resizeNote !== undefined) lines.push(resizeNote);
        }
        // 战斗中换到交战房间以外（逃跑、去报信）：移出先攻表，不然它会一直占着回合
        const newRoom = str(args.room);
        if (action === 'update' && typeof args.absent === 'boolean') {
          const absRes = setCharacterAbsent(c, character.name, args.absent);
          if (args.absent === false && newRoom !== undefined) requireCharacter(c, character.name).room = newRoom;
          const ci = service.checkIns.get(key);
          const updatedCh = requireCharacter(c, character.name);
          if (ci !== undefined && updatedCh.playerId !== undefined) {
            if (args.absent) ci.arrived.delete(updatedCh.playerId);
            else ci.arrived.set(updatedCh.playerId, Date.now());
          }
          if (absRes.leftCombat) {
            lines.unshift(`${character.name} 已暂时移出队伍并移出先攻表。`);
          } else if (args.absent === false && absRes.changed && c.initiative !== undefined && !inInitiative(c, character.name)) {
            lines.unshift(`${character.name} 已归队（当前战斗进行中，如需入战请用 dnd_initiative join）。`);
          }
        }
        if (action === 'update' && args.delegate !== undefined) {
          const cleaned = str(args.delegate) ?? '';
          const target = resolveDelegationInput(c, cleaned, {
            resolveMemberId: (v) => memberId(exec, v, 'delegate'),
            ...(str(args.delegate_player) !== undefined ? { delegatePlayer: str(args.delegate_player)! } : {}),
          });
          const delRes = setCharacterDelegation(c, character.name, target);
          const updatedDel = requireCharacter(c, character.name);
          const tag = delegationTag(updatedDel);
          if (tag !== undefined) {
            lines.unshift(`${character.name} 已设为「${tag}」${isDmDelegated(updatedDel) ? '（DM 可直接代为行动、结束回合与触发反应窗口，原玩家绑定保留）' : '（受托玩家与原玩家均可行动、回应反应与点击回合按钮；DM 需临场代管亦可传 dm_override=true，原玩家绑定保留）'}。`);
          } else if (delRes.changed) {
            lines.unshift(`${character.name} 已解除托管，恢复原玩家控制。`);
          }
        }
        if (!created && newRoom !== undefined && inInitiative(c, character.name) && !roomsBefore.has(newRoom)) {
          const wasCurrent = c.initiative!.order[c.initiative!.turn]?.name === character.name;
          leaveInitiative(c, character.name);
          lines.unshift(`${character.name} 离开了交战区域，已移出先攻表${wasCurrent ? '；它的回合到此结束，接着调用 dnd_initiative next' : ''}。`);
        }
        const add = strList(args.add_items) ?? [];
        const remove = strList(args.remove_items) ?? [];
        const gp = int(args.gp_change) ?? 0;
        if (add.length > 0 || remove.length > 0 || gp !== 0) changeInventory(c, character.name, add, remove, gp);
        const itemHint = add.length > 0 ? hookHint(c, add.join('\n')) : undefined;
        if (newSpells !== undefined || addSpells.length > 0 || removeSpells.length > 0) {
          const ch = requireCharacter(c, character.name);
          ch.spells = mergeSpells(newSpells ?? ch.spells ?? [], addSpells, removeSpells);
        }
        const maxHpChange = int(args.max_hp_change) ?? 0;
        if (maxHpChange !== 0) {
          const ch = requireCharacter(c, character.name);
          ch.maxHp = Math.max(1, ch.maxHp + maxHpChange);
          // 倒地的人不靠加上限站起来：那是治疗的事
          if (maxHpChange > 0 && ch.hp > 0) ch.hp += maxHpChange;
          ch.hp = Math.min(ch.hp, ch.maxHp);
        }
        const finalCh = requireCharacter(c, character.name);
        const notesDiff: string[] = [];
        const removeNotes = strList(args.remove_notes) ?? [];
        const appendNote = str(args.append_notes);
        if (removeNotes.length > 0 || appendNote !== undefined) {
          const existing = finalCh.notes ?? '';
          const sep = existing.includes('\n') ? '\n' : '；';
          let segments = existing.length > 0
            ? existing.split(sep).map((s) => s.trim()).filter(Boolean)
            : [];
          if (removeNotes.length > 0) {
            const removed: string[] = [];
            const missed: string[] = [];
            for (const needle of removeNotes) {
              const beforeLen = segments.length;
              segments = segments.filter((seg) => !seg.includes(needle));
              if (segments.length < beforeLen) removed.push(needle);
              else missed.push(needle);
            }
            if (removed.length > 0) notesDiff.push(`备注已删去：${removed.join('、')}`);
            if (missed.length > 0) notesDiff.push(`备注未找到可删项：${missed.join('、')}`);
          }
          if (appendNote !== undefined) {
            const toAdd = appendNote.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            const added: string[] = [];
            for (const item of toAdd) {
              if (!segments.includes(item)) {
                segments.push(item);
                added.push(item);
              }
            }
            if (added.length > 0) notesDiff.push(`备注已追加：${added.join('；')}`);
          }
          const merged = segments.join(existing.includes('\n') || segments.length > 1 ? '\n' : '');
          if (merged.length > 0) finalCh.notes = merged;
          else delete finalCh.notes;
        }
        const syncedRes = action === 'update' && args.sync_resources !== false
          ? syncLevelUpResources(c, finalCh, prevLevel, prevClassName)
          : [];
        if (syncedRes.length > 0) {
          spellNotes.push(`升级/兼职自动同步资源：${syncedRes.join('、')}`);
        }
        const missingSpellResources = [...new Set(
          (finalCh.spells ?? [])
            .map((s) => s.resource?.trim())
            .filter((rk): rk is string => Boolean(rk) && finalCh.resources?.[rk!] === undefined),
        )];
        if (missingSpellResources.length > 0) {
          spellNotes.push(`角色能力引用了尚未建立的资源「${missingSpellResources.join('、')}」，请用 dnd_resource action="set" 补齐上限`);
        }
        if (created || args.full === true) {
          lines.push(sheet(finalCh, whoOf(exec), c));
        } else {
          lines.push(characterUpdateSummary(c, finalCh, args, {
            who: whoOf(exec),
            addItems: add,
            removeItems: remove,
            gpDelta: gp,
            notesDiff,
          }));
        }
        if (spellNotes.length > 0) lines.push(`【DM】${spellNotes.join('；')}`);
        if (itemHint !== undefined) lines.push(itemHint);
        return lines.join('\n');
      };
      return mutate(exec, (c, adventure) => {
        // 法术链接校验会等待网络；这期间可能收团，落盘前按最新状态再检查。
        assertPausedSheet(c, args);
        const several = strList(args.names);
        if (several === undefined || several.length === 0) return applyOne(c, adventure, str(args.name));
        if (action !== 'update') throw new Error('names 只用于 update 和 show。一次建多只怪用 count，移除一个个来');
        // 这些字段是某一个人自己的，批量套给所有人一定是填错了
        const personal = ['name', 'player', 'player_id', 'weapons', 'spells', 'add_spells', 'remove_spells', 'reactions', 'max_hp', 'class_name']
          .filter((key) => args[key] !== undefined);
        if (personal.length > 0) throw new Error(`带 names 批量改时不能给 ${personal.join('、')}：这些是单个人的，分开改（上限统一加减用 max_hp_change）`);
        for (const who of several) applyOne(c, adventure, who);
        return `已更新 ${several.length} 个：\n${several.map((who) => characterBrief(c, requireCharacter(c, who))).join('\n')}`;
      }, { allowPaused: true });
    },
  );

  register(
    'dnd_resource',
    'Track limited resources (spell slots, lay on hands, inspiration, class features, potions) & transferable concentration. '
    + 'set: create/update max (+Δmax adds uses); use: spend (player-declared only); restore: refill; transfer: move Hex/Hunter\'s Mark to new target at 0 slot cost after previous target drops to 0 HP. '
    + 'Reactions are built-in 0/1 (never create a resource). Paused: PC `set` only.',
    {
      action: { type: 'string', enum: ['set', 'use', 'restore', 'transfer'] },
      character: { type: 'string' },
      resource: { type: 'string', description: 'Resource key (required for set/use/restore; optional for transfer).' },
      amount: { type: 'integer', description: 'use/restore amount (default 1 / full refill).' },
      target: { type: 'string', description: 'transfer/targeted feature/single `apply_state` target.' },
      targets: { type: 'array', items: { type: 'string' }, description: 'Multi-target `apply_state`.' },
      apply_state: {
        type: 'string',
        description: 'use/transfer: attach/transfer structured buff/state (e.g. 脆弱诅咒/祝福术/护盾信仰/加速术/狂暴/闪避/妖火/无痕步/朦胧术).',
      },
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
    },
    ['action', 'character'],
    (args, exec) => mutate(exec, (c) => {
      const name = String(args.character ?? '');
      const key = String(args.resource ?? '');
      const action = String(args.action);
      if (action !== 'transfer' && key.trim().length === 0) {
        throw new Error(`dnd_resource ${action} 需要提供 resource 参数`);
      }
      if (/^(反应|reaction)$/i.test(key.trim())) {
        if (action === 'restore') {
          if (!c.active || c.initiative === undefined) throw new Error('反应名额只在战斗中记账，当前不在战斗中');
          assertNoPending(c, '恢复反应名额');
          const ch = requireCharacter(c, name);
          const had = restoreReaction(c, ch.name);
          return had ? `已退回 ${ch.name} 本轮的反应名额（1/1）` : `${ch.name} 本轮的反应本来就是可用状态（1/1）`;
        }
        throw new Error('反应由战斗工具按 0/1 自动记账，在自己下回合开始恢复；不要用 dnd_resource 创建或手动消耗（仅误扣退费时可用 action=restore resource="反应"）。用 dnd_character show 查看');
      }
      if (!c.active && (action !== 'set' || requireCharacter(c, name).kind !== 'pc')) {
        throw new Error('停团时只能用 dnd_resource set 配置 PC 资源；消耗、恢复和专注转移请开团后操作');
      }
      if (action === 'set') {
        const max = int(args.max);
        if (max === undefined) throw new Error('dnd_resource set 需要 max');
        const reset = args.reset === 'short' || args.reset === 'none' ? args.reset : 'long';
        const r = setResource(c, name, key, max, reset, int(args.current));
        return `${requireCharacter(c, name).name}「${key.trim()}」${r.current}/${r.max}`;
      }

      const globalEffects = service.globalEffects();
      const executeConcentrationTransfer = (): string => {
        if (c.initiative !== undefined) assertNoPending(c, '转移专注');
        const ch = requireCharacter(c, name);
        const targetName = str(args.target) ?? strList(args.targets)?.[0];
        if (targetName === undefined) {
          throw new Error('转移专注需要传 target="新目标名"');
        }
        const targetCh = requireCharacter(c, targetName);
        const rawSpell = str(args.apply_state) ?? (!/^(?:专注|concentration|)$/i.test(key.trim()) ? key.trim() : undefined);
        const onOwnTurn = c.initiative !== undefined && c.initiative.order[c.initiative.turn]?.name === ch.name;
        const ts = onOwnTurn ? ensureTurnState(c) : undefined;
        const costKind = (str(args.action_cost) as 'action' | 'bonus' | 'reaction' | 'free' | undefined) ?? 'bonus';
        if (args.ignore_state_mods !== true) assertTurnActionAllowed(ts, ch, costKind);
        const res = transferConcentration(c, ch, targetCh, {
          ...(rawSpell !== undefined ? { spellName: rawSpell } : {}),
          force: args.ignore_state_mods === true,
          globalEffects,
        });
        const warnings: string[] = [];
        if (ts !== undefined && costKind === 'bonus') {
          if (ts.bonusUsed !== undefined) {
            warnings.push(`【动作经济提醒】${ch.name} 本回合此前已使用过附赠动作（${ts.bonusUsed}），每回合通常只有 1 个附赠动作`);
          }
          ts.bonusUsed = `转移${res.spellName}`;
        } else if (ts !== undefined && costKind === 'action') {
          if (ts.actionUsed !== undefined || ts.attacks > 0) {
            warnings.push(`【动作经济提醒】${ch.name} 本回合此前已使用主动作（${ts.actionUsed ?? `已攻击×${ts.attacks}`}）`);
          }
          ts.actionUsed = `转移${res.spellName}`;
        }
        pushLog(c, `${ch.name} 将「${res.spellName}」专注转移至 ${targetCh.name}`);
        const warnSuffix = warnings.length > 0 ? `\n${warnings.join('\n')}` : '';
        return `${ch.name} 消耗附赠动作将「${res.spellName}」免费转移至「${targetCh.name}」（未消耗法术位，剩余 ${res.roundsLeft} 轮）${warnSuffix}${combatLedgerSuffix(c)}`;
      };

      if (action === 'transfer') {
        return executeConcentrationTransfer();
      }

      if (action === 'use') {
        const ch = requireCharacter(c, name);
        if (/^(专注|concentration)$/i.test(key.trim())) {
          if (args.drop_concentration === true) {
            const broken = [...breakConcentration(c, ch.name, '主动解除专注'), ...checkAllAirborneCrashes(c, service.roller, globalEffects)];
            return `${broken.length > 0 ? broken.join('；') : `${ch.name} 当前没有维持中的专注效果`}${combatLedgerSuffix(c)}`;
          }
          if (str(args.target) !== undefined || (strList(args.targets)?.length ?? 0) > 0) {
            return executeConcentrationTransfer();
          }
          throw new Error(`${ch.name} 解除专注请传 drop_concentration=true；若要免费转移「脆弱诅咒/猎人印记」等专注目标，请传 action="transfer" target="新目标名"`);
        }

        const rawApplyStatePre = str(args.apply_state);
        const normApplyStatePre = rawApplyStatePre !== undefined ? normalizeCondition(rawApplyStatePre) : undefined;
        // 防误扣法术位护栏：施法者已在维持同名可转移专注且原目标已倒下/可转移时，阻止重复扣法术位并引导用 action="transfer"
        if (normApplyStatePre !== undefined && args.drop_concentration !== true && isTransferableState(c, normApplyStatePre, globalEffects)) {
          const cs = ch.concentrationState;
          const legacyMarked = concentratingOn(c, ch.name).filter((x) => normalizeCondition(x.state.name) === normApplyStatePre);
          const hasActiveSameConc = (cs !== undefined && normalizeCondition(cs.name) === normApplyStatePre) || legacyMarked.length > 0;
          if (hasActiveSameConc) {
            const liveInCurrentFight = legacyMarked.some((x) =>
              x.owner.hp > 0
              && !x.owner.conditions.includes('死亡')
              && (c.initiative !== undefined ? c.initiative.order.some((e) => e.name === x.owner.name) : roomOf(c, x.owner) === roomOf(c, ch)),
            );
            if (cs?.canTransfer === true || !liveInCurrentFight) {
              const tgtHint = str(args.target) ?? strList(args.targets)?.[0] ?? '新目标名';
              throw new Error(
                `${ch.name} 仍在维持「${normApplyStatePre}」的专注，无需重复消耗「${key.trim()}」；`
                + `请改用 dnd_resource action="transfer" character="${ch.name}" target="${tgtHint}" apply_state="${normApplyStatePre}" 免费转移目标`
                + `（若确需放弃当前专注并消耗法术位重新施放，请传 drop_concentration=true）`,
              );
            }
          }
        }
        const [matchedKey, matchedRes] = requireResource(ch, key);
        const bardTargetNames = strList(args.targets) ?? (str(args.target) !== undefined ? [str(args.target)!] : []);
        const isBardicInspiration = /^(诗人激励|诗人激励骰|激励骰|Bardic Inspiration)$/i.test(matchedKey.trim())
          || normApplyStatePre === '诗人激励';
        // 5e 诗人激励去重自检：扣减次数前校验不可自用、且同一生物同时最多持有一颗诗人激励骰
        if (isBardicInspiration && bardTargetNames.length > 0 && args.ignore_state_mods !== true) {
          for (const tName of bardTargetNames) {
            const tCh = requireCharacter(c, tName);
            if (tCh.name === ch.name) {
              throw new Error(
                `5e 规则「诗人激励」不能给予施放者本人（${ch.name}），未扣减「${matchedKey}」（仍为 ${matchedRes.current}/${matchedRes.max}）；`
                + '请指定其他队友作为 target（若为 14 级逸闻学院等自用特性请传 ignore_state_mods=true）',
              );
            }
            if (hasCondition(tCh, '诗人激励')) {
              const existingSrc = tCh.activeStates?.find((s) => normalizeCondition(s.name) === '诗人激励')?.source;
              throw new Error(
                `${tCh.name} 身上已经持有「诗人激励」${existingSrc ? `（来自 ${existingSrc}）` : ''}，`
                + `5e 规则同一生物最多同时持有一颗诗人激励骰、不可叠加，未扣减 ${ch.name} 的「${matchedKey}」（仍为 ${matchedRes.current}/${matchedRes.max}）。`
                + '请改选其他未持有的队友（如确需以更高面值替换请传 ignore_state_mods=true）',
              );
            }
          }
        }
        if (normApplyStatePre === '护盾术' && args.ignore_state_mods !== true) {
          const shieldTargetNames = strList(args.targets) ?? (str(args.target) !== undefined ? [str(args.target)!] : [ch.name]);
          for (const tName of shieldTargetNames) {
            const tCh = requireCharacter(c, tName);
            if (hasActiveShield(c, tCh)) {
              throw new Error(
                `${tCh.name} 的「护盾术」已在生效中（+5 AC 且免疫魔法飞弹，持续至自己下回合开始），`
                + `无需重复施放，未扣减 ${ch.name} 的「${matchedKey}」（仍为 ${matchedRes.current}/${matchedRes.max}）`,
              );
            }
          }
        }
        let curseTarget: ReturnType<typeof requireCharacter> | undefined;
        if (/^(咒剑诅咒|Hexblade'?s Curse)$/i.test(matchedKey.trim())) {
          const targetArg = str(args.target);
          if (targetArg !== undefined) {
            curseTarget = requireCharacter(c, targetArg);
          } else if (c.initiative !== undefined) {
            const foes = c.initiative.order
              .map((e) => findCharacter(c, e.name))
              .filter((f): f is NonNullable<typeof f> => f !== undefined && !isOut(f) && (ch.kind === 'monster' ? f.kind !== 'monster' : f.kind === 'monster'));
            if (foes.length === 1) curseTarget = foes[0];
            else if (foes.length > 1) {
              throw new Error('场上不止一个敌方目标，使用「咒剑诅咒」请传 target="目标名" 指定诅咒对象');
            }
          }
        }
        const result = useResource(c, ch.name, key, int(args.amount) ?? 1);
        const baseLine = `${ch.name}「${result.key}」${result.before}→${result.resource.current}/${result.resource.max}`;
        const keyTrim = result.key.trim();
        const slotMatch = /([1-9])\s*环/.exec(keyTrim);
        const slotLevel = int(args.slot_level) ?? (slotMatch !== null ? Number(slotMatch[1]) : undefined);
        const rawApplyState = str(args.apply_state);
        const normApplyState = rawApplyState !== undefined ? normalizeCondition(rawApplyState) : undefined;
        const isSacredWeapon = /^(神圣武器|Sacred Weapon)$/i.test(keyTrim) || normApplyState === '神圣武器';
        const isActionSurge = /^(动作如潮|Action Surge)$/i.test(keyTrim);
        const isFightingSpirit = /^(战斗英姿|Fighting Spirit)$/i.test(keyTrim);
        const isRageResource = /^(狂暴|Rage)$/i.test(keyTrim);
        const isHealingPotion = is5r(c) && /治疗药水|医疗药水|生命药水|红药水|potion\s+of\s+healing|healing\s+potion/i.test(keyTrim);
        const is5rSmite = is5r(c) && (/至圣斩|神圣斩击|divine\s*smite|^smite$/i.test(keyTrim)
          || (normApplyState !== undefined && /至圣斩|神圣斩击|divine\s*smite|^smite$/i.test(normApplyState)));
        const isBonusSpellState = normApplyState === '护盾信仰' || normApplyState === '猎人印记' || normApplyState === '脆弱诅咒' || normApplyState === '神恩';

        // 当前行动者回合内自动追踪主动作/附赠动作槽位并提示重复消耗
        const warnings: string[] = [];
        if (args.drop_concentration === true) {
          warnings.push(...breakConcentration(c, ch.name, '主动解除专注'), ...checkAllAirborneCrashes(c, service.roller, globalEffects));
        }
        const onOwnTurn = c.initiative !== undefined && c.initiative.order[c.initiative.turn]?.name === ch.name;
        const ts = onOwnTurn ? ensureTurnState(c) : undefined;
        const explicitCost = str(args.action_cost) as 'action' | 'bonus' | 'reaction' | 'free' | undefined;
        const inferredCost: 'action' | 'bonus' | 'reaction' | 'free' | undefined = explicitCost
          ?? (isActionSurge ? 'free' : undefined)
          ?? (isFightingSpirit || curseTarget !== undefined || isRageResource || normApplyState === '狂暴' || isBonusSpellState || isHealingPotion || is5rSmite || (isBardicInspiration && (bardTargetNames.length > 0 || normApplyState === '诗人激励')) || /^(回气|Second Wind)$/i.test(keyTrim) ? 'bonus' : undefined)
          ?? (isSacredWeapon ? 'action' : undefined);
        const actionCost = inferredCost ?? (slotLevel !== undefined && hasCondition(ch, '迟缓术') ? 'action' : undefined);
        if (args.ignore_state_mods !== true) assertTurnActionAllowed(ts, ch, actionCost);

        if (isActionSurge) {
          if (ts !== undefined) {
            ts.surgeAttacks = (ts.surgeAttacks ?? 0) + ts.attacks;
            delete ts.actionUsed;
            ts.attacks = 0;
          }
          return `${baseLine}；动作如潮生效，本回合获得额外一个主动作（主动作与攻击计数已刷新）${combatLedgerSuffix(c)}`;
        }
        if (ts !== undefined && actionCost === 'action') {
          if (ts.actionUsed !== undefined || ts.attacks > 0) {
            warnings.push(`【动作经济提醒】${ch.name} 本回合此前已使用主动作（${ts.actionUsed ?? `已攻击×${ts.attacks}`}），请核对是否有动作如潮或特殊规则支持`);
          }
          ts.actionUsed = normApplyState ?? keyTrim;
        } else if (ts !== undefined && actionCost === 'bonus') {
          if (ts.bonusUsed !== undefined) {
            warnings.push(`【动作经济提醒】${ch.name} 本回合此前已使用过附赠动作（${ts.bonusUsed}），每回合通常只有 1 个附赠动作`);
          }
          ts.bonusUsed = normApplyState ?? keyTrim;
        }
        if (ts !== undefined && (slotLevel !== undefined || isBonusSpellState)) {
          const spellCost = inferredCost ?? (slotLevel !== undefined ? 'action' : undefined);
          const spellWarn = recordTurnSpellCast(
            ts,
            ch.name,
            normApplyState ?? keyTrim,
            slotLevel ?? 1,
            spellCost,
            { ruleset: rulesetOf(c), spentSlot: slotMatch !== null },
          );
          if (spellWarn !== undefined) warnings.push(spellWarn);
        }
        const warnSuffix = warnings.length > 0 ? `\n${warnings.join('\n')}` : '';

        if (curseTarget !== undefined) {
          setHexbladeCurse(c, ch.name, curseTarget.name);
          const prof = proficiencyBonus(ch.level);
          const killHeal = hexbladeKillHeal(ch);
          return `${baseLine}；已对「${curseTarget.name}」施加咒剑诅咒（攻击该目标天然 19-20 重击、命中伤害自动 +${prof}，请勿在 damage 重复填常数；目标死亡恢复 ${killHeal} HP）${warnSuffix}${combatLedgerSuffix(c)}`;
        }
        if (isFightingSpirit) {
          const gain = int(args.temp_hp) ?? fightingSpiritTempHp(ch);
          const hpChange = grantTempHp(c, ch.name, gain);
          if (c.initiative !== undefined) {
            c.initiative.fightingSpirit = [...new Set([...(c.initiative.fightingSpirit ?? []), ch.name])];
          }
          return `${baseLine}；获得 ${gain} 点临时 HP（当前临时 HP ${hpChange.tempHp}）${c.initiative !== undefined ? '，本回合武器攻击自动具有优势（含精灵精准三骰取高）' : ''}${warnSuffix}${combatLedgerSuffix(c)}`;
        }
        if (isSacredWeapon) {
          const hitBonus = int(args.hit_bonus) ?? Math.max(1, abilityModifier(ch.abilities.cha));
          const rounds = int(args.rounds) ?? 10;
          upsertActiveState(c, ch, { name: '神圣武器', source: ch.name, roundsLeft: rounds, hitBonus });
          return `${baseLine}；已激活「神圣武器」（持续 ${rounds} 轮，攻击检定自动 +${hitBonus}）${warnSuffix}${combatLedgerSuffix(c)}`;
        }

        const poolDef = resolveEffectDef(normApplyState ?? keyTrim, c.customEffects, globalEffects);
        if (poolDef?.healMod?.poolFormula !== undefined && (normApplyState === undefined || normApplyState === poolDef.name)) {
          const pool = evalIntFormula(poolDef.healMod.poolFormula, buildFormulaContext(ch, slotLevel !== undefined ? { slotLevel } : {}));
          const capHint = poolDef.healMod.capAtHalfMaxHp
            ? `；接下来请用 dnd_apply caster="${ch.name}" preserve_life=true targets=[...] 分配治疗，每名目标最多恢复至有效生命上限的一半`
            : '';
          return `${baseLine}；「${poolDef.name}」治疗池共 ${pool} 点 HP${capHint}${warnSuffix}${combatLedgerSuffix(c)}`;
        }

        const effectiveApplyState = normApplyState ?? (isRageResource ? '狂暴' : (isBardicInspiration && bardTargetNames.length > 0 ? '诗人激励' : undefined));
        const casterSpellHints = c.initiative !== undefined && ch.kind !== 'monster' && slotLevel !== undefined
          ? hostileSpellcasterHints(c, ch, { kind: 'spell', ...(effectiveApplyState !== undefined ? { spellName: effectiveApplyState } : {}) })
          : [];
        const casterHintSuffix = casterSpellHints.length > 0 ? `\n${casterSpellHints.join('\n')}` : '';

        if (effectiveApplyState !== undefined && effectiveApplyState.length > 0) {
          const effectDef = resolveEffectDef(effectiveApplyState, c.customEffects, globalEffects);
          const isConc = typeof args.concentration === 'boolean'
            ? args.concentration
            : isDefaultConcentrationState(c, effectiveApplyState, globalEffects);
          const targetNames = strList(args.targets) ?? (str(args.target) !== undefined ? [str(args.target)!] : [ch.name]);
          const targetChars = targetNames.map((n) => requireCharacter(c, n));
          const explicitRounds = int(args.rounds);
          // 兼容修正：脆弱诅咒/猎人印记标准最短为 1 小时（600 轮，3-4 环 4800 轮），若模型惯性填了 1 分钟的 rounds=10，自动修正为法术真实持续轮数
          const autoSpellRounds = defaultStateRounds(effectiveApplyState, slotLevel, c, globalEffects);
          const rounds = explicitRounds !== undefined && !(explicitRounds === 10 && (effectiveApplyState === '脆弱诅咒' || effectiveApplyState === '猎人印记'))
            ? explicitRounds
            : (isConc || effectDef?.defaultRounds !== undefined || effectiveApplyState === '狂暴' || effectiveApplyState === '诗人激励'
              ? autoSpellRounds
              : (effectiveApplyState === '闪避' || effectiveApplyState === '护盾术' || effectiveApplyState === '吸收元素' ? 1 : undefined));
          const expires = effectiveApplyState === '闪避' || effectiveApplyState === '护盾术' || effectiveApplyState === '吸收元素'
            ? 'start_of_source_turn' as const
            : undefined;
          const hitBonus = int(args.hit_bonus);
          const acBonus = int(args.ac_bonus);
          const saveDc = int(args.save_dc) ?? (effectDef?.aura?.hazard !== undefined || effectDef?.ongoing?.repeatSave !== undefined
            ? inferSpellSaveDc(ch) : undefined);
          const ongoing = prepareOngoingEffect(effectDef, saveDc);

          if (c.initiative !== undefined && ch.kind === 'monster' && slotLevel !== undefined && args.drop_concentration !== true) {
            const spellReactors = eligibleSpellReactors(c, ch, { spellName: effectiveApplyState });
            if (spellReactors.length > 0) {
              const id = rollId(c, exec);
              const p: PendingSpell = {
                kind: 'spell',
                seq: id,
                at: Date.now(),
                attacker: ch.name,
                target: targetChars[0]?.name ?? ch.name,
                reactors: spellReactors,
                declined: [],
                claimed: [],
                used: [],
                spellName: effectiveApplyState,
                spellLevel: slotLevel,
                ...(slotMatch !== null ? { casterSpentSlot: { key: result.key, amount: int(args.amount) ?? 1 } } : {}),
                effect: {
                  kind: 'state',
                  stateName: effectiveApplyState,
                  targets: targetChars.map((x) => x.name),
                  concentration: isConc,
                  ...(rounds !== undefined ? { rounds } : {}),
                  ...(expires !== undefined ? { expires } : {}),
                  ...(hitBonus !== undefined ? { hitBonus } : {}),
                  ...(acBonus !== undefined ? { acBonus } : {}),
                  ...(slotLevel !== undefined ? { slotLevel } : {}),
                  ...(saveDc !== undefined ? { saveDc } : {}),
                  ...(ongoing !== undefined ? { ongoing, conditions: effectDef?.ongoing?.conditions ?? [effectiveApplyState] } : {}),
                  ...(warnings.length > 0 ? { warnings } : {}),
                },
              };
              requireInitiative(c).pending = p;
              deps.onPendingAttack?.(recordOf(exec));
              return `${baseLine}${warnSuffix}\n${ch.name} 正在施放「${effectiveApplyState}」（还没生效） #R${id}\n${holdNotice(p)}\n${SECRET_NOTE}`;
            }
          }

          const broken = isConc
            ? [...breakConcentration(c, ch.name, `改换专注为「${effectiveApplyState}」`), ...checkAllAirborneCrashes(c, service.roller, globalEffects)]
            : [];
          for (const tCh of targetChars) {
            if (effectiveApplyState === '护盾术') {
              activateShield(c, tCh);
              if (c.initiative !== undefined && tCh.name === ch.name && canReact(ch) && reactionBlocked(c, ch.name) === undefined) {
                spendReaction(c, ch.name);
              }
              continue;
            }
            const options = {
              source: ch.name,
              concentration: isConc, roundsLeft: rounds, expires, hitBonus, acBonus, slotLevel, saveDc,
            };
            if (ongoing !== undefined) {
              const result = applyEffectConditions(c, tCh, effectDef?.ongoing?.conditions ?? [effectiveApplyState], {
                ...options, ongoing, replaceConcentration: false, globalEffects, roller: service.roller,
              });
              if (result.immune.length > 0) broken.push(`${tCh.name} 免疫「${result.immune.join('、')}」`);
            } else {
              const up = upsertActiveState(c, tCh, { name: effectiveApplyState, ...options }, { replaceConcentration: false, globalEffects });
              broken.push(...up.broken);
              if (up.immune) broken.push(`${tCh.name} 免疫「${effectiveApplyState}」`);
            }
          }
          broken.push(...checkAllAirborneCrashes(c, service.roller, globalEffects));
          const metaDesc = [
            isConc ? '需专注' : '',
            rounds !== undefined ? `持续${rounds}轮` : '',
            slotLevel !== undefined && effectDef?.aura?.hazard !== undefined ? `${slotLevel}环施放·DC${saveDc}` : '',
            hitBonus !== undefined ? `命中${hitBonus >= 0 ? '+' : ''}${hitBonus}` : '',
            acBonus !== undefined ? `AC${acBonus >= 0 ? '+' : ''}${acBonus}` : (effectiveApplyState === '护盾信仰' || effectiveApplyState === '加速术' ? 'AC+2' : ''),
          ].filter(Boolean).join('，');
          const brokenSuffix = broken.length > 0 ? `；${broken.join('；')}` : '';
          return `${baseLine}；已对「${targetChars.map((x) => x.name).join('、')}」挂载状态「${effectiveApplyState}」${metaDesc ? `（${metaDesc}）` : ''}${brokenSuffix}${warnSuffix}${casterHintSuffix}${combatLedgerSuffix(c)}`;
        }

        if (c.initiative !== undefined && /^(时间变幻|迷雾逃生|炼狱叱喝|直觉闪避|风暴之怒|偏转飞弹)$/i.test(keyTrim)) {
          if (canReact(ch) && reactionBlocked(c, ch.name) === undefined) {
            spendReaction(c, ch.name);
            return `${baseLine}；已同步记下本轮反应已消耗（0/1）${warnSuffix}${casterHintSuffix}${combatLedgerSuffix(c)}`;
          }
        }
        if (isHealingPotion) {
          return `${baseLine}（5R 治疗药水消耗附赠动作）${warnSuffix}${casterHintSuffix}${combatLedgerSuffix(c)}`;
        }
        return `${baseLine}${warnSuffix}${casterHintSuffix}${combatLedgerSuffix(c)}`;
      }
      const result = restoreResource(c, name, key, int(args.amount));
      return `${requireCharacter(c, name).name}「${result.key}」${result.before}→${result.resource.current}/${result.resource.max}`;
    }, { allowPaused: true }),
  );

  register(
    'dnd_rest',
    'Short or long rest for the party (or the listed characters). short: refills short-rest resources; spend hit dice '
    + 'with `hit_dice` ({"卡厄斯": 1}), the tool rolls and heals. long: full HP, all resources, half the hit dice back. '
    + 'Not during combat.',
    {
      kind: { type: 'string', enum: ['short', 'long'] },
      characters: { type: 'array', items: { type: 'string' }, description: 'Omit for everyone in the party.' },
      hit_dice: { type: 'object', additionalProperties: { type: 'integer' }, description: 'short rest: character → dice to spend.' },
    },
    ['kind'],
    (args, exec) => mutate(exec, (c, adventure) => {
      const unknownKeys = Object.keys(args).filter((k) => !['kind', 'characters', 'hit_dice'].includes(k));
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
      const results = rest(c, rawKind, strList(args.characters), spend, service.roller);
      const clockRes = advanceClocksOnRest(c, rawKind);
      const flagLines = applyClockFlags(c, adventure, clockRes.setFlags);
      const body = `${rawKind === 'long' ? '长休' : '短休'}完成：\n${results.map((r) => `${r.name}：${r.lines.join('，') || '无变化'}`).join('\n')}`;
      const clockSection = [...clockRes.lines, ...flagLines];
      return clockSection.length > 0 ? `${body}\n${clockSection.join('\n')}` : body;
    }),
  );
}
