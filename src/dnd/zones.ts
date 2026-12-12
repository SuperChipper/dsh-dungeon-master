/**
 * 战场持续区域效果（BattleZone）与移动光环结算。
 *
 * 存储于 InitiativeState.zones：
 * - 随先攻轮次自动倒计时（tickOnTurnChange），到期自动移除；
 * - 绑定施法者专注（concentration=true）时，断专注自动同步移除；
 * - 战斗结束（endInitiative 清空 initiative）时 100% 自动清场，绝不污染永久房间场地图；
 * - 在 /dnd status 战斗图、ASCII 示意图与站位行中直观绘制，并与 move / nextTurn 实时联动结算。
 */
import type { BattleCell, Campaign, Character, HpChange } from './campaign.ts';
import { applyDamage } from './combat-effects.ts';
import { isOut, pushCombatLedger } from './combat-state.ts';
import { type ActiveState, activeEffectDefsFor, cellOfInCampaign, computeDefenseStateMod, isIncapacitated } from './conditions.ts';
import type { AuraHazardSpec, AuraHook, CustomEffectDef } from './custom-effects.ts';
import { type Roller, rollExpression } from './dice.ts';
import type { GridPoint3D } from './grid.ts';
import { ABILITY_NAMES, abilityModifier, parseAbility, proficiencyBonus } from './rules.ts';
import { DEFENSE_NAMES, resolveSaveEffect, saveDamage } from './save-effect.ts';
import { effectiveSpanOf, footprintDistanceFeet } from './size.ts';
import { type BattleZone, type ZoneTheme, roomGrid, zoneCoversFootprint, zonesAtFootprint, zonesInRoom } from './zone-geometry.ts';

export {
  type BattleZone, type ZoneTheme, type ZoneTrigger, isCellHeavilyObscured, isFootprintHeavilyObscured,
  zoneCoversCell, zoneCoversFootprint, zonesAtCell, zonesAtFootprint, zonesInRoom,
} from './zone-geometry.ts';

type ZonePreset = { theme: ZoneTheme } & Partial<Pick<BattleZone,
  'shape' | 'radius' | 'w' | 'h' | 'height' | 'concentration' | 'roundsLeft' | 'obscured' | 'difficult' |
  'damage' | 'damageType' | 'saveAbility' | 'onSave' | 'onFailConditions' | 'triggers' | 'perStep'
>>;

const PRESET_DARKNESS: ZonePreset = { shape: 'sphere', radius: 15, height: 15, concentration: true, roundsLeft: 100, obscured: 'darkness', theme: 'darkness' };
const PRESET_FOG_CLOUD: ZonePreset = { shape: 'sphere', radius: 20, height: 20, concentration: true, roundsLeft: 600, obscured: 'heavy', theme: 'fog' };
const PRESET_CLOUDKILL: ZonePreset = { shape: 'sphere', radius: 20, height: 20, concentration: true, roundsLeft: 100, obscured: 'heavy', damage: '5d8', damageType: '毒素', saveAbility: 'con', onSave: 'half', triggers: ['enter', 'turn_start'], theme: 'poison' };
const PRESET_STINKING_CLOUD: ZonePreset = { shape: 'sphere', radius: 20, height: 20, concentration: true, roundsLeft: 10, obscured: 'heavy', saveAbility: 'con', onFailConditions: ['失能'], triggers: ['turn_start'], theme: 'poison' };
const PRESET_WEB: ZonePreset = { shape: 'rect', w: 4, h: 4, height: 20, concentration: true, roundsLeft: 600, obscured: 'light', difficult: true, saveAbility: 'dex', onFailConditions: ['束缚'], triggers: ['enter', 'turn_start'], theme: 'nature' };
const PRESET_CLOUD_OF_DAGGERS: ZonePreset = { shape: 'rect', w: 1, h: 1, height: 5, concentration: true, roundsLeft: 10, damage: '4d4', damageType: '挥砍', triggers: ['enter', 'turn_start'], theme: 'radiant' };
const PRESET_MOONBEAM: ZonePreset = { shape: 'sphere', radius: 5, height: 40, concentration: true, roundsLeft: 10, damage: '2d10', damageType: '光耀', saveAbility: 'con', onSave: 'half', triggers: ['enter', 'turn_start'], theme: 'radiant' };
const PRESET_SPIKE_GROWTH: ZonePreset = { shape: 'sphere', radius: 20, height: 5, concentration: true, roundsLeft: 100, difficult: true, damage: '2d4', damageType: '穿刺', triggers: ['enter'], perStep: true, theme: 'nature' };
const PRESET_WALL_OF_FIRE: ZonePreset = { shape: 'rect', w: 12, h: 1, height: 20, concentration: true, roundsLeft: 10, obscured: 'heavy', damage: '5d8', damageType: '火焰', saveAbility: 'dex', onSave: 'half', triggers: ['enter', 'turn_end'], theme: 'fire' };
const PRESET_SILENCE: ZonePreset = { shape: 'sphere', radius: 20, height: 20, concentration: true, roundsLeft: 100, onFailConditions: ['耳聋'], triggers: ['enter', 'turn_start'], theme: 'fog' };
const PRESET_ENTANGLE: ZonePreset = { shape: 'rect', w: 4, h: 4, height: 5, concentration: true, roundsLeft: 10, difficult: true, theme: 'nature' };
const PRESET_SLEET_STORM: ZonePreset = { shape: 'sphere', radius: 40, height: 20, concentration: true, roundsLeft: 10, obscured: 'heavy', difficult: true, saveAbility: 'dex', onFailConditions: ['倒地'], triggers: ['enter', 'turn_start'], theme: 'frost' };
const PRESET_HUNGER_OF_HADAR: ZonePreset = { shape: 'sphere', radius: 20, height: 20, concentration: true, roundsLeft: 10, obscured: 'darkness', difficult: true, damage: '2d6', damageType: '寒冷', triggers: ['turn_start'], theme: 'darkness' };

const ZONE_PRESETS: Record<string, ZonePreset> = {
  黑暗术: PRESET_DARKNESS,
  darkness: PRESET_DARKNESS,
  云雾术: PRESET_FOG_CLOUD,
  'fog cloud': PRESET_FOG_CLOUD,
  毒雾: { shape: 'sphere', radius: 20, height: 20, roundsLeft: 10, obscured: 'heavy', damageType: '毒素', saveAbility: 'con', onSave: 'half', triggers: ['enter', 'turn_start'], theme: 'poison' },
  死云术: PRESET_CLOUDKILL,
  cloudkill: PRESET_CLOUDKILL,
  臭云术: PRESET_STINKING_CLOUD,
  'stinking cloud': PRESET_STINKING_CLOUD,
  蛛网术: PRESET_WEB,
  web: PRESET_WEB,
  匕首之云: PRESET_CLOUD_OF_DAGGERS,
  匕首云: PRESET_CLOUD_OF_DAGGERS,
  'cloud of daggers': PRESET_CLOUD_OF_DAGGERS,
  月华之光: PRESET_MOONBEAM,
  月光束: PRESET_MOONBEAM,
  moonbeam: PRESET_MOONBEAM,
  荆棘丛生: PRESET_SPIKE_GROWTH,
  尖刺丛生: PRESET_SPIKE_GROWTH,
  荆棘生长: PRESET_SPIKE_GROWTH,
  'spike growth': PRESET_SPIKE_GROWTH,
  火墙术: PRESET_WALL_OF_FIRE,
  火墙: PRESET_WALL_OF_FIRE,
  'wall of fire': PRESET_WALL_OF_FIRE,
  沉默术: PRESET_SILENCE,
  silence: PRESET_SILENCE,
  纠缠术: PRESET_ENTANGLE,
  entangle: PRESET_ENTANGLE,
  雪雨暴: PRESET_SLEET_STORM,
  雨夹雪: PRESET_SLEET_STORM,
  雨雪暴: PRESET_SLEET_STORM,
  'sleet storm': PRESET_SLEET_STORM,
  哈达之饥渴: PRESET_HUNGER_OF_HADAR,
  哈达饥渴: PRESET_HUNGER_OF_HADAR,
  'hunger of hadar': PRESET_HUNGER_OF_HADAR,
};

export function inferZoneTheme(name: string, damageType?: string, obscured?: BattleZone['obscured']): ZoneTheme {
  if (obscured === 'darkness' || /黑暗|暗影|深渊|darkness|hunger of hadar/i.test(name)) return 'darkness';
  if (/毒|酸|孢子|死云|臭云|poison|acid/i.test(`${name} ${damageType ?? ''}`)) return 'poison';
  if (/火|熔岩|烈焰|焚|fire/i.test(`${name} ${damageType ?? ''}`)) return 'fire';
  if (/光耀|月华|圣|阳炎|匕首之云|radiant/i.test(`${name} ${damageType ?? ''}`)) return 'radiant';
  if (/冰|寒|霜|雪|cold|frost/i.test(`${name} ${damageType ?? ''}`)) return 'frost';
  if (/蛛网|荆棘|藤蔓|植物|纠缠|泥|web|spike|entangle/i.test(name)) return 'nature';
  return 'fog';
}

function affectsSide(side: AuraHook['target'], source: Character | undefined, target: Character): boolean {
  // 无来源的持续区域按玩家一侧判定。
  const hostile = (source?.kind === 'monster') !== (target.kind === 'monster');
  return side === 'all' || (side === 'enemies' ? hostile : !hostile);
}

export function zoneAffectsCharacter(c: Campaign, zone: BattleZone, ch: Character): boolean {
  if (!zone.targetSide || zone.targetSide === 'all') return true;
  const source = c.characters.find((x) => x.name === zone.source);
  return affectsSide(zone.targetSide, source, ch);
}

export type BattleZoneInput = Pick<BattleZone, 'name' | 'x' | 'y'> &
  Partial<Omit<BattleZone, 'saveAbility' | 'roundsLeft' | 'theme'>> & { saveAbility?: string; rounds?: number };

export function createBattleZoneInput(
  raw: BattleZoneInput & { room: string },
  seqHint = 1,
): BattleZone {
  const name = raw.name.trim();
  if (!name) throw new Error('zone 的 name 不能为空');
  const preset = ZONE_PRESETS[name] ?? ZONE_PRESETS[name.toLowerCase()];
  const shape = raw.shape ?? (raw.w !== undefined || raw.h !== undefined ? 'rect' : (preset?.shape ?? 'sphere'));
  const radius = shape === 'sphere' ? (raw.radius ?? preset?.radius ?? 15) : undefined;
  if (radius !== undefined && (radius < 5 || radius % 5 !== 0)) {
    throw new Error('sphere 区域的 radius 必须是 5 的正整数倍（尺），如 5 / 10 / 15 / 20');
  }
  const w = shape === 'rect' ? Math.max(1, Math.trunc(raw.w ?? preset?.w ?? 2)) : undefined;
  const h = shape === 'rect' ? Math.max(1, Math.trunc(raw.h ?? preset?.h ?? 2)) : undefined;
  const height = raw.height ?? preset?.height ?? (radius ?? 20);
  const obscured = raw.obscured ?? preset?.obscured;
  const difficult = raw.difficult ?? preset?.difficult;
  const damage = raw.damage?.trim() || preset?.damage;
  const damageType = raw.damageType?.trim() || preset?.damageType;
  const saveAbility = raw.saveAbility !== undefined ? parseAbility(raw.saveAbility) : preset?.saveAbility;
  if (raw.saveAbility !== undefined && saveAbility === undefined) {
    throw new Error(`未知豁免属性「${raw.saveAbility}」`);
  }
  const onSave = raw.onSave ?? preset?.onSave ?? 'half';
  const onFailConditions = raw.onFailConditions ?? preset?.onFailConditions;
  const hasEffect = Boolean(damage || (onFailConditions && onFailConditions.length > 0));
  const triggers = raw.triggers ?? preset?.triggers ?? (hasEffect ? ['enter', 'turn_start'] : undefined);
  const perStep = raw.perStep ?? preset?.perStep;
  const concentration = raw.concentration ?? preset?.concentration;
  const roundsLeft = raw.rounds ?? preset?.roundsLeft;
  const theme = inferZoneTheme(name, damageType, obscured);
  const id = raw.id?.trim() || `${name}#${seqHint}`;

  return {
    id,
    name,
    room: raw.room,
    shape,
    x: raw.x,
    y: raw.y,
    ...(radius !== undefined ? { radius } : {}),
    ...(w !== undefined ? { w } : {}),
    ...(h !== undefined ? { h } : {}),
    height,
    ...(raw.source ? { source: raw.source } : {}),
    ...(concentration === true ? { concentration: true } : {}),
    ...(roundsLeft !== undefined && roundsLeft > 0 ? { roundsLeft } : {}),
    ...(raw.expires ? { expires: raw.expires } : {}),
    ...(obscured ? { obscured } : {}),
    ...(difficult === true ? { difficult: true } : {}),
    ...(damage ? { damage } : {}),
    ...(damageType ? { damageType } : {}),
    ...(saveAbility ? { saveAbility } : {}),
    ...(raw.saveDc !== undefined ? { saveDc: raw.saveDc } : {}),
    ...(hasEffect ? { onSave } : {}),
    ...(onFailConditions && onFailConditions.length > 0 ? { onFailConditions } : {}),
    ...(triggers && triggers.length > 0 ? { triggers } : {}),
    ...(perStep === true ? { perStep: true } : {}),
    ...(raw.targetSide && raw.targetSide !== 'all' ? { targetSide: raw.targetSide } : {}),
    theme,
  };
}

/** 区域判定保留精确 DC。例行输出仅允许展示来源明确的友方角色施法难度。 */
export function formatZoneSummary(z: BattleZone, c?: Campaign): string {
  const geom = z.shape === 'sphere'
    ? `(${z.x},${z.y})半径${z.radius ?? 15}尺`
    : `(${z.x}-${z.x + (z.w ?? 1) - 1},${z.y}-${z.y + (z.h ?? 1) - 1})`;
  const tags: string[] = [];
  if (z.obscured === 'darkness') tags.push('魔法黑暗/重度遮蔽');
  else if (z.obscured === 'heavy') tags.push('重度遮蔽');
  else if (z.obscured === 'light') tags.push('轻度遮蔽');
  if (z.difficult) tags.push('难行');
  const source = z.source && c?.characters.find((ch) => ch.name === z.source);
  const dc = source && source.kind !== 'monster' ? `DC${z.saveDc}` : '';
  const save = z.saveAbility && z.saveDc !== undefined ? `${dc}${ABILITY_NAMES[z.saveAbility]}豁免` : '';
  if (z.damage) {
    tags.push(`${save ? save + '·' : ''}${z.damage}${z.damageType ?? ''}${z.perStep ? '/5尺' : ''}`);
  } else if (z.onFailConditions?.length) {
    tags.push(`${save ? save + '失败' : ''}→${z.onFailConditions.join('+')}`);
  }
  if (z.roundsLeft !== undefined) tags.push(`剩${z.roundsLeft}轮`);
  if (z.concentration && z.source) tags.push(`${z.source}专注`);
  return `${z.name}${geom}${tags.length > 0 ? `[${tags.join('，')}]` : ''}`;
}

/** 给玩家看的区域简述（隐去怪物/陷阱未公开的精确 DC 数字） */
export function formatZonePlayerLegend(z: BattleZone): string {
  const tags: string[] = [];
  if (z.obscured === 'darkness') tags.push('魔法黑暗');
  else if (z.obscured === 'heavy') tags.push('重度遮蔽');
  if (z.difficult) tags.push('难行');
  if (z.damageType) tags.push(`${z.damageType}危险区`);
  else if (z.damage) tags.push('危险区');
  if (z.roundsLeft !== undefined && z.roundsLeft <= 20) tags.push(`剩${z.roundsLeft}轮`);
  return `${z.name}${tags.length > 0 ? `(${tags.join('·')})` : ''}`;
}

export function inferSpellSaveDc(caster: Character): number {
  const cls = caster.className ?? '';
  let mod = Math.max(
    abilityModifier(caster.abilities.int),
    abilityModifier(caster.abilities.wis),
    abilityModifier(caster.abilities.cha),
  );
  if (/牧师|德鲁伊|游侠|cleric|druid|ranger/i.test(cls)) mod = abilityModifier(caster.abilities.wis);
  else if (/法师|奇械师|wizard|artificer/i.test(cls)) mod = abilityModifier(caster.abilities.int);
  else if (/圣武士|吟游诗人|术士|邪术师|paladin|bard|sorcerer|warlock/i.test(cls)) mod = abilityModifier(caster.abilities.cha);
  return 8 + proficiencyBonus(caster.level) + mod;
}

function formatHpBrief(change: HpChange): string {
  const events = change.events.length > 0 ? `（${change.events.join('、')}）` : '';
  if (change.wound !== undefined) return `${change.name} ${change.wound}${events}`;
  return `${change.name} HP ${change.before}→${change.after}/${change.maxHp}${events}`;
}

function buildAuraDamageExpr(hazard: AuraHazardSpec, slotLevel?: number): string {
  if (!hazard.upcastPerSlot || hazard.baseSlot === undefined || slotLevel === undefined || slotLevel <= hazard.baseSlot) {
    return hazard.damageDice;
  }
  const diff = slotLevel - hazard.baseSlot;
  const mBase = /^(\d+)d(\d+)$/i.exec(hazard.damageDice.trim());
  const mUp = /^(\d+)d(\d+)$/i.exec(hazard.upcastPerSlot.trim());
  if (mBase !== null && mUp !== null && mBase[2] === mUp[2]) {
    return `${Number(mBase[1]) + diff * Number(mUp[1])}d${mBase[2]}`;
  }
  return [hazard.damageDice, ...Array.from({ length: diff }, () => hazard.upcastPerSlot!)].join('+');
}

function applyZoneToCharacter(
  c: Campaign,
  zone: BattleZone,
  target: Character,
  timingLabel: string,
  roller: Roller,
  globalEffects?: Record<string, CustomEffectDef>,
  stepMultiplier = 1,
): string | undefined {
  if (isOut(target) || !zoneAffectsCharacter(c, zone, target)) return undefined;
  const hasDamage = zone.damage !== undefined;
  const hasCond = (zone.onFailConditions?.length ?? 0) > 0;
  if (!hasDamage && !hasCond) return undefined;

  let expr = zone.damage;
  if (expr !== undefined && stepMultiplier > 1) {
    const m = /^(\d+)d(\d+)$/i.exec(expr.trim());
    expr = m !== null ? `${Number(m[1]) * stepMultiplier}d${m[2]}` : Array.from({ length: stepMultiplier }, () => expr!).join('+');
  }

  if (zone.saveAbility !== undefined && zone.saveDc !== undefined) {
    const res = resolveSaveEffect(c, {
      targets: [{ name: target.name }],
      ability: zone.saveAbility,
      dc: zone.saveDc,
      ...(expr !== undefined ? { damage: expr } : {}),
      ...(zone.damageType !== undefined ? { damageType: zone.damageType } : {}),
      onSave: zone.onSave ?? 'half',
      ...(zone.onFailConditions !== undefined ? { onFail: zone.onFailConditions } : {}),
      ...(zone.concentration === true && zone.source !== undefined ? { concentrationSource: zone.source } : {}),
      ...(globalEffects !== undefined ? { globalEffects } : {}),
      roller,
    });
    const o = res.outcomes[0];
    if (o === undefined || o.skipped !== undefined) return undefined;
    const verdict = o.saved ? '成功' : '失败';
    const dmgPart = o.damage !== undefined
      ? `，${o.defense !== undefined ? `${DEFENSE_NAMES[o.defense]} ` : ''}受 ${o.damage}${zone.damageType ? ` ${zone.damageType}` : ''}${o.change ? `（${formatHpBrief(o.change)}）` : ''}`
      : '';
    const condPart = o.conditions?.length ? `，陷入「${o.conditions.join('、')}」` : '';
    const line = `【区域·${zone.name}（${timingLabel}）】${target.name} ${ABILITY_NAMES[zone.saveAbility]}豁免 ${o.detail ?? ''} → ${verdict}${dmgPart}${condPart}`;
    pushCombatLedger(c, line);
    return line;
  }

  if (expr !== undefined) {
    const rolled = rollExpression(expr, roller);
    const defMod = computeDefenseStateMod(target, zone.damageType, undefined, c, globalEffects);
    const finalDmg = saveDamage(rolled.total, false, 'half', defMod.defense);
    const change = finalDmg > 0 ? applyDamage(c, target.name, finalDmg, { damageType: zone.damageType, roller, globalEffects }) : undefined;
    const stepNote = stepMultiplier > 1 ? `（区域内移动 ${stepMultiplier * 5} 尺）` : '';
    const line = `【区域·${zone.name}（${timingLabel}）】${stepNote}${target.name} 受伤害 ${rolled.detail}${defMod.defense !== undefined ? `（${DEFENSE_NAMES[defMod.defense]}→${finalDmg}）` : ''} ${zone.damageType ?? ''}${change ? `；${formatHpBrief(change)}` : ''}`;
    pushCombatLedger(c, line);
    return line;
  }
  return undefined;
}

function canEmitAura(ch: Character): boolean {
  return ch.hp > 0 && !isOut(ch) && !isIncapacitated(ch);
}

interface DomainAura {
  caster: Character;
  name: string;
  aura: AuraHook;
  radius: number;
  state?: ActiveState;
}

/** 只枚举影响移动或造成伤害的领域。豁免加值型光环由条件模块结算。 */
function* domainsOf(c: Campaign, caster: Character, globalEffects?: Record<string, CustomEffectDef>): Generator<DomainAura> {
  for (const { def, state } of activeEffectDefsFor(caster, c.customEffects, globalEffects)) {
    const aura = def.aura;
    if (aura?.hazard === undefined && aura?.slowFactor === undefined) continue;
    const radius = caster.level >= 18 && aura.radiusAt18 !== undefined ? aura.radiusAt18 : aura.radius;
    yield { caster, name: def.name, aura, radius, state };
  }
}

/** 逐个读取施法者，避免前一个效果改变战局后仍使用提前收集的光环快照。 */
function* roomAuras(
  c: Campaign, room: string, globalEffects?: Record<string, CustomEffectDef>,
  target?: Character, include?: (ch: Character) => boolean,
) {
  for (const caster of c.characters) {
    if (caster.name === target?.name || !canEmitAura(caster) || include?.(caster) === false) continue;
    const cell = cellOfInCampaign(c, caster);
    if (cell?.room !== room) continue;
    const span = effectiveSpanOf(caster);
    for (const effect of domainsOf(c, caster, globalEffects)) {
      if (target && !affectsSide(effect.aura.target, caster, target)) continue;
      yield { effect, cell, span };
    }
  }
}

function* aurasAt(
  c: Campaign, target: Character, room: string, at: GridPoint3D, targetSpan: number,
  globalEffects?: Record<string, CustomEffectDef>, prev?: GridPoint3D,
) {
  const grid = roomGrid(c, room);
  for (const { effect, cell, span } of roomAuras(c, room, globalEffects, target)) {
    if (prev && footprintDistanceFeet(prev, targetSpan, cell, span, grid) <= effect.radius) continue;
    if (footprintDistanceFeet(at, targetSpan, cell, span, grid) <= effect.radius) yield effect;
  }
}

function applyHazardAuraToCharacter(
  c: Campaign,
  effect: DomainAura,
  target: Character,
  timingLabel: string,
  roller: Roller,
  globalEffects?: Record<string, CustomEffectDef>,
): string | undefined {
  const { caster, name: auraName, aura: { hazard }, state } = effect;
  if (hazard === undefined || isOut(target)) return undefined;
  const dc = state?.saveDc ?? inferSpellSaveDc(caster);
  const expr = buildAuraDamageExpr(hazard, state?.slotLevel);
  const res = resolveSaveEffect(c, {
    targets: [{ name: target.name }],
    ability: hazard.saveAbility,
    dc,
    damage: expr,
    damageType: hazard.damageType,
    onSave: hazard.halfOnSave === false ? 'none' : 'half',
    ...(globalEffects !== undefined ? { globalEffects } : {}),
    roller,
  });
  const o = res.outcomes[0];
  if (o === undefined || o.skipped !== undefined) return undefined;
  const verdict = o.saved ? '成功' : '失败';
  const dmgPart = o.damage !== undefined
    ? `，${o.defense !== undefined ? `${DEFENSE_NAMES[o.defense]} ` : ''}受 ${o.damage} ${hazard.damageType}${o.change ? `（${formatHpBrief(o.change)}）` : ''}`
    : '';
  const line = `【光环·${auraName}（${caster.name}·${timingLabel}）】${target.name} ${ABILITY_NAMES[hazard.saveAbility]}豁免 ${o.detail ?? ''} → ${verdict}${dmgPart}`;
  pushCombatLedger(c, line);
  return line;
}

/** 计算某一格（或多格占地）因持续区域（蛛网/荆棘）或敌方减速光环（灵体卫士）产生的移动力倍率 */
export function extraCellCostMultiplier(
  c: Campaign,
  mover: Character,
  at: GridPoint3D,
  room: string,
  globalEffects?: Record<string, CustomEffectDef>,
  moverSpan = effectiveSpanOf(mover),
): number {
  let mult = zonesAtFootprint(c, room, at, moverSpan).some((z) => z.difficult && zoneAffectsCharacter(c, z, mover)) ? 2 : 1;
  for (const { aura } of aurasAt(c, mover, room, at, moverSpan, globalEffects)) {
    if (aura.slowFactor !== undefined) mult = Math.max(mult, 2, Math.round(1 / aura.slowFactor));
  }
  return mult;
}

/** 寻路与拆分移动的纯查询。只有每步生效的区域会在起点已处于其中时重复提示。 */
export function stepHazardNamesAt(
  c: Campaign,
  mover: Character,
  prev: GridPoint3D,
  next: GridPoint3D,
  room: string,
  globalEffects?: Record<string, CustomEffectDef>,
  moverSpan = effectiveSpanOf(mover),
): string[] {
  const grid = roomGrid(c, room);
  const names = new Set<string>();
  for (const zone of zonesInRoom(c, room)) {
    if (zone.damage === undefined && !zone.onFailConditions?.length) continue;
    if (!zoneAffectsCharacter(c, zone, mover)) continue;
    if (!zone.perStep && zoneCoversFootprint(zone, prev, moverSpan, grid)) continue;
    if (zoneCoversFootprint(zone, next, moverSpan, grid)) names.add(zone.name);
  }
  for (const { caster, name, aura } of aurasAt(c, mover, room, next, moverSpan, globalEffects, prev)) {
    if (aura.hazard) names.add(`${caster.name}的${name}`);
  }
  return [...names];
}

/** 覆盖目标占地的所有区域和领域，包括遮蔽、难行及危害。 */
export function domainNamesAtCell(
  c: Campaign,
  mover: Character,
  at: GridPoint3D,
  room: string,
  globalEffects?: Record<string, CustomEffectDef>,
  moverSpan = effectiveSpanOf(mover),
): string[] {
  const names = new Set<string>();
  for (const zone of zonesAtFootprint(c, room, at, moverSpan)) {
    if (zoneAffectsCharacter(c, zone, mover)) names.add(zone.name);
  }
  for (const { caster, name } of aurasAt(c, mover, room, at, moverSpan, globalEffects)) {
    names.add(`${caster.name}的${name}`);
  }
  return [...names];
}

/** 当前房间是否存在持续战场区域或角色领域光环 */
export function hasActiveDomainsInRoom(
  c: Campaign,
  room: string,
  globalEffects?: Record<string, CustomEffectDef>,
): boolean {
  return zonesInRoom(c, room).length > 0 || !roomAuras(c, room, globalEffects).next().done;
}

/** 区域与光环都只计从外到内的跨越。逐格检查一次，包含中途离开又进入的情况。 */
function enters(path: readonly BattleCell[], covers: (cell: BattleCell) => boolean): boolean {
  let inside = covers(path[0]!);
  for (let i = 1; i < path.length; i++) {
    const next = covers(path[i]!);
    if (!inside && next) return true;
    inside = next;
  }
  return false;
}

/** 移动落位后：结算沿途踩入的持续区域伤害，以及进入/扫过的灵体卫士类危害光环（每回合每目标限 1 次） */
export function settleMovementHazards(
  c: Campaign,
  mover: Character,
  path: readonly BattleCell[],
  roller: Roller,
  globalEffects?: Record<string, CustomEffectDef>,
  moverSpan = effectiveSpanOf(mover),
): string[] {
  if (c.initiative === undefined || path.length < 2) return [];
  const state = c.initiative;
  const room = path[0]!.room;
  const grid = roomGrid(c, room);
  const logs: string[] = [];

  // 1. 持续战场区域（BattleZone）
  for (const zone of zonesInRoom(c, room)) {
    if (!zone.triggers?.includes('enter')) continue;
    if (isOut(mover)) break;
    const covers = (step: BattleCell) => zoneCoversFootprint(zone, step, moverSpan, grid);
    if (zone.perStep === true) {
      const stepsIn = path.slice(1).filter(covers).length;
      if (stepsIn > 0) {
        const line = applyZoneToCharacter(c, zone, mover, '移动穿行', roller, globalEffects, stepsIn);
        if (line !== undefined) logs.push(line);
      }
      continue;
    }
    const key = `${zone.id}->${mover.name}`;
    if (state.zoneTriggered?.includes(key) || !enters(path, covers)) continue;
    (state.zoneTriggered ??= []).push(key);
    const line = applyZoneToCharacter(c, zone, mover, '踏入区域', roller, globalEffects);
    if (line !== undefined) logs.push(line);
  }

  // 两种移动共用同一条触发记录。无论谁在走，都按移动者的逐步占地与静止一方的距离判定。
  function crossAura(effect: DomainAura, target: Character, cell: BattleCell, span: number): void {
    if (!effect.aura.hazard) return;
    const key = `${effect.caster.name}:${effect.name}->${target.name}`;
    if (state.auraTriggered?.includes(key)) return;
    if (!enters(path, (step) => footprintDistanceFeet(step, moverSpan, cell, span, grid) <= effect.radius)) return;
    (state.auraTriggered ??= []).push(key);
    const timing = target === mover ? '踏入光环' : '光环扫过';
    const line = applyHazardAuraToCharacter(c, effect, target, timing, roller, globalEffects);
    if (line !== undefined) logs.push(line);
  }

  // 2a. 先结算移动者踏入其他人的危害光环。
  for (const { effect, cell, span } of roomAuras(c, room, globalEffects, mover)) {
    if (isOut(mover)) break;
    crossAura(effect, mover, cell, span);
  }

  // 2b. 仍能维持光环时，才结算移动者扫过的目标。倒地但未死的目标仍可能受伤。
  if (!canEmitAura(mover)) return logs;
  for (const effect of domainsOf(c, mover, globalEffects)) {
    if (!effect.aura.hazard) continue;
    for (const target of c.characters) {
      if (target.name === mover.name || isOut(target)) continue;
      if (!affectsSide(effect.aura.target, mover, target)) continue;
      const cell = cellOfInCampaign(c, target);
      if (cell?.room === room) crossAura(effect, target, cell, effectiveSpanOf(target));
    }
  }
  return logs;
}

/** 回合切换时（prevActor 结束回合 → nextActor 开始回合）：自动结算 turn_end 区域、turn_start 区域与敌方危害光环 */
export function settleTurnBoundaryHazards(
  c: Campaign,
  prevActor: string | undefined,
  nextActor: string,
  roller: Roller,
  globalEffects?: Record<string, CustomEffectDef>,
): string[] {
  if (c.initiative === undefined) return [];
  const logs: string[] = [];

  function applyZones(name: string, timing: 'turn_end' | 'turn_start') {
    const ch = c.characters.find((x) => x.name === name);
    if (!ch || isOut(ch)) return;
    const cell = cellOfInCampaign(c, ch);
    if (!cell) return;
    const span = effectiveSpanOf(ch);
    for (const zone of zonesAtFootprint(c, cell.room, cell, span)) {
      if (isOut(ch)) break;
      if (!zone.triggers?.includes(timing)) continue;
      const label = timing === 'turn_end' ? '回合结束' : '回合开始';
      const line = applyZoneToCharacter(c, zone, ch, label, roller, globalEffects);
      if (line !== undefined) logs.push(line);
    }
    return { ch, cell, span };
  }

  if (prevActor !== undefined && prevActor !== nextActor) applyZones(prevActor, 'turn_end');
  const next = applyZones(nextActor, 'turn_start');
  if (!next) return logs;
  const { ch, cell, span } = next;
  for (const effect of aurasAt(c, ch, cell.room, cell, span, globalEffects)) {
    if (isOut(ch)) break;
    const line = applyHazardAuraToCharacter(c, effect, ch, '回合开始', roller, globalEffects);
    if (line !== undefined) logs.push(line);
  }
  return logs;
}

export interface VisualAuraRing {
  caster: string;
  name: string;
  x: number;
  y: number;
  /** 施法者水平占地边长（格数，默认 1） */
  span?: number;
  radius: number;
  theme: ZoneTheme;
}

/** 供战斗地图绘制移动式角色光环（如灵体卫士 15 尺光环） */
export function activeVisualAurasInRoom(
  c: Campaign,
  room: string,
  visible: (ch: Character) => boolean = () => true,
  globalEffects?: Record<string, CustomEffectDef>,
): VisualAuraRing[] {
  const rings: VisualAuraRing[] = [];
  for (const { effect, cell, span } of roomAuras(c, room, globalEffects, undefined, visible)) {
    const { caster, name, radius, aura } = effect;
    if (!aura.hazard) continue;
    rings.push({
      caster: caster.name, name, x: cell.x, y: cell.y, ...(span > 1 ? { span } : {}), radius,
      theme: inferZoneTheme(name, aura.hazard.damageType),
    });
  }
  return rings;
}
