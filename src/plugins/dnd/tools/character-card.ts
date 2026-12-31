/** 角色卡字段解析、完整卡片和更新摘要。 */
import { rollExpression } from '../../../dnd/dice.ts';
import {
  type Campaign, type Character, type ReactionDef, REACTION_TIMINGS, WEAPON_MASTERY_LABELS, armorClass, attackModifier,
  companionStatusTag, delegationTag, hasActiveShield, initBonusOf, isAbsent, isBloodied, inInitiative, isSurprised,
  isRangedWeapon, isTwoHandedWeapon, parseWeaponMastery, resourceTag, roomOf, weaponAttackModifier, type Weapon,
  weaponDamage,
} from '../../../dnd/campaign.ts';
import {
  ABILITIES, ABILITY_NAMES, type Ability, type Skill, SKILLS, parseAbility, parseSkill, skillLabel,
} from '../../../dnd/rules.ts';
import { effectiveSizeOf, effectiveSpanOf, sizeLabel } from '../../../dnd/size.ts';
import { ACTION_KINDS, ENTRY_KINDS, type SpellInput, cardResources, spellLine } from '../../../dnd/spell-links.ts';
import { effectiveMaxHp, externalConcentrationTags, formatCharacterStates } from '../../../dnd/conditions.ts';
import { canReact } from '../../../dnd/battlefield.ts';
import { str, int } from './shared.ts';

export { ACTION_KINDS, ENTRY_KINDS, REACTION_TIMINGS };

export function parseReactions(value: unknown): ReactionDef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((raw) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const name = str(o.name);
    if (!name) throw new Error('reactions 每一项要有 name');
    const def: ReactionDef = { name };
    const when = REACTION_TIMINGS.find((key) => key === o.when);
    if (when) def.when = when;
    const resource = str(o.resource);
    if (resource) def.resource = resource;
    for (const key of ['cost', 'range'] as const) {
      const n = o[key];
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) def[key] = Math.trunc(n);
    }
    if (o.counter === true) def.counter = true;
    if (o.enter === true) def.enter = true;
    return def;
  });
}

function weaponTags(w: Weapon): string {
  const tags = [
    w.magic ? `+${w.magic} 魔法` : '',
    w.proficient === false ? '不熟练' : '',
    isRangedWeapon(w) ? '远程' : '',
    isTwoHandedWeapon(w) ? '双手持' : '',
    w.mastery !== undefined ? `精通:${WEAPON_MASTERY_LABELS[w.mastery]}` : '',
  ].filter(Boolean);
  return tags.length > 0 ? `［${tags.join('，')}］` : '';
}

function identity(ch: Character, who: (openid: string) => string): string {
  const owner = ch.player ? `〈${ch.player}${ch.playerId ? ' ' + who(ch.playerId) : ''}〉` : '';
  const kind = { pc: 'PC', npc: 'NPC', monster: '怪物' }[ch.kind];
  return `${ch.name}${owner}｜${kind}${ch.className ? ' ' + ch.className : ''} ${ch.level} 级`;
}

function movementStats(ch: Character, showSize: boolean): string {
  const size = effectiveSizeOf(ch);
  return [
    ch.speed !== undefined ? `  速度 ${ch.speed}` : '',
    ch.flySpeed !== undefined ? `  飞行 ${ch.flySpeed}${ch.hover ? '(悬浮)' : ''}` : '',
    showSize || size !== 'medium' ? `  体型 ${sizeLabel(size, effectiveSpanOf(ch))}` : '',
    ch.reach !== undefined && ch.reach > 5 ? `  触及 ${ch.reach}尺` : '',
  ].join('');
}

function initiativeLine(ch: Character, fixed: boolean): string {
  const bonus = initBonusOf(ch);
  const note = fixed ? '角色卡总加值，开战时不要重复添加' : '敏捷；备注中的额外被动不会自动计入';
  return `固定先攻 ${bonus >= 0 ? '+' : ''}${bonus}（${note}）`;
}

function abilityLine(ch: Character): string {
  return ABILITIES.map((a) => `${ABILITY_NAMES[a]}${ch.abilities[a]}`).join(' ');
}

/** 整卡省略空列表，更新摘要则需明确标出被清空的项。 */
function combatDetails(ch: Character, fields?: Record<string, unknown>): string[] {
  const lines: string[] = [];
  function list(key: string, label: string, values: string[] = []) {
    if (fields ? fields[key] !== undefined : values.length) lines.push(`${label}：${values.join('、') || '无'}`);
  }
  list('skills', '熟练技能', ch.skills.map(skillLabel));
  list('expertise', '专精', ch.expertise?.map(skillLabel));
  list('saves', '熟练豁免', ch.saves.map((a) => ABILITY_NAMES[a]));
  const showAttack = fields
    ? fields.attack_bonus !== undefined || fields.damage !== undefined
    : ch.attackBonus !== undefined || ch.damage !== undefined;
  if (showAttack) lines.push(`攻击 +${attackModifier(ch)} 伤害 ${ch.damage ?? '?'}`);
  if (!fields || fields.weapons !== undefined) {
    for (const w of ch.weapons ?? []) {
      const hit = weaponAttackModifier(ch, w);
      const riders = w.riders?.map((r) => `${r.damage} ${r.damageType}`).join(' + ');
      lines.push(`武器 ${w.name}${weaponTags(w)}：命中 ${hit >= 0 ? '+' : ''}${hit}，伤害 ${weaponDamage(ch, w)}`
        + (riders ? ` + 附伤[${riders}]` : '') + (w.notes ? `（${w.notes}）` : ''));
    }
    if (fields && !ch.weapons?.length) lines.push('武器：无');
  }
  list('reactions', '反应', ch.reactions?.map((r) => r.name));
  if (fields ? ['spells', 'add_spells', 'remove_spells'].some((k) => fields[k] !== undefined) : ch.spells?.length) {
    lines.push(ch.spells?.length ? spellLine(ch.spells) : '法术：无');
  }
  return lines;
}

/** who 把角色卡上绑定的 openid 换成给模型看的成员编号。 */
export function sheet(ch: Character, who: (openid: string) => string = (id) => id, campaign?: Campaign): string {
  const effMax = effectiveMaxHp(ch, campaign);
  const tags = [delegationTag(ch), companionStatusTag(ch), isAbsent(ch) && '暂离队伍'].filter(Boolean);
  const hp = `HP ${ch.hp}/${ch.maxHp}` + (effMax < ch.maxHp ? `（力竭有效上限 ${effMax}）` : '')
    + (isBloodied(ch, campaign) ? ' [重伤（Bloodied）]' : '') + (ch.tempHp > 0 ? ` +${ch.tempHp}` : '');
  const shield = hasActiveShield(campaign, ch) ? `（基础 ${ch.ac}；护盾术 +5，到自己下回合开始）` : '';
  const lines = [
    identity(ch, who) + tags.map((tag) => `［${tag}］`).join(''),
    `${hp}  AC ${armorClass(campaign, ch)}${shield}${movementStats(ch, ch.size !== undefined)}`,
    abilityLine(ch), initiativeLine(ch, ch.initBonus !== undefined), ...combatDetails(ch),
  ];
  const openHooks = ch.hooks?.filter((h) => h.closed !== true).length;
  if (openHooks) lines.push(`背景钩子 ${openHooks} 条（dnd_hook list）`);
  const states = campaign ? formatCharacterStates(campaign, ch) : ch.conditions.join('、') || '无';
  if (states !== '无') lines.push(`状态：${states}`);
  if (ch.deathSaves) lines.push(`死亡豁免：成功 ${ch.deathSaves.successes}/3 失败 ${ch.deathSaves.failures}/3`);
  const entries = cardResources(Object.entries(ch.resources ?? {}));
  const reset = { short: '短休回满', long: '长休回满', none: '不回复' };
  const resources = entries.map(([k, r]) => `${k} ${r.current}/${r.max}（${reset[r.reset]}）`);
  if (campaign?.initiative && inInitiative(campaign, ch.name)) {
    const spent = campaign.initiative.reacted?.includes(ch.name) || !canReact(ch) || isSurprised(campaign, ch.name);
    resources.push(`反应 ${spent ? 0 : 1}/1（自己下回合开始恢复）`);
  }
  if (ch.hitDie !== undefined && !entries.some(([key]) => key.startsWith('生命骰'))) resources.push(`生命骰 ${ch.hitDie} ${ch.level - (ch.hitDiceUsed ?? 0)}/${ch.level}`);
  if (resources.length) lines.push(`资源：${resources.join('、')}`);
  if (ch.inventory?.length || ch.gp !== undefined) lines.push(`物品：${ch.inventory?.join('、') || '无'}${ch.gp !== undefined ? `；${ch.gp} gp` : ''}`);
  if (ch.traits?.length) lines.push(`特性：${ch.traits.join('、')}`);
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
  const changed = (...keys: string[]) => keys.some((key) => args[key] !== undefined);
  if (changed('kind', 'player', 'player_id', 'class_name', 'level')) lines.push(`身份：${identity(ch, who)}`);
  if (changed('ac', 'speed', 'fly_speed', 'hover', 'size', 'footprint', 'reach')) {
    lines.push(`AC ${armorClass(c, ch)}${movementStats(ch, changed('size', 'footprint'))}`);
  }
  if (changed('init_bonus')) lines.push(initiativeLine(ch, true));
  if (changed(...ABILITIES)) lines.push(abilityLine(ch));
  lines.push(...combatDetails(ch, args));
  if (args.traits !== undefined) {
    lines.push(`特性：${(ch.traits ?? []).join('、') || '无'}`);
  }
  if (args.condition_immunities !== undefined) {
    lines.push(`状态免疫：${(ch.conditionImmunities ?? []).join('、') || '无'}`);
  }
  if (args.hit_die !== undefined && ch.hitDie !== undefined) {
    lines.push(`生命骰：${ch.hitDie} ${ch.level - (ch.hitDiceUsed ?? 0)}/${ch.level}`);
  }
  const { addItems = [], removeItems = [], gpDelta = 0 } = options;
  const parts: string[] = [];
  if (addItems.length) parts.push(`+${addItems.join('、')}`);
  if (removeItems.length) parts.push(`-${removeItems.join('、')}`);
  if (gpDelta !== 0) parts.push(`金币 ${gpDelta > 0 ? '+' : ''}${gpDelta}（现有 ${ch.gp ?? 0} gp）`);
  if (parts.length) lines.push(`物品/金币变更：${parts.join('；')}`);
  if (args.room !== undefined && ch.room !== undefined) lines.push(`位置：${ch.room}`);
  if (args.companion_status !== undefined) lines.push(`随行状态：${companionStatusTag(ch) ?? '随行'}`);
  if (options.notesDiff?.length) {
    lines.push(...options.notesDiff);
  } else if (args.notes !== undefined) {
    const notes = ch.notes ?? '';
    const len = notes.length;
    const preview = len > 120 ? `${notes.slice(0, 120)}…` : notes;
    lines.push(`备注已更新（共 ${len} 字）：${preview || '（空）'}`);
  }
  return lines.join('\n');
}

export function parseSkills(values: string[] | undefined): Skill[] | undefined {
  return values?.map((v) => {
    const skill = parseSkill(v);
    if (skill === undefined) throw new Error(`未知技能: ${v}。可用：${Object.values(SKILLS).map((s) => s.name).join('、')}`);
    return skill;
  });
}

export function parseSpellInputs(value: unknown, field: string): SpellInput[] {
  if (!Array.isArray(value)) throw new Error(`${field} 要是数组，如 [{name:"魔能爆", level:0}] 或 [{name:"战斗英姿", kind:"feature", action:"bonus"}]`);
  return value.map((raw, i) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const name = str(o.name);
    if (!name) throw new Error(`${field}[${i}] 缺 name`);
    const label = `${field}[${i}]「${name}」`;
    const choice = <T extends string>(key: string, values: readonly T[]) => {
      const raw = o[key];
      if (typeof raw !== 'string') return;
      const text = raw.trim();
      const found = values.find((v) => v === text);
      if (!found) throw new Error(`${label}的 ${key} 只能是 ${values.join(' / ')}`);
      return found;
    };
    const kind = choice('kind', ENTRY_KINDS);
    const level = o.level === undefined && (kind === 'feature' || kind === 'item') ? 0 : o.level;
    if (typeof level !== 'number' || !Number.isInteger(level) || level < 0 || level > 9) {
      throw new Error(`${label}的 level 要是 0-9（戏法填 0；职业/物品能力可省略）`);
    }
    const action = choice('action', ACTION_KINDS);
    const cost = typeof o.cost === 'number' && Number.isInteger(o.cost) && o.cost > 0 ? o.cost : undefined;
    return { name, level, kind, action, resource: str(o.resource), cost, summary: str(o.summary), en: str(o.en) };
  });
}

export function parseWeapons(value: unknown): Weapon[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((raw) => {
    const w = raw as Record<string, unknown>;
    const name = str(w.name);
    const damage = str(w.damage);
    if (name === undefined || damage === undefined) throw new Error('武器需要 name 和 damage');
    rollExpression(damage, () => 1); // 只校验表达式，不消耗随机骰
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
        rollExpression(rDmg, () => 1);
        return { damage: rDmg, damageType: rType };
      });
      if (riders.length > 0) weapon.riders = riders;
    }
    return weapon;
  });
}

export function parseAbilities(values: string[] | undefined): Ability[] | undefined {
  return values?.map((v) => {
    const ability = parseAbility(v);
    if (ability === undefined) throw new Error(`未知属性: ${v}`);
    return ability;
  });
}
