/**
 * 待结算的骰子：把「掷骰」和「落账」分开，中间留出反应的时间。
 *
 * 以前 dnd_check 一口气掷命中、掷伤害、扣血，玩家开口时血已经扣了，尖刻言语、护盾术只能事后补偿。
 * 现在有人能反应时，攻击只掷骰、挂在 InitiativeState.pending 上，改完数值再由 dnd_apply settle 落账。
 * 豁免和检定（时间变幻这类「看到成败再决定」的重掷）由 DM 用 hold / hold_for 手动挂起：
 * 「任何 d20」的触发条件（30 尺、看得见、反应名额）硬编码只会天天误弹，交给 DM 判断。
 * 只靠守则提醒模型停手不管用，所以推进回合、再次攻击、提前落账都由工具拒绝。
 */
import { randomUUID } from 'node:crypto';
import {
  type Campaign,
  type Character,
  type PendingAttack,
  type PendingCheck,
  type PendingD20,
  type PendingRoll,
  type ReactionDef,
  type ReactionWindow,
  type ReactorOption,
  WEAPON_MASTERY_LABELS,
  armorClass,
  describePending,
  findCharacter,
  hasActiveShield,
  inInitiative,
  isAbsent,
  isControlledBy,
  isDmDelegated,
  isOut,
  reactionBlocked,
  reactionWindow,
  requireCharacter,
  reactionsOf,
  roomOf,
} from './campaign.ts';
import { hasCondition } from './conditions.ts';
import { canReact, cellOf } from './battlefield.ts';
import { gridOf } from './grid.ts';
import { actorDistanceFeet } from './size.ts';

export { reactionsOf };

export function parseSlotLevel(key: string): number | undefined {
  const m = /([1-9])\s*环/.exec(key);
  return m !== null ? Number(m[1]) : undefined;
}

export function isCounterspellReaction(name: string): boolean {
  return /^(法术反制|反制法术|Counterspell)$/i.test(name.trim());
}

export function isShieldReaction(name: string): boolean {
  return /^(护盾术|Shield)$/i.test(name.trim());
}

export function isAbsorbElementsReaction(name: string): boolean {
  return /^(吸收元素|Absorb Elements)$/i.test(name.trim());
}

const ELEMENTAL_DAMAGE_RE = /强酸|酸|寒冷|冷|火焰|火|闪电|电|雷鸣|雷|acid|cold|fire|lightning|thunder/i;

export function minReactionSpellSlot(name: string): number | undefined {
  const clean = name.trim();
  if (isCounterspellReaction(clean)) return 3;
  if (/^(护盾术|Shield|吸收元素|Absorb Elements|炼狱叱喝|Hellish Rebuke)$/i.test(clean)) return 1;
  return undefined;
}

export function availableSpellSlots(
  ch: Character,
  minLevel = 1,
): Array<{ key: string; level: number; current: number; max: number }> {
  const out: Array<{ key: string; level: number; current: number; max: number }> = [];
  for (const [key, res] of Object.entries(ch.resources ?? {})) {
    const level = parseSlotLevel(key);
    if (level !== undefined && level >= minLevel && res.current > 0) {
      out.push({ key, level, current: res.current, max: res.max });
    }
  }
  out.sort((a, b) => a.level - b.level);
  return out;
}

function tracksSpellSlots(ch: Character): boolean {
  return Object.keys(ch.resources ?? {}).some((k) => parseSlotLevel(k) !== undefined);
}

export function isSpellcasterCharacter(ch: Character): boolean {
  if (tracksSpellSlots(ch)) return true;
  if ((ch.spells ?? []).some((s) => s.kind !== 'feature' && s.kind !== 'item')) return true;
  return /施法|法师|术士|邪术师|牧师|德鲁伊|吟游诗人|诗人|圣武士|游侠|wizard|sorcerer|warlock|cleric|druid|bard|paladin|ranger|mage|archmage|priest|acolyte|cult fanatic/i
    .test(`${ch.className ?? ''} ${ch.notes ?? ''}`);
}

export function hasReactionResource(ch: Character, r: Pick<ReactionDef, 'name' | 'resource' | 'cost'>): boolean {
  const cost = Math.max(1, r.cost ?? 1);
  const minSlot = minReactionSpellSlot(r.name);
  if (r.resource !== undefined) {
    const resource = ch.resources?.[r.resource];
    const reqSlot = parseSlotLevel(r.resource);
    if (resource === undefined) {
      if (reqSlot !== undefined && tracksSpellSlots(ch)) {
        return availableSpellSlots(ch, Math.max(reqSlot, minSlot ?? reqSlot)).length > 0;
      }
      // 卡上没记这项非环位资源就不拦：只是没登记，不等于用完了
      return true;
    }
    if (resource.current >= cost) return true;
    if (reqSlot !== undefined && minSlot !== undefined) {
      return availableSpellSlots(ch, Math.max(reqSlot, minSlot)).length > 0;
    }
    return false;
  }
  if (minSlot !== undefined && tracksSpellSlots(ch)) {
    return availableSpellSlots(ch, minSlot).length > 0;
  }
  return true;
}

/** 确认受到伤害后才触发的反应（兼容旧存档里把迷雾逃生/炼狱叱喝写成 when=attacked 的角色卡） */
export function isDamagedReaction(r: { name: string; when?: ReactionDef['when'] }): boolean {
  return r.when === 'damaged'
    || /^(迷雾逃生|炼狱叱喝|吸收元素|风暴之怒|直觉闪避|Misty Escape|Hellish Rebuke|Absorb Elements|Uncanny Dodge)$/i.test(r.name.trim());
}

export interface AttackOutcome {
  hit: boolean;
  crit: boolean;
  natural: number;
  damageType?: string;
}

/**
 * 此刻能对这次攻击做点什么的 PC。只看绑了玩家的 PC：NPC 和怪物的反应由 DM 决定，
 * 不该为它们停下来等群里的人。天然 1 改不了，重击挡不掉护盾（尖刻言语减伤、时间变幻重掷、受伤后反击仍可触发）。
 * 当场上还有改命中反应（尖刻言语/护盾术）未决时，受伤后反应（迷雾逃生等）延后到确认命中后再问，避免提前扣掉反应结果最后未命中。
 * 反应窗口消抖：护盾术/吸收元素已在生效期时不重复弹窗；非元素伤害不弹吸收元素。
 */
export function eligibleReactors(
  c: Campaign,
  attacker: Character,
  target: Character,
  outcome: AttackOutcome,
  stage: 'initial' | 'damaged' = 'initial',
): ReactorOption[] {
  if (outcome.natural === 1) return [];
  const room = roomOf(c, target);
  const enemyAttack = (attacker.kind === 'monster') !== (target.kind === 'monster');
  const attackerCell = cellOf(c, attacker);
  const preDamage: ReactorOption[] = [];
  const postDamage: ReactorOption[] = [];
  for (const ch of c.characters) {
    if (ch.kind !== 'pc' || isAbsent(ch) || !canReact(ch) || roomOf(c, ch) !== room) continue;
    if (c.initiative !== undefined && !inInitiative(c, ch.name)) continue;
    // 用过反应或受惊：反手一击、挡攻击这类都不行（天赋类「自己攻击时」的不占反应，不受影响）
    const free = reactionBlocked(c, ch.name) === undefined;
    const shieldAlreadyActive = hasActiveShield(c, ch);
    const absorbAlreadyActive = hasCondition(ch, '吸收元素');
    for (const r of reactionsOf(ch)) {
      if (r.enter === true || r.when === 'foe_casts' || isCounterspellReaction(r.name)) continue;
      if (isShieldReaction(r.name) && shieldAlreadyActive) continue;
      if (isAbsorbElementsReaction(r.name)) {
        if (absorbAlreadyActive) continue;
        if (outcome.damageType !== undefined && outcome.damageType.trim() !== '' && !ELEMENTAL_DAMAGE_RE.test(outcome.damageType)) {
          continue;
        }
      }
      if (!hasReactionResource(ch, r)) continue;
      if (r.range !== undefined) {
        // 没摆位就不按距离筛：宁可多问一句，也别把够得着的人漏掉
        const mine = cellOf(c, ch);
        if (mine !== undefined && attackerCell !== undefined && actorDistanceFeet(mine, ch, attackerCell, attacker, gridOf(c.battlemaps?.[mine.room])) > r.range) continue;
      }
      if (isDamagedReaction(r)) {
        if (free && ch.name === target.name && outcome.hit) {
          postDamage.push({ character: ch.name, reaction: r.name, ...(isDmDelegated(ch) ? { dmManaged: true } : {}) });
        }
        continue;
      }
      const when = r.when ?? 'foe_attacks';
      const fits = when === 'attacking'
        ? ch.name === attacker.name && !outcome.hit
        : r.counter === true
          // 哨兵这类「反手一击」：看的是有人对别人出手，不看有没有打中
          ? free && enemyAttack && attacker.kind === 'monster' && ch.name !== attacker.name && ch.name !== target.name
          : when === 'enemy_crit'
            ? free && enemyAttack && attacker.kind === 'monster' && outcome.crit
            : when === 'attacked'
              ? free && ch.name === target.name && outcome.hit && !outcome.crit
              : free && enemyAttack && attacker.kind === 'monster' && outcome.hit;
      if (fits) preDamage.push({ character: ch.name, reaction: r.name, ...(isDmDelegated(ch) ? { dmManaged: true } : {}) });
    }
  }
  if (stage === 'damaged') return postDamage;
  return preDamage.length > 0 ? preDamage : postDamage;
}

/**
 * 敌方施法时能用「法术反制」或「护盾术（挡魔法飞弹）」的在场 PC。
 */
export function eligibleSpellReactors(
  c: Campaign,
  caster: Character,
  options: { spellName?: string; targets?: readonly string[] } = {},
): ReactorOption[] {
  if (c.initiative === undefined || caster.kind !== 'monster') return [];
  const room = roomOf(c, caster);
  const casterCell = cellOf(c, caster);
  const isMagicMissile = options.spellName !== undefined && /^(?:魔法飞弹|Magic Missile)$/i.test(options.spellName.trim());
  const out: ReactorOption[] = [];
  const seen = new Set<string>();
  const pushOption = (character: string, reaction: string, dmManaged: boolean): void => {
    const k = `${character}·${reaction}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push({ character, reaction, ...(dmManaged ? { dmManaged: true } : {}) });
    }
  };
  for (const ch of c.characters) {
    if (ch.kind !== 'pc' || isAbsent(ch) || !canReact(ch) || roomOf(c, ch) !== room) continue;
    if (!inInitiative(c, ch.name)) continue;
    if (reactionBlocked(c, ch.name) !== undefined) continue;
    const dmManaged = isDmDelegated(ch);
    for (const r of reactionsOf(ch)) {
      if (!hasReactionResource(ch, r)) continue;
      if (r.when === 'foe_casts' || isCounterspellReaction(r.name)) {
        const range = r.range ?? 60;
        const mine = cellOf(c, ch);
        if (mine !== undefined && casterCell !== undefined && actorDistanceFeet(mine, ch, casterCell, caster, gridOf(c.battlemaps?.[mine.room])) > range) continue;
        pushOption(ch.name, r.name, dmManaged);
      } else if (isMagicMissile && isShieldReaction(r.name) && options.targets?.includes(ch.name) && !hasActiveShield(c, ch)) {
        pushOption(ch.name, r.name, dmManaged);
      }
    }
  }
  return out;
}

/**
 * DM 内部战术提醒：当 PC 施法或攻击命中敌方施法者时，检查敌方是否仍有可用的「法术反制 / 护盾术」反应。
 * 绝不向玩家发反应按钮，仅在工具结果末尾提醒 DM 决策。
 */
export function hostileSpellcasterHints(
  c: Campaign,
  actor: Character,
  context: {
    kind: 'spell' | 'attack';
    spellName?: string;
    target?: Character;
    attackTotal?: number;
    targetAc?: number;
    crit?: boolean;
  },
): string[] {
  if (c.initiative === undefined || actor.kind === 'monster') return [];
  const room = roomOf(c, actor);
  const actorCell = cellOf(c, actor);
  const hints: string[] = [];

  if (context.kind === 'spell') {
    for (const m of c.characters) {
      if (m.kind !== 'monster' || isOut(m) || !canReact(m) || roomOf(c, m) !== room) continue;
      if (!inInitiative(c, m.name) || reactionBlocked(c, m.name) !== undefined) continue;
      const counter = reactionsOf(m).find((r) => (r.when === 'foe_casts' || isCounterspellReaction(r.name)) && hasReactionResource(m, r));
      if (counter === undefined) continue;
      const mCell = cellOf(c, m);
      const dist = mCell !== undefined && actorCell !== undefined ? actorDistanceFeet(mCell, m, actorCell, actor, gridOf(c.battlemaps?.[mCell.room])) : undefined;
      if (dist !== undefined && dist > (counter.range ?? 60)) continue;
      const slots = availableSpellSlots(m, 3);
      const slotDesc = slots.length > 0 ? slots.map((s) => `${s.key} ${s.current}/${s.max}`).join('、') : '按角色卡施法能力';
      const distDesc = dist !== undefined ? `距 ${dist} 尺、` : '';
      hints.push(
        `【DM战术提醒】敌方「${m.name}」（${distDesc}反应 1/1）持有「${counter.name}」（${slotDesc}）`
        + `${context.spellName ? `，可反制「${context.spellName}」` : '，可反制本次施法'}（若决定反制，请用 dnd_undo 回滚或扣减反应与 3+ 环位后重写结算）。`,
      );
    }
    return hints;
  }

  const target = context.target;
  if (target === undefined || target.kind !== 'monster' || isOut(target) || !canReact(target)) return [];
  if (!inInitiative(c, target.name) || reactionBlocked(c, target.name) !== undefined || context.crit === true || hasActiveShield(c, target)) return [];
  const shield = reactionsOf(target).find((r) => isShieldReaction(r.name) && hasReactionResource(target, r));
  if (shield === undefined) return [];
  const slots = availableSpellSlots(target, 1);
  const slotDesc = slots.length > 0 ? slots.map((s) => `${s.key} ${s.current}/${s.max}`).join('、') : '按角色卡施法能力';
  const ac = context.targetAc ?? armorClass(c, target);
  const blocksThis = context.attackTotal !== undefined ? context.attackTotal < ac + 5 : undefined;
  const blockText = blocksThis === undefined
    ? '可提供 +5 AC 至下回合开始'
    : blocksThis
      ? '施放「护盾术」（+5 AC）可直接挡下本击（要使用可用 dnd_undo 回滚后改传 hold=true 并按护盾术反应结算）'
      : '单靠「护盾术」（+5 AC）挡不下本击，但仍可挡本轮后续攻击';
  hints.push(`【DM战术提醒】敌方「${target.name}」（反应 1/1）持有「${shield.name}」（${slotDesc}）：${blockText}。`);
  return hints;
}

/**
 * DM 用 hold_for 点名要问的人。在掷骰之前校验：校验失败时什么都还没掷，
 * 不会出现「掷完发现参数不对、重来一次换个点数」。
 */
export function manualReactors(c: Campaign, value: unknown): ReactorOption[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('hold_for 要是数组，如 [{by:"奇塔露", name:"时间变幻"}]');
  return value.map((raw) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const by = typeof o.by === 'string' ? o.by.trim() : '';
    const name = typeof o.name === 'string' && o.name.trim().length > 0 ? o.name.trim() : '反应';
    const ch = findCharacter(c, by);
    if (ch === undefined) throw new Error(`hold_for: 找不到角色「${by}」`);
    if (ch.kind !== 'pc' || ch.playerId === undefined) {
      throw new Error(`hold_for 只用来等玩家：${ch.name} 不是绑了玩家的 PC。NPC/怪物的反应由你决定，传 hold=true 后直接 dnd_apply reaction`);
    }
    if (isAbsent(ch)) throw new Error(`${ch.name} 已暂时移出队伍，不能加入反应`);
    if (c.initiative !== undefined && !inInitiative(c, ch.name)) {
      throw new Error(`${ch.name} 不在当前战斗的参战名单（先攻表）里，不能加入反应；如确已中途参战请先调用 dnd_initiative join`);
    }
    if (!canReact(ch)) throw new Error(`${ch.name} 现在做不了反应`);
    const blocked = reactionBlocked(c, ch.name);
    if (blocked !== undefined) throw new Error(blocked);
    if (isShieldReaction(name) && hasActiveShield(c, ch)) {
      throw new Error(`${ch.name} 的「护盾术」已在生效中（+5 AC 且免疫魔法飞弹，持续至自己下回合开始），无需重复挂起反应窗口`);
    }
    return { character: ch.name, reaction: name, manual: true, ...(isDmDelegated(ch) ? { dmManaged: true } : {}) };
  });
}

/** 合并名单：同一个人的同一个反应只问一次 */
export function mergeReactors(...lists: ReactorOption[][]): ReactorOption[] {
  const out: ReactorOption[] = [];
  for (const r of lists.flat()) {
    if (!out.some((o) => o.character === r.character && o.reaction === r.reaction)) out.push(r);
  }
  return out;
}

/** 改完数值后现在算不算命中；天然 20 必中、天然 1 必失 */
export function pendingHit(p: PendingAttack): boolean {
  if (p.crit) return true;
  return p.natural !== 1 && p.total + p.attackMod >= p.ac + p.acMod;
}

/** 豁免/检定的这一骰现在过没过；没给 DC 时不知道 */
export function rollPassed(p: PendingCheck, r: PendingD20): boolean | undefined {
  return p.dc === undefined ? undefined : r.autoFailed === undefined && r.total + r.mod >= p.dc;
}

export function requirePending(c: Campaign): PendingRoll {
  const p = c.initiative?.pending ?? c.pending;
  if (p === undefined) throw new Error('现在没有待结算的骰子');
  return p;
}

/** 还要等谁：点了要用但效果还没结算的也算在等；法术已被反制时无需再等其他人 */
export function waitingOn(p: ReactionWindow): string[] {
  if (p.kind !== 'move' && p.countered === true) return [];
  const done = new Set([...p.declined, ...p.used.map((u) => u.by)]);
  return [...new Set(p.reactors.map((r) => r.character))].filter((name) => !done.has(name));
}

function optionsText(p: ReactionWindow): string {
  return p.reactors.length > 0
    ? p.reactors.map((r) => `${r.character}·${r.reaction}${r.dmManaged === true ? '[DM托管]' : ''}`).join('、')
    : '（DM 手动挂起）';
}

function rollLine(p: PendingCheck, r: PendingD20): string {
  const passed = rollPassed(p, r);
  const total = `${r.total + r.mod}${r.mod !== 0 ? `（原 ${r.total}）` : ''}`;
  return `${r.name} ${p.label} ${total}${p.dc !== undefined ? ` → ${passed === true ? '成功' : '失败'}` : ''}`;
}

/** 这笔现在的局面，给模型看：只给成败，DC/AC 的数字不给（会被照抄进群里） */
export function pendingState(p: ReactionWindow): string {
  if (p.kind === 'move') {
    return p.swapWith !== undefined
      ? `${p.target} 请求与 ${p.swapWith} 交换站位（不消耗反应），等待 ${p.swapWith} 确认`
      : `${p.target} 暂停在借机触发处，剩余移动还没执行`;
  }
  if (p.countered === true) {
    return `${describePending(p)}已被 ${p.counteredBy} 反制失效，落账时不产生任何效果`;
  }
  if (p.kind === 'spell') {
    if (p.effect.kind === 'zone') return `${p.attacker} 正在放置持续区域「${p.spellName}」，等待反应确认`;
    if (p.effect.kind === 'state') return `${p.attacker} 正在施放「${p.spellName}」挂载状态给 ${p.effect.targets.join('、')}，等待反应确认`;
    return `${p.attacker} 施放「${p.spellName}」造成力场伤害${p.shieldedTargets?.length ? `（${p.shieldedTargets.join('、')} 已开护盾术免疫）` : ''}，等待反应确认`;
  }
  if (p.kind === 'roll') {
    const damage = p.damage === undefined
      ? ''
      : `；伤害 ${Math.max(0, p.damage.total + p.damageMod)}${p.damageMod !== 0 ? `（原 ${p.damage.total}）` : ''}（成功${p.damage.onSave === 'none' ? '无伤' : '减半'}），还没扣血`;
    const onFail = p.onFail !== undefined && p.onFail.length > 0 ? `；失败的人落账时得「${p.onFail.join('、')}」` : '';
    return `${p.attacker !== p.target || p.rolls.length > 1 ? `${p.attacker} 的效果：` : ''}${p.rolls.map((r) => rollLine(p, r)).join('；')}${damage}${onFail}`;
  }
  const hit = pendingHit(p);
  const attack = `攻击 ${p.total + p.attackMod}${p.attackMod !== 0 ? `（原 ${p.total}）` : ''}`;
  const damage = !hit
    ? '未命中，落账时不扣血'
    : p.rawDamage === undefined
      ? '命中，落账时掷伤害'
      : `命中，伤害 ${Math.max(0, p.rawDamage + p.damageMod)}${p.damageMod !== 0 ? `（原 ${p.rawDamage}）` : ''}，还没扣血`;
  const masteryNote = p.mastery !== undefined && p.skipMastery !== true
    ? `；武器精通「${WEAPON_MASTERY_LABELS[p.mastery]}」待落账后按最终结果触发`
    : '';
  return `${p.attacker}→${p.target}：${attack}，${damage}${p.onHit !== undefined ? `；预先授权${p.onHit.criticalOnly ? '重击才' : '最终命中才'}用「${p.onHit.name}」（${p.onHit.spend}），未消耗` : ''}${masteryNote}`;
}

/** 团况里的一行：压缩之后这笔账靠它才不会丢 */
export function pendingSummaryLine(p: ReactionWindow): string {
  const waiting = waitingOn(p);
  const used = p.used.map((u) => `${u.by}·${u.name}`).join('、');
  const waitingSet = new Set(waiting);
  const hasWaitingPlayer = p.reactors.some((r) => waitingSet.has(r.character) && r.npc !== true && r.dmManaged !== true);
  const dmWaiting = [...new Set(p.reactors.filter((r) => waitingSet.has(r.character) && r.dmManaged === true).map((r) => r.character))];
  const dmNote = dmWaiting.length > 0
    ? (!hasWaitingPlayer
        ? `其中仅剩 DM 托管角色（${dmWaiting.join('、')}），可直接 dnd_apply 触发反应或 decline 跳过。`
        : `（${dmWaiting.join('、')} 为 DM 托管，可直接代为处理）`)
    : '';
  return `【待结算 #R${p.seq}】${pendingState(p)}。`
    + `${used.length > 0 ? `已用：${used}。` : ''}`
    + `${p.declined.length > 0 ? `本人已拒绝/已跳过：${p.declined.join('、')}。` : ''}`
    + p.claimed.map((r) => `本人已授权 ${r.character}·${r.reaction}（authorization="${r.authorization ?? '旧确认无凭证，请本人重新确认'}"，仅限本次窗口）。`).join('')
    + `${waiting.length > 0 ? `还在等：${waiting.join('、')}。` : ''}`
    + `${dmNote}落账用 dnd_apply target=${p.target} settle=true；落账前不能推进回合。`;
}

/**
 * dnd_check 自己带的那句话：模型读到结果的同时就知道不能往下走。
 * 成败要告诉玩家：重掷类反应按规则就是看到成败才决定，这里只能泄露一次，DC/AC 的数字仍然不报。
 */
export function holdNotice(p: PendingRoll): string {
  const hasCounter = p.reactors.some((r) => isCounterspellReaction(r.reaction));
  const unsettled = p.kind === 'attack'
    ? '血没扣'
    : p.kind === 'spell'
      ? (p.effect.kind === 'zone' ? '区域还没落地' : (p.effect.kind === 'state' ? '状态还没生效' : '飞弹伤害还没扣'))
      : p.damage !== undefined || (p.onFail?.length ?? 0) > 0 ? '伤害和状态都还没落' : '后果先别演';
  const fix = p.kind === 'attack'
    ? 'reaction 改数值（attack_mod/ac_mod/damage_mod，或 reroll="d20" 重掷）'
    : p.kind === 'spell'
      ? 'reaction 结算法术反制/护盾术（例如 {by, name:"法术反制", slot_level:3} 或挡魔法飞弹 {by, name:"护盾术"}）'
      : `reaction 改数值（attack_mod 加减这一骰，或 reroll="d20" 重掷；target 填被改的那个掷骰人${hasCounter ? '；法术反制直接传 reaction={by, name:"法术反制", slot_level}' : ''}）`;
  const shieldWarn = p.kind === 'attack'
    && !p.crit
    && p.reactors.some((r) => isShieldReaction(r.reaction))
    && p.total + p.attackMod >= p.ac + p.acMod + 5
    ? '【算账核对】本次攻击总值不低于护盾术 +5 后的防御等级，单靠「护盾术」挡不下这一击（只能为本轮后续攻击提供 +5 AC，或配合减命中反应）；严禁在回复中误导玩家说护盾术能把这一击挡下！'
    : '';
  const allDmOrNpc = p.reactors.length > 0 && p.reactors.every((r) => r.npc === true || r.dmManaged === true);
  const dmManagedNames = [...new Set(p.reactors.filter((r) => r.dmManaged === true).map((r) => r.character))];
  if (allDmOrNpc) {
    return `【待结算 #R${p.seq}】这笔还没落账，别往下推进：${unsettled}。当前可用反应（${optionsText(p)}）均由 DM 托管/控制，无需等玩家按钮确认：`
      + `你可以直接调用 dnd_apply target=${p.target} 传 ${fix}（免传 authorization）代为触发反应，或传 decline=["角色名"] + settle=true 跳过。`
      + `${shieldWarn}落账前 next、再次攻击、豁免效果、移动都会被拒绝。`;
  }
  const mixedNote = dmManagedNames.length > 0
    ? `其中 ${dmManagedNames.join('、')} 为 DM 托管，无需等按钮可直接代为结算或跳过，其余角色等对应玩家本人/受托玩家回应。`
    : '';
  return `【待结算 #R${p.seq}】这笔还没落账，别往下推进：${unsettled}。这条回复报骰子和成败（规则要求先知道成败再决定，DC/AC 数字照样不报），`
    + `问一句有没有人要用反应（可用：${optionsText(p)}），然后到此停下，不要写成后果已经发生。${mixedNote}`
    + `玩家回应后用 dnd_apply target=${p.target}：要用就传 ${fix}，并原样附上服务器消息的 authorization（玩家编号不等于同意）；不用已由服务器登记，都答复了传 settle=true。`
    + `${shieldWarn}落账前 next、再次攻击、豁免效果、移动都会被拒绝。`;
}

/**
 * 还有人没答复时不能落账。以前 30 秒没回就算不用，可群里打字慢、想规则的人常被这样吃掉反应，现在不限时。
 * 玩家离开了（一直不回）由 DM 传 decline 替他跳过。
 */
export function assertWindowClosed(p: ReactionWindow): void {
  const waiting = waitingOn(p);
  if (waiting.length === 0) return;
  throw new Error(
    `反应窗口还开着：还在等 ${waiting.join('、')}（多个反应如尖刻言语与护盾术可共存叠加）。`
    + '这条回复先停下把最新局面报给他们等答复，不限时；严禁仅因另一位队友已反应就替未表态队友传 decline，只有对方明确说不用或长时间离开（AFK）才传 decline 跳过（替不在的人跳过要在回复里说一句）。',
  );
}

/** 记下 PC 点了「不用」或说了不用；不是这笔的可反应者就报错，免得记错人 */
export function declineReaction(p: ReactionWindow, name: string, options: { dmOverride?: boolean } = {}): void {
  if (!p.reactors.some((r) => r.character === name)) {
    throw new Error(`${name} 不在这笔的可反应名单里（${optionsText(p)}）`);
  }
  if (p.used.some((r) => r.by === name)) throw new Error(`${name} 的反应已经结算，不能改成不用`);
  if (p.claimed.some((r) => r.character === name)) {
    if (options.dmOverride === true) {
      p.claimed = p.claimed.filter((r) => r.character !== name);
    } else {
      throw new Error(`${name} 本人已经选择反应，DM 不能替他改成不用；请等本人改选（确需由 DM 临场覆盖请传 dm_override=true）`);
    }
  }
  if (!p.declined.includes(name)) p.declined.push(name);
}

/** 同一反应的常见规范别名归一化（用于宽松对齐模型传参与窗口选项，如「反制法术」↔「法术反制」） */
function canonicalReactionKey(name: string): string {
  const clean = name.trim().toLowerCase();
  if (isShieldReaction(clean) || clean === '护盾') return 'shield';
  if (isCounterspellReaction(clean) || clean === '反制') return 'counterspell';
  if (isAbsorbElementsReaction(clean)) return 'absorb_elements';
  return clean;
}

export function sameReactionName(a: string, b: string): boolean {
  return a === b || canonicalReactionKey(a) === canonicalReactionKey(b);
}

/** 只从真实玩家入站/按钮调用，不能让模型用 declared_by 自签授权。 */
export function chooseReaction(c: Campaign, p: ReactionWindow, senderId: string, name: string, reaction?: string): ReactorOption | undefined {
  const ch = requireCharacter(c, name);
  if (!isControlledBy(ch, senderId)) throw new Error('只能由该角色的玩家本人或受托托管玩家选择反应');
  const option = p.reactors.find((r) => r.character === ch.name && (reaction === undefined || sameReactionName(r.reaction, reaction)));
  if (option === undefined) throw new Error(`${ch.name} 不在这笔的对应反应名单里`);
  if (p.used.some((r) => r.by === ch.name && (r.consumedReaction !== false || sameReactionName(r.name, option.reaction)))) {
    throw new Error(`${ch.name} 的反应已经结算`);
  }
  p.claimed = p.claimed.filter((r) => r.character !== ch.name);
  p.declined = p.declined.filter((n) => n !== ch.name);
  if (reaction === undefined) {
    p.declined.push(ch.name);
    return undefined;
  }
  const grant = { ...option, authorization: randomUUID() };
  p.claimed.push(grant);
  if (p.kind === 'move' && p.swapWith === ch.name) {
    p.used.push({ by: ch.name, name: option.reaction, effect: '本人同意交换站位', consumedReaction: false });
  }
  return grant;
}

/**
 * 在资源、随机数和反应名额发生变化之前检查，过期/撤回的排队调用不能扣账。
 * - 若调用方显式传了 dmOverride=true：允许 DM 覆盖授权直接结算（适用于托管角色、口语未命中解析、临时改判等，机械规则仍由 findReactor 校验）；
 * - 若调用方显式传了 authorization：必须与服务器当前有效凭证严格一致（拦住旧凭证/改选后过期凭证）；
 * - 若调用方漏传 authorization，但服务器 p.claimed 已存在该角色对该技能的当前窗口有效凭证（真实点击或明确口语生成）：自动放行，避免模型忘抄 36 位 UUID 被迫让玩家重按按钮。
 */
export function assertReactionAuthorized(
  p: ReactionWindow,
  ch: Character,
  name: string,
  authorization: unknown,
  options: { dmOverride?: boolean } = {},
): void {
  if (options.dmOverride === true) return;
  if (p.declined.includes(ch.name)) throw new Error(`${ch.name} 本人已选择不用，不能结算反应或扣资源；需要本人重新确认（确需由 DM 覆盖请传 dm_override=true）`);
  if (ch.kind !== 'pc' || ch.playerId === undefined || isDmDelegated(ch)) return;
  const activeGrant = p.claimed.find((r) => r.character === ch.name && sameReactionName(r.reaction, name) && typeof r.authorization === 'string' && r.authorization.length > 0);
  if (typeof authorization === 'string' && authorization.trim() !== '') {
    if (activeGrant !== undefined && activeGrant.authorization === authorization.trim()) return;
  } else if (authorization === undefined || authorization === '') {
    if (activeGrant !== undefined) return;
  }
  const actorDesc = ch.delegated?.mode === 'player' ? '本人或受托托管玩家' : '本人';
  throw new Error(
    `${ch.name} 的「${name}」没有本次窗口的有效授权。请等${actorDesc}点按钮或直接口头宣告使用；照系统消息传 authorization，declared_by 不能代替同意。`
    + '若处于托管状态、玩家口头确认未命中解析或确需由 DM 临场覆盖裁定，可传 dm_override=true 直接结算（长期托管请用 dnd_character update delegate="dm"|"队友名" 统一打标）；遗漏的技能用 dnd_apply ask_reactions=[{by,name}] 询问，不要重掷原骰。',
  );
}

/** 这个玩家此刻有操作权的角色（原绑定 PC + 托管给他的 PC） */
function charactersOf(c: Campaign, senderId: string): Character[] {
  return c.characters.filter((ch) => isControlledBy(ch, senderId) && !isOut(ch) && !isAbsent(ch));
}

function stripCharacterPrefix(text: string, characterName: string): string {
  const short = characterName.trim().split(/\s+/)[0] ?? characterName;
  for (const prefix of [characterName, short]) {
    if (prefix.length > 0 && text.startsWith(prefix)) {
      return text.slice(prefix.length).replace(/^[\s:：,，·]+/, '').trim();
    }
  }
  return text;
}

const DECLINE_HEAD = /^(?:(?:好|好的|嗯|行|那|那我)[，,、\s]*)?(?:我|咱)?(?:这次|这轮|这下|这里)?(?:不用|不用了|不反应|不开|不开了|不交|不交了|不放|不放了|不施放|不打|不借机|放他走|放它走|跳过反应|跳过|过|硬吃|留着吧|留着|pass|no)(?:[，,、：:\s].{0,24})?[。.!！~～]*$/i;
const GENERIC_REACTION = /反应|借机|尖刻|护盾|开盾|交盾|上盾|套盾|法术反制|反制法术|反制|导引打击|招架|幸运点|重掷|重骰|时间变幻|迷雾逃生|吸收元素|炼狱叱喝|风暴之怒|直觉闪避|哨兵|shield|counterspell/i;
const QUESTION_CLAUSE_RE = /[?？]|(?:吗|呢)[。.!！~～]*$|能不能|可以吗|要不要|是不是|有没有|行不行|算不算|够不够/;
const NEGATED_USE_RE = /(?:不用|不开|不放|不交|不施放|不发动|不触发|别用|别开|别放|别交|不要用|不要开|不要放|没用|没开|不能用|用不了|不打算用|不准备用)/;
const USE_INTENT_VERB_RE = /(?:用|使用|开|交|放|施放|发动|触发|来|给|上|套|选|选择|决定|启动|打|砍|劈|刺|补|反制|招架)/;
const DESCRIPTIVE_AFTER_RE = /^(?:是|持续|效果|范围|需要|只能|不能|可以|会|能|消耗|占用|规则|说明|时间|几环|怎么|什么|多远|多久|有效|生效|持续一|挡不|加\d)/;

/** 技能常用简称/口语别名（用于识别玩家口头喊反应，不要求逐字打全名） */
function reactionAliases(reactionName: string): string[] {
  const exact = reactionName.trim();
  const list = [exact];
  if (isShieldReaction(exact)) list.push('护盾', '开盾', '交盾', '上盾', '套盾', 'shield');
  else if (isCounterspellReaction(exact)) list.push('反制法术', '反制', 'counterspell');
  else if (isAbsorbElementsReaction(exact)) list.push('吸收元素', '吸收');
  else if (/^尖刻言语$/i.test(exact)) list.push('尖刻');
  else if (/^借机攻击$/i.test(exact)) list.push('借机', '打他', '打它', '砍他', '砍它', '劈他', '刺他', 'a他', '补一刀', '砍一刀');
  else if (/^迷雾逃生$/i.test(exact)) list.push('迷雾');
  else if (/^炼狱叱喝$/i.test(exact)) list.push('叱喝');
  else if (/^时间变幻$/i.test(exact)) list.push('时变');
  else if (/^直觉闪避$/i.test(exact)) list.push('闪避');
  return [...new Set(list)].sort((a, b) => b.length - a.length);
}

/** 在分句中寻找命中的技能名或简称及其位置（不区分英文大小写） */
function findReactionHit(clause: string, reactionName: string): { alias: string; index: number } | undefined {
  const lower = clause.toLowerCase();
  for (const alias of reactionAliases(reactionName)) {
    const idx = lower.indexOf(alias.toLowerCase());
    if (idx >= 0) return { alias, index: idx };
  }
  return undefined;
}

/** 按句界拆分（保留句尾标点，避免后半句提问污染前半句明确宣告） */
function splitClauses(text: string): string[] {
  const out: string[] = [];
  const matches = text.match(/[^。！!？?；;\n]+[。！!？?；;\n]*/g);
  if (matches === null) return [text];
  for (const part of matches) {
    const trimmed = part.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out.length > 0 ? out : [text];
}

function stripLeadingFillers(text: string): string {
  return text
    .replace(/^(?:(?:好|好的|嗯|行|行吧|那|那我|那就|赶紧|立刻|马上|直接|果断|先|反应|我|咱|选择|决定|还是|就)[，,、\s]*)+/, '')
    .trim();
}

function clauseExplicitlyUsesOption(clause: string, option: ReactorOption, isMoveWindow: boolean): boolean {
  if (QUESTION_CLAUSE_RE.test(clause)) return false;
  const body = stripCharacterPrefix(clause, option.character);
  if (isMoveWindow && /^(?:(?:好|好的|嗯|行|那|那我|我|直接|立刻|赶紧)[，,、\s]*)*(?:打|攻击|借机攻击|借机|砍|劈|刺|a)(?:他|它|一刀|一下|过去|吧|了)?(?:[，,、：:\s].*)?[。.!！~～]*$/i.test(body)) {
    return !NEGATED_USE_RE.test(body);
  }
  const hit = findReactionHit(body, option.reaction);
  if (hit === undefined) return false;
  const before = body.slice(0, hit.index).trim();
  const after = body.slice(hit.index + hit.alias.length).trim();
  // 同一分句里对该技能做否定（如「不用护盾术」「不开盾」）不算使用
  if (NEGATED_USE_RE.test(before)) return false;
  // 别名本身已含动词（开盾/交盾/打他/砍他/反制）或前缀有明确使用动词（用/开/交/放/施放/发动/来/给/上/选/决定）
  const aliasHasVerb = /^(?:开盾|交盾|上盾|套盾|打他|打它|砍他|砍它|劈他|刺他|a他|补一刀|砍一刀|反制)/i.test(hit.alias);
  if (aliasHasVerb || USE_INTENT_VERB_RE.test(before)) {
    return !/^(?:吗|呢|不行|不了|算了)/.test(after);
  }
  // 裸喊技能名（如「丛云 护盾术」「护盾术！」「3环法术反制」「尖刻言语 减他」）：允许短修饰或环位/目标说明，但排除规则描述句（如「护盾术持续一回合的」）
  const cleanBefore = stripLeadingFillers(before).replace(/^(?:[（(]?\d\s*环[)）]?的?\s*)+/, '').trim();
  if (cleanBefore !== '') return false;
  if (after === '' || /^[。.!！~～]+$/.test(after)) return true;
  if (DESCRIPTIVE_AFTER_RE.test(after)) return false;
  const shortAfter = /^(?:吧|了|呗|呀|啊|挡一下|挡住|挡|挡飞弹|挡魔法飞弹|减他|减命中|减伤害|减一下|重掷|重骰|\s*[（(]?\d\s*环[)）]?)*[。.!！~～]*$/.test(after);
  const directiveAfter = /^[，,、：:\s]*(?:直接|顺便)?(?:放|加|减|用|改|算|扣|压|挡|选|抗|瞬移|闪现|闪|移|反制)?[^\n?？吗呢不没别持续]*(?:伤害|命中|攻击|检定|鉴定|豁免|骰|d20|环|反制|飞弹|火焰|寒冷|闪电|雷鸣|强酸|火|冰|冷|雷|电|酸|格|尺|\d)[上里]?[。.!！~～]*$/i.test(after);
  return shortAfter || directiveAfter;
}

export interface ReactionReply {
  kind: 'use' | 'decline' | 'question';
  /** 发这条消息的玩家在这笔名单里的角色；名单外的玩家为空 */
  characters: string[];
  windowId?: number;
  choices?: ReactorOption[];
  grants?: ReactorOption[];
  issue?: string;
}

/**
 * 待结算期间，这条玩家消息是不是在回应反应询问。斜杠命令和闲聊返回 undefined。
 * 支持自然口语、常用技能简称与分句判定（如「我开护盾术！能挡住吗？」仍为前半句签发授权），
 * 同时严守底线：纯规则讨论/提问不授权，含混短答（没/没有/算了）不误判为拒绝。
 */
export function classifyReactionReply(c: Campaign, senderId: string, text: string): ReactionReply | undefined {
  const p = reactionWindow(c);
  if (p === undefined) return undefined;
  const clean = text.replace(/<@!?[^>]*>/g, '').trim();
  if (clean.length === 0 || clean.startsWith('/')) return undefined;
  const mine = charactersOf(c, senderId);
  if (mine.length === 0) return undefined;
  const listed = [...new Set(p.reactors.map((r) => r.character))].filter((name) => mine.some((ch) => ch.name === name));
  const clauses = splitClauses(clean);
  const allQuestion = clauses.every((cl) => QUESTION_CLAUSE_RE.test(cl));

  if (p.kind === 'move' && p.swapWith !== undefined && listed.includes(p.swapWith)) {
    const body = stripCharacterPrefix(clean, p.swapWith);
    if (!QUESTION_CLAUSE_RE.test(clean)) {
      if (/^(我)?(不同意|不换|不交换|别换|拒绝|不用|算了|no|pass)[!！。.~～]*$/i.test(body)) {
        return { kind: 'decline', characters: [p.swapWith], windowId: p.seq };
      }
      if (/^(我)?(同意|同意换位|同意交换|换位|换吧|换|可以换|可以|好|好的|行|没问题|来吧|ok|yes)[!！。.~～]*$/i.test(body)) {
        return { kind: 'use', characters: [p.swapWith], windowId: p.seq, choices: p.reactors.filter((r) => r.character === p.swapWith) };
      }
    }
    if (/换位|交换|位置/.test(clean)) {
      return { kind: 'question', characters: [p.swapWith], windowId: p.seq };
    }
    return undefined;
  }

  const myOptions = p.reactors.filter((r) => listed.includes(r.character));

  // 先检查是否有明确的「使用反应」分句（避免「不用尖刻言语，我开护盾术」被误判为整句拒绝）
  const explicitByChar = new Map<string, ReactorOption[]>();
  const addExplicit = (opt: ReactorOption): void => {
    const arr = explicitByChar.get(opt.character) ?? [];
    if (!arr.some((x) => x.reaction === opt.reaction)) arr.push(opt);
    explicitByChar.set(opt.character, arr);
  };
  for (const clause of clauses) {
    // 逗号切分支持同句双角色宣告（如「Kriv 尖刻言语，丛云开护盾术」）
    const subClauses = clause.split(/[，,]/).map((s) => s.trim()).filter(Boolean);
    let matchedInWhole = false;
    for (const opt of myOptions) {
      if (clauseExplicitlyUsesOption(clause, opt, p.kind === 'move')) {
        addExplicit(opt);
        matchedInWhole = true;
      }
    }
    if (!matchedInWhole && subClauses.length > 1) {
      for (const sub of subClauses) {
        for (const opt of myOptions) {
          if (clauseExplicitlyUsesOption(sub, opt, p.kind === 'move')) addExplicit(opt);
        }
      }
    }
  }
  const unambiguousChoices: ReactorOption[] = [];
  let hasAmbiguousSameChar = false;
  for (const opts of explicitByChar.values()) {
    if (opts.length === 1) unambiguousChoices.push(opts[0]!);
    else if (opts.length > 1) hasAmbiguousSameChar = true;
  }
  if (unambiguousChoices.length > 0 && !hasAmbiguousSameChar) {
    return {
      kind: 'use',
      characters: unambiguousChoices.map((o) => o.character),
      windowId: p.seq,
      choices: unambiguousChoices,
    };
  }

  // 唯一可选项的简洁肯定口语（如「用」「用吧」「开了」「好，用」「用，直接放在伤害骰上」）
  if (myOptions.length === 1) {
    const only = myOptions[0]!;
    for (const clause of clauses) {
      if (QUESTION_CLAUSE_RE.test(clause)) continue;
      const body = stripCharacterPrefix(clause, only.character);
      if (NEGATED_USE_RE.test(body)) continue;
      if (/^(?:(?:好|好的|嗯|行|那|那我)[，,、\s]*)?(?:我)?(?:这次|这下)?(?:要|想|决定|直接|立刻|赶紧)?(?:用|使用|开|交|放|施放|发动|来)(?:吧|了|啊|呀|个|一下)?(?=[!！。.，,、：:\s~～\d]|$)/.test(body)) {
        return { kind: 'use', characters: [only.character], windowId: p.seq, choices: [only] };
      }
    }
  }

  // 明确拒绝口语（需属于待答名单；裸「没 / 没有 / 算了」仍返回 undefined 防闲聊误判）
  if (!allQuestion && listed.length > 0) {
    if (DECLINE_HEAD.test(clean)) return { kind: 'decline', characters: listed, windowId: p.seq };
    const declinedSpecific = listed.filter((name) => {
      const body = stripCharacterPrefix(clean, name);
      return body !== clean && DECLINE_HEAD.test(body);
    });
    if (declinedSpecific.length > 0) return { kind: 'decline', characters: declinedSpecific, windowId: p.seq };
    // 带技能名的明确拒绝（如「不用护盾术」「这次不开护盾了」「我不用尖刻言语」）
    const declinedBySkill = [...new Set(myOptions.filter((opt) => {
      const body = stripCharacterPrefix(clean, opt.character);
      const hit = findReactionHit(body, opt.reaction);
      if (hit === undefined) return false;
      const before = body.slice(0, hit.index).trim();
      const after = body.slice(hit.index + hit.alias.length).trim();
      return /^(?:(?:好|嗯|那|我|咱|这次|这轮|这下)[，,、\s]*)*(?:不用|不开|不放|不交|不施放|不发动|别用|别开|不要用|不要开)$/.test(before)
        && /^(?:了|吧|啊|呀|[，,、：:\s].{0,20})?[。.!！~～]*$/.test(after);
    }).map((o) => o.character))];
    if (declinedBySkill.length > 0) return { kind: 'decline', characters: declinedBySkill, windowId: p.seq };
  }

  // 未命中明确同意/拒绝时，仅在提及反应相关词或含混裸动词时识别为「反应讨论」
  const named = mine.some((ch) => reactionsOf(ch).some((r) => findReactionHit(clean, r.name) !== undefined))
    || myOptions.some((r) => findReactionHit(clean, r.reaction) !== undefined);
  const multiOptionBareUse = !allQuestion && myOptions.length > 1
    && /^(?:(?:好|好的|嗯|行|那|那我)[，,、\s]*)?(?:我)?(?:这次|这下)?(?:要|想|决定)?(?:用|使用|开|交|放|施放|发动)(?:吧|了)?(?=[!！。.，,、：:\s~～]|$)/.test(clean);
  if (!named && !GENERIC_REACTION.test(clean) && !multiOptionBareUse && !hasAmbiguousSameChar) return undefined;
  return { kind: 'question', characters: listed, windowId: p.seq };
}

export function recordReactionReply(c: Campaign, senderId: string, reply: ReactionReply, messageId: string): ReactionReply {
  const p = reactionWindow(c);
  if (p === undefined || p.seq !== reply.windowId) return { ...reply, grants: [] };
  const sourceId = `message:${senderId}:${messageId}`;
  if (p.reactionReplyIds?.includes(sourceId)) return { ...reply, kind: 'question', grants: [] };
  (p.reactionReplyIds ??= []).push(sourceId);
  // 讨论也去重：补询问后，旧消息重投不能突然变成对新选项的授权。
  if (reply.kind === 'question') return { ...reply, grants: [] };
  const grants: ReactorOption[] = [];
  const accepted: string[] = [];
  for (const name of reply.characters) {
    if (p.used.some((r) => r.by === name)) continue;
    const choice = reply.choices?.find((r) => r.character === name);
    if (reply.kind === 'use' && choice === undefined) continue;
    const grant = chooseReaction(c, p, senderId, name, reply.kind === 'use' ? choice!.reaction : undefined);
    accepted.push(name);
    if (grant !== undefined) grants.push(grant);
  }
  if (accepted.length === 0) return { ...reply, kind: 'question', grants, issue: '这次反应已经结算，不能事后改成不用；若确需回退，请核对后用 dnd_undo。' };
  return { ...reply, characters: accepted, grants };
}

/** 接在玩家消息后面的系统标记：没带 (@you) 也算数，也不是新的回合行动 */
export function reactionReplyNote(c: Campaign, reply: ReactionReply): string {
  const p = reactionWindow(c)!;
  const who = reply.characters.join('、');
  const what = describePending(p);
  if (reply.issue !== undefined) return `[系统 · 反应讨论] ${reply.issue}`;
  if (reply.kind === 'question' || (reply.kind === 'use' && (reply.grants?.length ?? 0) === 0)) {
    return `[系统 · 反应讨论] 这条涉及「${what}」，但没有新的使用授权。回答规则/澄清选择，不能凭这条扣资源或跳过反应。`;
  }
  if (reply.kind === 'decline') {
    if (p.kind === 'move' && p.swapWith !== undefined) {
      return `[系统 · 换位确认] ${who} 本人明确不同意交换站位；已由服务器记下。调用 dnd_apply target=${p.target} settle=true 结束本次换位请求（停在原位）。`;
    }
    return `[系统 · 待结算] ${who} 本人明确选择不用；已由服务器记下并撤销旧授权。这是「${what}」的答复，不是回合行动；都答复了再 dnd_apply target=${p.target} settle=true。`;
  }
  const otherUnclaimed = waitingOn(p).filter((name) =>
    !reply.characters.includes(name)
    && !p.claimed.some((r) => r.character === name && typeof r.authorization === 'string' && r.authorization.length > 0),
  );
  const coexistWarn = otherUnclaimed.length > 0
    ? ` ⚠️ 窗口内还有 ${otherUnclaimed.join('、')} 尚未表态（多个反应如尖刻言语与护盾术可共存叠加）：请先只结算本次反应并播报改后局面，切勿传 settle=true，也严禁替 ${otherUnclaimed.join('、')} 传 decline！`
    : '';
  if (p.kind === 'move') {
    if (p.swapWith !== undefined) {
      return `[系统 · 换位确认] ${who} 本人已同意与 ${p.target} 交换站位（不消耗反应）；直接调用 dnd_apply target=${p.target} settle=true 完成换位结算。`;
    }
    const grant = reply.grants![0]!;
    return `[系统 · 借机] 本人已授权「${grant.reaction}」：用 dnd_check character=${grant.character} type=attack target=${p.target} reaction=true authorization="${grant.authorization}" 结算；所有人答复并结算完后 dnd_apply target=${p.target} settle=true 继续移动。${coexistWarn}`;
  }
  return `[系统 · 待结算] 这条按对「${what}」那笔的反应处理（没带 @ 也算），不是新的回合行动，也不要 next：`
    + reply.grants!.map((g) => (isCounterspellReaction(g.reaction)
      ? `用 dnd_apply target=${p.target} reaction={by:"${g.character}", name:"${g.reaction}", authorization:"${g.authorization}", slot_level, spend} 结算法术反制。`
      : p.kind === 'spell' && isShieldReaction(g.reaction)
        ? `用 dnd_apply target=${p.target} reaction={by:"${g.character}", name:"${g.reaction}", authorization:"${g.authorization}", spend} 挡下魔法飞弹。`
        : `用 dnd_apply target=${p.target} reaction={by:"${g.character}", name:"${g.reaction}", authorization:"${g.authorization}", attack_mod/ac_mod/damage_mod 或 reroll:"d20", spend} 改数值。`)).join(' ')
    + coexistWarn;
}

/** 这个反应会不会占掉角色本轮的反应：导引打击这类是自己攻击时用的，不算 */
export function consumesReaction(c: Campaign, p: PendingRoll, by: string, name: string): boolean {
  return !(p.kind === 'attack' && by === p.attacker && reactionsOf(requireCharacter(c, by)).some((r) => r.name === name && r.when === 'attacking'));
}

export function findReactor(
  c: Campaign,
  p: PendingRoll,
  name: string,
  reactionName: string,
  options: { dmOverride?: boolean } = {},
): Character {
  const ch = findCharacter(c, name);
  if (ch === undefined) throw new Error(`找不到角色「${name}」`);
  if (c.initiative !== undefined && !inInitiative(c, ch.name)) throw new Error(`${ch.name} 不在当前战斗的参战名单里，不能结算反应`);
  if (p.declined.includes(ch.name)) {
    if (options.dmOverride === true) {
      p.declined = p.declined.filter((n) => n !== ch.name);
    } else {
      throw new Error(`${ch.name} 本人已选择不用，不能结算反应或扣资源（确需由 DM 覆盖请传 dm_override=true）`);
    }
  }
  if (p.used.some((r) => r.by === ch.name && sameReactionName(r.name, reactionName))) throw new Error(`${ch.name} 已经对这笔用过「${reactionName}」`);
  const blocked = consumesReaction(c, p, ch.name, reactionName) ? reactionBlocked(c, ch.name) : undefined;
  if (blocked !== undefined) throw new Error(blocked);
  if (!canReact(ch)) throw new Error(`${ch.name} 现在做不了反应`);
  return ch;
}

/**
 * 攻击重掷后成败变了：按新结果重算谁能反应。已经答复过的和 DM 点名的留着，
 * 不再适用的（没中了，尖刻言语就没得用）去掉。返回新加进来的人，有新人要重开窗口。
 */
export function refreshReactors(c: Campaign, p: PendingAttack): ReactorOption[] {
  const attacker = findCharacter(c, p.attacker);
  const target = findCharacter(c, p.target);
  if (attacker === undefined || target === undefined) return [];
  const answered = new Set([...p.declined, ...p.used.map((u) => u.by), ...p.claimed.map((o) => o.character)]);
  const keep = p.reactors.filter((r) => r.manual === true || answered.has(r.character));
  const fresh = eligibleReactors(c, attacker, target, { hit: pendingHit(p), crit: p.crit, natural: p.natural, ...(p.damageType !== undefined ? { damageType: p.damageType } : {}) })
    .filter((r) => !answered.has(r.character) && !keep.some((k) => k.character === r.character && k.reaction === r.reaction));
  const before = new Set(p.reactors.map((r) => `${r.character}·${r.reaction}`));
  p.reactors = [...keep, ...fresh];
  return fresh.filter((r) => !before.has(`${r.character}·${r.reaction}`));
}

/**
 * 改命中阶段全部答复后，若最终仍命中且造成伤害，解锁目标的「受伤后反应」（迷雾逃生、炼狱叱喝等）。
 */
export function unlockDamagedReactors(c: Campaign, p: PendingAttack): ReactorOption[] {
  if (p.countered === true || !pendingHit(p) || (p.rawDamage !== undefined && Math.max(0, p.rawDamage + p.damageMod) <= 0)) return [];
  const attacker = findCharacter(c, p.attacker);
  const target = findCharacter(c, p.target);
  if (attacker === undefined || target === undefined) return [];
  const answered = new Set([...p.declined, ...p.used.map((u) => u.by), ...p.claimed.map((o) => o.character)]);
  const existing = new Set(p.reactors.map((r) => `${r.character}·${r.reaction}`));
  const fresh = eligibleReactors(c, attacker, target, { hit: true, crit: p.crit, natural: p.natural, ...(p.damageType !== undefined ? { damageType: p.damageType } : {}) }, 'damaged')
    .filter((r) => !answered.has(r.character) && !existing.has(`${r.character}·${r.reaction}`));
  if (fresh.length > 0) p.reactors = [...p.reactors, ...fresh];
  return fresh;
}
