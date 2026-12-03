import { armorClass, delegationTag, fightRooms, initBonusOf, is5r, isAbsent, reactionBlocked, roomOf, weaponAttackModifier, weaponDamage, type Campaign, type Character } from './campaign.ts';
import { canReact } from './battlefield.ts';
import { SIZE_NAMES, effectiveSizeOf, effectiveSpanOf } from './size.ts';

/** 单个参战我方角色（PC / 同伴 NPC）的战斗机械卡，供开战快照与中途 dnd_initiative join 共用。 */
export function combatParticipantCard(campaign: Campaign, ch: Character) {
  const initiative = campaign.initiative?.order.find((entry) => entry.name === ch.name);
  const weapons = ch.weapons?.map((weapon) => ({
    ...weapon, baseAttackModifier: weaponAttackModifier(ch, weapon), baseDamage: weaponDamage(ch, weapon),
  }));
  const effSize = effectiveSizeOf(ch);
  const effSpan = effectiveSpanOf(ch);
  const resourceKeys = Object.entries(ch.resources ?? {})
    .filter(([k, r]) => r.max > 0 && !k.startsWith('生命骰'))
    .map(([k]) => k);
  const delTag = delegationTag(ch);
  return {
    name: ch.name, kind: ch.kind, player: ch.player, ...(delTag !== undefined ? { delegated: delTag } : {}), className: ch.className, level: ch.level,
    participating: true,
    ...(effSize !== 'medium' || ch.size !== undefined ? { size: SIZE_NAMES[effSize], span: effSpan } : {}),
    ...(ch.reach !== undefined ? { reach: ch.reach } : {}),
    abilities: ch.abilities, skills: ch.skills, expertise: ch.expertise, saves: ch.saves,
    ac: armorClass(campaign, ch), baseAc: ch.ac, hp: ch.hp, maxHp: ch.maxHp, tempHp: ch.tempHp, speed: ch.speed ?? 30,
    ...(ch.flySpeed !== undefined ? { flySpeed: ch.flySpeed } : {}),
    ...(ch.hover === true ? { hover: true } : {}),
    reaction: { current: reactionBlocked(campaign, ch.name) === undefined && canReact(ch) ? 1 : 0, max: 1, reset: '本人下回合开始' },
    initiative: { fixed: initBonusOf(ch), source: ch.initBonus === undefined ? '敏捷调整值' : 'init_bonus 固定总加值', rolled: initiative?.init },
    attackBonus: ch.attackBonus, damage: ch.damage, weapons,
    traits: ch.traits, reactions: ch.reactions,
    spells: ch.spells?.map(({ name, level, kind, action, resource, cost, summary }) => ({
      name, level,
      ...(kind !== undefined ? { kind } : {}),
      ...(action !== undefined ? { action } : {}),
      ...(resource !== undefined ? { resource } : {}),
      ...(cost !== undefined ? { cost } : {}),
      ...(summary !== undefined ? { summary } : {}),
    })),
    ...(resourceKeys.length > 0 ? { resourceKeys } : {}),
    conditions: ch.conditions,
    ...(ch.activeStates !== undefined ? { activeStates: ch.activeStates } : {}),
    ...(ch.concentrationState !== undefined ? { concentrationState: ch.concentrationState } : {}),
    deathSaves: ch.deathSaves, notes: ch.notes,
    room: ch.room,
  };
}

/** 参战者携带完整机械卡；未参战者只带精简摘要，避免把全队背包与长篇背景故事塞进战斗上下文。 */
export function combatPartyContext(campaign: Campaign): string {
  const activeRooms = fightRooms(campaign);
  const cards = campaign.characters.filter((ch) => ch.kind !== 'monster' && !isAbsent(ch)).map((ch) => {
    const initiative = campaign.initiative?.order.find((entry) => entry.name === ch.name);
    const chRoom = roomOf(campaign, ch);
    const delTag = delegationTag(ch);
    if (initiative === undefined && activeRooms.size > 0 && (chRoom === undefined || !activeRooms.has(chRoom))) {
      return {
        name: ch.name, kind: ch.kind, player: ch.player, ...(delTag !== undefined ? { delegated: delTag } : {}), className: ch.className, level: ch.level,
        participating: false, hp: ch.hp, maxHp: ch.maxHp, conditions: ch.conditions, room: chRoom,
      };
    }
    if (initiative === undefined) {
      const weapons = ch.weapons?.map((weapon) => ({
        ...weapon, baseAttackModifier: weaponAttackModifier(ch, weapon), baseDamage: weaponDamage(ch, weapon),
      }));
      return {
        name: ch.name, kind: ch.kind, player: ch.player, ...(delTag !== undefined ? { delegated: delTag } : {}), className: ch.className, level: ch.level,
        participating: false,
        abilities: ch.abilities, saves: ch.saves,
        ac: armorClass(campaign, ch), baseAc: ch.ac, hp: ch.hp, maxHp: ch.maxHp, tempHp: ch.tempHp, speed: ch.speed ?? 30,
        initiative: { fixed: initBonusOf(ch), source: ch.initBonus === undefined ? '敏捷调整值' : 'init_bonus 固定总加值', rolled: undefined },
        attackBonus: ch.attackBonus, damage: ch.damage, weapons,
        traits: ch.traits, reactions: ch.reactions, conditions: ch.conditions, room: ch.room,
      };
    }
    return combatParticipantCard(campaign, ch);
  });
  const customNames = Object.keys(campaign.customEffects ?? {});
  const rules5rNote = is5r(campaign)
    ? ['【本团规则版本：D&D 5R（2024）】武器精通 8 词条（Weapon.mastery）、5R 线性力竭（-2×级全 d20 / -5×级速度 / 无 4 级半血与 5 级归 0）、受惊先攻劣势/隐形先攻优势、5R 巨武器 1/2 算 3、5R 擒抱攻击非擒抱源劣势、5R 神恩非专注、5R 治疗药水附赠动作、5R 至圣斩附赠动作与每回合 1 法术位软警告、5R 法术反制体质豁免并退还法术位、重伤（Bloodied）标示均已由工具自动结算。']
    : [];
  return [
    '【角色能力与被动 · 开战时快照】',
    ...rules5rNote,
    '下列基础命中、伤害和固定先攻只按结构化字段计算；备注里的职业被动、专长与临时效果不会被程序自动识别（已由工具自动结算的包括：14种PHB状态与力竭、巨武器战斗、箭术、精灵精准、战地施法者、不死坚韧、守护灵光、灵体卫士、脆弱诅咒、猎人印记、神恩、变巨术、狂暴、巨兽杀手/偷袭/精通至圣斩/祝福打击/神圣狂怒/凶蛮攻击/精通重击/集群战术/血腥狂乱、防护毒素、生命门徒/神佑医者/保全生命、武器 riders 及 dnd_rule 扩展规则；上述自动项切勿手掷或重复填进 damage）。',
    ...(customNames.length > 0 ? [`本团已登记扩展规则（可用 dnd_rule show 查看详情）：${customNames.join('、')}`] : []),
    'participating=false 的角色未参战，不进入反应与借机名单；若中途入战须先 dnd_initiative join（返回结果会自动附上新参战我方的完整能力卡）。',
    '核对参战者的 notes、traits、reactions、resourceKeys 和本桌约定；先攻已掷出的 rolled 与最新先攻表为准，不重掷。',
    '固定总先攻可用 dnd_character update init_bonus 持久保存；灵敏之赐等临时骰只在开战/中途入战时传 bonus，不写成固定值，也不重复添加已包含的加值。',
    '生效时间、专注、目标和玩家预先声明的条件必须核对；知道某项能力不代表玩家授权消耗资源。背包杂物与资源实时余量已省略（resourceKeys 仅列可用战斗资源名，团况仅标已消耗项，扣减由工具自动校验余额），需核对装备/消耗品或精确余量用 dnd_character show；HP、资源、位置等后续变化以最新团况和工具为准。',
    JSON.stringify(cards),
  ].join('\n');
}
