/** 战场通用查询和日志。仅从战役入口借类型，供移动、伤害和反应结算直接调用。 */
import type { BattleCell, Campaign, Character, InitiativeState, ReactionDef, ReactionWindow, ReactorOption, Weapon } from './campaign.ts';
import { effectiveMaxHp, hasCondition, isIncapacitated, stateAcBonus } from './conditions.ts';
import type { CustomEffectDef } from './custom-effects.ts';
import { abilityModifier, is5r, proficiencyBonus, type Ability, type Skill } from './rules.ts';

const MAX_LOG = 30;
const MAX_COMBAT_LEDGER = 200;

export function pushCombatLedger(c: Campaign, text: string, seq?: number): void {
  if (c.initiative === undefined) return;
  const ledger = (c.initiative.ledger ??= []);
  ledger.push({ round: c.initiative.round, ...(seq !== undefined ? { seq } : {}), text });
  if (ledger.length > MAX_COMBAT_LEDGER) ledger.splice(0, ledger.length - MAX_COMBAT_LEDGER);
}

export function pushLog(c: Campaign, line: string): void {
  c.log.push(line);
  if (c.log.length > MAX_LOG) c.log.splice(0, c.log.length - MAX_LOG);
  pushCombatLedger(c, line);
}

export function findCharacter(c: Campaign, name: string): Character | undefined {
  const q = name.trim();
  const lower = q.toLowerCase();
  if (lower.length === 0) return undefined;
  const exact = c.characters.find((ch) => ch.name === q)
    ?? c.characters.find((ch) => ch.player === q && ch.kind === 'pc')
    ?? c.characters.find((ch) => ch.name.toLowerCase() === lower || ch.player?.trim().toLowerCase() === lower);
  if (exact !== undefined) return exact;
  // 「刻德温」能找到「刻德温 Kodwin」：按空格拆出的名字片段匹配，唯一命中才算
  const partial = c.characters.filter((ch) => ch.name.toLowerCase().split(/\s+/).includes(lower));
  return partial.length === 1 ? partial[0] : undefined;
}

export function requireCharacter(c: Campaign, name: string): Character {
  const found = findCharacter(c, name);
  if (found === undefined) {
    const names = c.characters.map((ch) => ch.name).join('、') || '（还没有角色）';
    throw new Error(`找不到角色「${name}」。现有：${names}`);
  }
  return found;
}

export function isOut(ch: Character): boolean {
  return ch.conditions.includes('死亡');
}

export function isAbsent(ch: Character): boolean {
  return ch.kind === 'pc' && ch.absent === true;
}

export function isDmDelegated(ch: Character): boolean {
  return ch.kind === 'pc' && ch.delegated?.mode === 'dm';
}

/** 该 PC 当前是否处于任意托管状态（托管给其他玩家或托管给 DM） */
export function isDelegated(ch: Character): boolean {
  return ch.kind === 'pc' && ch.delegated !== undefined;
}

export function effectiveControllerId(ch: Character): string | undefined {
  if (ch.kind !== 'pc' || isDmDelegated(ch)) return undefined;
  if (ch.delegated?.mode === 'player' && ch.delegated.playerId !== undefined) return ch.delegated.playerId;
  return ch.playerId;
}

/** 该角色此刻是否允许由指定 openid 操作：原绑定玩家本人与受托托管玩家都认 */
export function isControlledBy(ch: Character, senderId: string | undefined): boolean {
  if (ch.kind !== 'pc' || senderId === undefined) return false;
  return ch.playerId === senderId || (ch.delegated?.mode === 'player' && ch.delegated.playerId === senderId);
}

/** 角色所在房间：暂离队伍的 PC 不在任何房间；怪物看自己的 room；PC/NPC 没单独移动过时跟着队伍主位置 */
export function roomOf(c: Campaign, ch: Character): string | undefined {
  if (isAbsent(ch)) return undefined;
  return ch.kind === 'monster' ? ch.room : (ch.room ?? c.currentRoom);
}

/** 换房后旧坐标自动失效。 */
export function cellOf(c: Campaign, ch: Character): BattleCell | undefined {
  const cell = c.initiative?.positions?.[ch.name];
  return cell !== undefined && cell.room === roomOf(c, ch) ? cell : undefined;
}

/** 已在先攻表里的角色名 */
export function inInitiative(c: Campaign, name: string): boolean {
  return c.initiative?.order.some((e) => e.name === name) ?? false;
}

export function requireInitiative(c: Campaign): InitiativeState {
  if (c.initiative === undefined) throw new Error('当前不在战斗中，先用 dnd_initiative start');
  return c.initiative;
}

/** 5R 重伤判定：0 < hp <= floor(effMax / 2)；5e 恒返回 false */
export function isBloodied(ch: Character, c?: Campaign): boolean {
  return is5r(c) && ch.hp > 0 && !isOut(ch) && ch.hp <= Math.floor(effectiveMaxHp(ch, c) / 2);
}

/** 怪物伤势的口头描述：DM 只说这个，不报 HP 数字 */
export function woundLabel(ch: Character, c?: Campaign): string {
  if (isOut(ch)) return '死了';
  if (ch.hp === 0) return '倒下';
  if (is5r(c)) {
    const effMax = effectiveMaxHp(ch, c);
    if (ch.hp >= effMax) return '毫发无伤';
    if (ch.hp > Math.floor(effMax / 2)) return '受了点伤';
    if (ch.hp / effMax > 0.25) return '重伤（Bloodied）';
    return '摇摇欲坠（重伤/Bloodied）';
  }
  const ratio = ch.hp / ch.maxHp;
  if (ratio >= 1) return '毫发无伤';
  if (ratio > 0.5) return '受了点伤';
  if (ratio > 0.25) return '伤得不轻';
  return '摇摇欲坠';
}

/** 角色当前是否处于「护盾术」生效期（+5 AC 且免疫魔法飞弹，持续至自己下回合开始） */
export function hasActiveShield(c: Campaign | undefined, ch: Character): boolean {
  return c?.initiative?.shielded?.includes(ch.name) === true || hasCondition(ch, '护盾术');
}

export function armorClass(
  c: Campaign | undefined,
  ch: Character,
  globalEffects?: Record<string, CustomEffectDef>,
): number {
  return ch.ac + (hasActiveShield(c, ch) ? 5 : 0) + stateAcBonus(ch, c, globalEffects);
}

export type CheckKind = 'skill' | 'ability' | 'save';

/** 角色在某检定上的修正值（属性调整 + 熟练） */
export function checkModifier(ch: Character, kind: CheckKind, ability: Ability, skill?: Skill): number {
  const base = abilityModifier(ch.abilities[ability]);
  const prof = proficiencyBonus(ch.level);
  if (kind === 'skill' && skill !== undefined) {
    if (ch.expertise?.includes(skill)) return base + prof * 2;
    if (ch.skills.includes(skill)) return base + prof;
  }
  if (kind === 'save' && ch.saves.includes(ability)) return base + prof;
  return base;
}

export function isRangedWeapon(weapon: Weapon): boolean {
  return weapon.ranged ?? /弓|弩|bow/i.test(weapon.name);
}

/** 借机和换位共用移动窗口。无绑定玩家的角色由 NPC 流程处理。 */
export function movementOption(ch: Character, reaction: string): ReactorOption {
  return {
    character: ch.name, reaction,
    ...(ch.kind !== 'pc' || ch.playerId === undefined ? { npc: true } : {}),
    ...(isDmDelegated(ch) ? { dmManaged: true } : {}),
  };
}

export function canReact(ch: Character): boolean {
  return !isOut(ch) && ch.hp > 0 && !isIncapacitated(ch) && !hasCondition(ch, '迟缓术');
}

export function isSurprised(c: Campaign, name: string): boolean {
  if (is5r(c)) return false;
  return c.initiative?.surprised?.includes(name) ?? false;
}

/** 此刻为什么不能反应；能反应时返回 undefined */
export function reactionBlocked(c: Campaign, name: string): string | undefined {
  if (isSurprised(c, name)) return `${name} 受惊，自己第一个回合过去之前不能反应`;
  const ch = findCharacter(c, name);
  if (ch !== undefined && hasCondition(ch, '迟缓术')) return `${name} 受迟缓术影响，无法执行反应`;
  if (c.initiative?.reacted?.includes(name) === true) return `${name} 的反应已经用过了，要到他下个回合开始才恢复`;
  return undefined;
}

/**
 * 从角色卡 reactions / spells / notes 识别常见反应能力；显式传空数组 `reactions: []` 表示明确禁用自动推断。
 */
const INFERRED_REACTIONS: Array<{ pattern: RegExp; def: ReactionDef }> = [
  { pattern: /尖刻言语|Cutting Words/i, def: { name: '尖刻言语', when: 'foe_attacks', resource: '诗人激励', range: 60 } },
  { pattern: /护盾术|(?<!Fire\s)\bShield\b(?!\s+of\b)/i, def: { name: '护盾术', when: 'attacked' } },
  { pattern: /法术反制|反制法术|Counterspell/i, def: { name: '法术反制', when: 'foe_casts', range: 60 } },
  { pattern: /导引打击|Guided Strike/i, def: { name: '导引打击', when: 'attacking', resource: '引导神力' } },
  // 时间变幻平时不每刀都弹，敌人重击时自动挂起防秒杀；普通检定/豁免仍由 DM 用 hold_for 挂起
  { pattern: /时间变幻|Chronal Shift/i, def: { name: '时间变幻', when: 'enemy_crit', resource: '时间变幻', range: 30 } },
  { pattern: /迷雾逃生|Misty Escape/i, def: { name: '迷雾逃生', when: 'damaged', resource: '迷雾逃生' } },
  { pattern: /炼狱叱喝|Hellish Rebuke/i, def: { name: '炼狱叱喝', when: 'damaged', range: 60 } },
  { pattern: /吸收元素|Absorb Elements/i, def: { name: '吸收元素', when: 'damaged' } },
  { pattern: /直觉闪避|Uncanny Dodge/i, def: { name: '直觉闪避', when: 'damaged' } },
  // 哨兵：5 尺内有人打别人时反打一记。是不算命中与否的新攻击，所以不看 hit
  { pattern: /哨兵|Sentinel/i, def: { name: '哨兵', when: 'foe_attacks', range: 5, counter: true } },
  // 长柄大师：拿着长柄武器时，敌人「进入」触及范围就借机（不是离开）
  { pattern: /长柄大师|Polearm Master/i, def: { name: '长柄大师', when: 'foe_attacks', enter: true, range: 10 } },
];

function hasPositiveReactionMention(notes: string, pattern: RegExp): boolean {
  const cleanPattern = new RegExp(pattern.source, pattern.flags.replace('g', ''));
  for (const sub of notes.split(/[，,。\n；;！!]+/)) {
    const m = cleanPattern.exec(sub);
    if (m === null) continue;
    const pre = sub.slice(0, m.index);
    const post = sub.slice(m.index + m[0].length);
    if (/(?:移除|取消|失去|没有|不含|未学|作废|放弃|删去)|(?:^|[^不])无\s*$/.test(pre)) continue;
    if (/^原/.test(pre.trim()) && /(?:移除|取消|失去|作废|洗点|重修|改为)/.test(sub)) continue;
    if (/^[^（(]*?(?:已移除|被移除|移除|已取消|取消|已失去|失去|作废|已删)/.test(post)) continue;
    return true;
  }
  return false;
}

export function reactionsOf(ch: Character): ReactionDef[] {
  if (ch.reactions?.length === 0) return [];
  const out = [...(ch.reactions ?? [])];
  const pushUnique = (def: ReactionDef): void => {
    if (!out.some((x) => x.name === def.name)) out.push(def);
  };
  for (const s of ch.spells ?? []) {
    for (const { pattern, def } of INFERRED_REACTIONS) {
      if (pattern.test(s.name)) pushUnique(def);
    }
  }
  if (ch.reactions === undefined && ch.notes) {
    for (const { pattern, def } of INFERRED_REACTIONS) {
      if (hasPositiveReactionMention(ch.notes, pattern)) pushUnique(def);
    }
  }
  return out;
}

export function reactionWindow(c: Campaign | undefined): ReactionWindow | undefined {
  return c?.initiative?.pending ?? c?.initiative?.movement ?? c?.pending;
}

/** 这笔是什么，给提示和报错用 */
export function describePending(p: ReactionWindow): string {
  if (p.kind === 'move') return p.swapWith !== undefined ? `${p.target} 请求与 ${p.swapWith} 交换站位` : `${p.target} 的移动（借机）`;
  if (p.kind === 'spell') return `${p.attacker} 施放的「${p.spellName}」`;
  if (p.kind === 'attack') {
    return p.spellName !== undefined
      ? `${p.attacker}→${p.target} 的「${p.spellName}」攻击`
      : `${p.attacker}→${p.target} 的攻击`;
  }
  const who = p.rolls.map((r) => r.name).join('、');
  if (p.spellName !== undefined) return `${p.attacker} 施放的「${p.spellName}」（${who} ${p.label}）`;
  return p.attacker === who ? `${who} 的${p.label}` : `${p.attacker} 的效果（${who} ${p.label}）`;
}

/** 有待结算的骰子时拒绝往下走：只靠提醒拦不住，模型常把一只怪的回合一口气结算完 */
export function assertNoPending(c: Campaign, what: string): void {
  const p = reactionWindow(c);
  if (p === undefined) return;
  throw new Error(`还有一笔待结算（${describePending(p)}），先不能${what}。玩家回应后 dnd_apply target=${p.target} settle=true 落账；判错了才用 cancel=true。`);
}
