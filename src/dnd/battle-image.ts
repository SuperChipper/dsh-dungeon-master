/**
 * 发给玩家的战斗图：一个房间的场地图 + 每个人的站位。
 *
 * 群里以前只有代码块里的字符网格（# 是墙、+ 是门、字母是人），手机上常错行，玩家要对着图例数格子。
 * 有书里的底图（BattleMap.art）就裁出这间屋、按格叠上人；没有就把场地图画成一张干净的格子图。
 * 规则（移动、借机、触及）仍然只看 areas，底图只是给人看的；模型看的照旧是字符网格。
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { resolveAdventureImagePath } from './adaptation.ts';
import type { Adventure } from './adventure.ts';
import { cellOf, hiddenFromPlayers, mapOf, mountOf } from './battlefield.ts';
import type { Campaign, Character } from './campaign.ts';
import { isOut } from './campaign.ts';
import { normalizeCondition } from './conditions.ts';
import { type CustomEffectDef, resolveEffectDef } from './custom-effects.ts';
import {
  hexDistanceCells,
  hexFootprintCells,
  hexFootprintCount,
  hexNeighbors,
} from './grid.ts';
import { type CreatureSize, SIZE_NAMES, effectiveSizeOf, effectiveSpanOf, footprintDistanceFeet } from './size.ts';
import { type BattleMap, areaAt, areaName } from './terrain.ts';
import {
  type BattleZone,
  type VisualAuraRing,
  type ZoneTheme,
  activeVisualAurasInRoom,
  zonesInRoom,
} from './zones.ts';
import { loadSharp } from '../shared/sharp.ts';
import { esc } from './map-render.ts';

/** 输出图上一格的像素：手机上一格放得下一个字 */
const CELL = 48;
/** 左边和上边留给坐标数字 */
const MARGIN = 24;
const TITLE_H = 40;
const FONT = "'Microsoft YaHei','PingFang SC','Noto Sans CJK SC','Source Han Sans SC',sans-serif";

export interface Token {
  name: string;
  label: string;
  x: number;
  y: number;
  z?: number;
  /** 生物体型与水平占地格数（默认中型 1×1；大型 2×2、巨型 3×3、超巨型 4×4） */
  size?: CreatureSize;
  span?: number;
  kind: 'pc' | 'npc' | 'monster';
  down: boolean;
  current: boolean;
  hp: number;
  maxHp: number;
  tempHp: number;
  /** 当前生效的正面增益状态名（用于在角色棋子外画蓝圈） */
  buffs?: string[];
  /** 当前生效的负面减益/受控状态名（用于在角色棋子外画红圈） */
  debuffs?: string[];
  /** 棋子底部紧凑状态角标文字（如「倒地」「失能」「麻痹」「祝·盾」「倒·咒」） */
  badge?: string;
  /** 正在骑乘的坐骑名称（绘制在坐骑上层并附「骑」角标） */
  mounted?: string;
}

interface StateShortMeta {
  two: string;
  one: string;
  prio: number;
}

const DEBUFF_SHORT: Readonly<Record<string, StateShortMeta>> = {
  昏迷: { two: '昏迷', one: '昏', prio: 100 },
  麻痹: { two: '麻痹', one: '麻', prio: 99 },
  震慑: { two: '震慑', one: '震', prio: 98 },
  石化: { two: '石化', one: '石', prio: 97 },
  人类定身术: { two: '定身', one: '定', prio: 96 },
  怪物定身术: { two: '定身', one: '定', prio: 96 },
  催眠图纹: { two: '催眠', one: '眠', prio: 95 },
  放逐术: { two: '放逐', one: '逐', prio: 94 },
  失能: { two: '失能', one: '失', prio: 93 },
  倒地: { two: '倒地', one: '倒', prio: 90 },
  束缚: { two: '束缚', one: '束', prio: 85 },
  蛛网术: { two: '束缚', one: '网', prio: 84 },
  纠缠术: { two: '纠缠', one: '缠', prio: 84 },
  擒抱: { two: '擒抱', one: '擒', prio: 82 },
  失明: { two: '失明', one: '盲', prio: 80 },
  恐慌: { two: '恐慌', one: '恐', prio: 78 },
  恐惧术: { two: '恐慌', one: '恐', prio: 78 },
  魅惑: { two: '魅惑', one: '魅', prio: 76 },
  迟缓术: { two: '迟缓', one: '迟', prio: 75 },
  中毒: { two: '中毒', one: '毒', prio: 72 },
  挤压: { two: '挤压', one: '挤', prio: 70 },
  耳聋: { two: '耳聋', one: '聋', prio: 65 },
  妖火: { two: '妖火', one: '妖', prio: 64 },
  灾祸术: { two: '灾祸', one: '灾', prio: 62 },
  缩小术: { two: '缩小', one: '缩', prio: 61 },
  脆弱诅咒: { two: '邪咒', one: '咒', prio: 60 },
  咒剑诅咒: { two: '咒剑', one: '咒', prio: 60 },
  猎人印记: { two: '印记', one: '印', prio: 58 },
};

const BUFF_SHORT: Readonly<Record<string, StateShortMeta>> = {
  加速术: { two: '加速', one: '速', prio: 55 },
  隐形: { two: '隐形', one: '隐', prio: 54 },
  高等隐形: { two: '高隐', one: '隐', prio: 54 },
  狂暴: { two: '狂暴', one: '狂', prio: 52 },
  变形术: { two: '变形', one: '变', prio: 51 },
  灵体卫士: { two: '灵卫', one: '卫', prio: 50 },
  护盾术: { two: '护盾', one: '盾', prio: 49 },
  闪避: { two: '闪避', one: '避', prio: 48 },
  祝福术: { two: '祝福', one: '祝', prio: 46 },
  护盾信仰: { two: '圣盾', one: '盾', prio: 45 },
  神圣武器: { two: '圣武', one: '圣', prio: 44 },
  朦胧术: { two: '朦胧', one: '胧', prio: 43 },
  镜像术: { two: '镜像', one: '镜', prio: 43 },
  变巨术: { two: '变巨', one: '巨', prio: 42 },
  神恩: { two: '神恩', one: '恩', prio: 41 },
  飞行术: { two: '飞行', one: '飞', prio: 40 },
  躲藏: { two: '隐匿', one: '匿', prio: 40 },
  隐匿: { two: '隐匿', one: '匿', prio: 40 },
  防护善恶: { two: '防邪', one: '防', prio: 39 },
  防护毒素: { two: '防毒', one: '防', prio: 38 },
  战斗英姿: { two: '英姿', one: '姿', prio: 37 },
  灵体武器: { two: '灵武', one: '武', prio: 36 },
};

export function classifyTokenStates(
  c: Campaign,
  ch: Character,
  down: boolean,
  globalEffects?: Record<string, CustomEffectDef>,
): { buffs: string[]; debuffs: string[]; badge?: string } {
  if (down) {
    if (ch.kind !== 'monster' && ch.hp === 0 && !ch.conditions.includes('死亡')) {
      return {
        buffs: [],
        debuffs: [],
        badge: ch.conditions.includes('稳定') ? '稳定' : '濒死',
      };
    }
    return { buffs: [], debuffs: [] };
  }

  const rawNames: string[] = [
    ...ch.conditions,
    ...(ch.activeStates ?? []).map((s) => s.name),
    ...(c.initiative?.shielded?.includes(ch.name) ? ['护盾术'] : []),
    ...(c.initiative?.fightingSpirit?.includes(ch.name) ? ['战斗英姿'] : []),
  ];

  const seen = new Set<string>();
  const debuffItems: Array<{ name: string; two: string; one: string; prio: number }> = [];
  const buffItems: Array<{ name: string; two: string; one: string; prio: number }> = [];

  for (const raw of rawNames) {
    const trimmed = raw.trim();
    if (!trimmed || /^专注([:：]|$)/.test(trimmed)) continue;
    const norm = normalizeCondition(trimmed);
    if (norm === '死亡' || norm === '稳定' || seen.has(norm)) continue;
    seen.add(norm);

    if (DEBUFF_SHORT[norm] !== undefined) {
      debuffItems.push({ name: norm, ...DEBUFF_SHORT[norm]! });
      continue;
    }
    const exh = /^力竭([1-6])?$/.exec(norm);
    if (exh !== null) {
      debuffItems.push({ name: norm, two: exh[1] ? `竭${exh[1]}` : '力竭', one: '竭', prio: 74 });
      continue;
    }
    if (BUFF_SHORT[norm] !== undefined) {
      buffItems.push({ name: norm, ...BUFF_SHORT[norm]! });
      continue;
    }

    const st = ch.activeStates?.find((s) => normalizeCondition(s.name) === norm);
    const def = resolveEffectDef(norm, c.customEffects, globalEffects);
    const chars = [...norm];
    const fallbackTwo = chars.slice(0, 2).join('') || norm;
    const fallbackOne = chars[0] ?? '?';

    const isNegative =
      def?.hitRider?.markedTargetOnly === true
      || (def?.defenseMod?.vulnerable?.length ?? 0) > 0
      || def?.defenseMod?.attackerAdvantage === 'advantage'
      || def?.attackMod?.advantage === 'disadvantage'
      || def?.saveMod?.advantage === 'disadvantage'
      || (st?.acBonus !== undefined && st.acBonus < 0)
      || (st?.hitBonus !== undefined && st.hitBonus < 0)
      || /诅咒|印记|重伤|流血|减速|虚弱|燃烧|着火|灼烧|冰冻|麻痹|眩晕|禁锢|沉默|致盲|破甲|易伤|恶臭|疾病|腐化|压制/i.test(norm);

    const isPositive = !isNegative && (
      def !== undefined
      || (st?.acBonus !== undefined && st.acBonus > 0)
      || (st?.hitBonus !== undefined && st.hitBonus > 0)
      || (st?.riders?.length ?? 0) > 0
      || /祝福|护盾|加速|强化|鼓舞|激励|庇护|抗性|免疫|隐形|飞行|狂暴|圣光|增益|英勇|临时|闪避|镜像|朦胧|图腾|姿态|附魔/i.test(norm)
    );

    if (isPositive) {
      buffItems.push({ name: norm, two: fallbackTwo, one: fallbackOne, prio: 35 });
    } else {
      debuffItems.push({ name: norm, two: fallbackTwo, one: fallbackOne, prio: 56 });
    }
  }

  debuffItems.sort((a, b) => b.prio - a.prio);
  buffItems.sort((a, b) => b.prio - a.prio);
  const allSorted = [...debuffItems, ...buffItems].sort((a, b) => b.prio - a.prio);

  let badge: string | undefined;
  if (allSorted.length === 1) {
    badge = allSorted[0]!.two;
  } else if (allSorted.length === 2) {
    badge = `${allSorted[0]!.one}·${allSorted[1]!.one}`;
  } else if (allSorted.length >= 3) {
    badge = `${allSorted[0]!.one}·${allSorted[1]!.one}+${allSorted.length - 2}`;
  }

  return {
    buffs: buffItems.map((b) => b.name),
    debuffs: debuffItems.map((d) => d.name),
    ...(badge !== undefined ? { badge } : {}),
  };
}

/**
 * 图上每个人的标签：人用名字的第一个字，怪物再带上名字末尾的编号（「鼠2」）。
 * 撞了就多取一个字，免得两个「艾」分不清。
 */
export function tokenLabels(names: readonly { name: string; monster: boolean }[]): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const { name, monster } of names) {
    const chars = [...name.replace(/\d+$/, '')];
    const digits = monster ? (/(\d+)$/.exec(name)?.[1] ?? '') : '';
    let label = '';
    for (let n = 1; n <= Math.max(1, chars.length); n++) {
      label = chars.slice(0, n).join('') + digits;
      if (!used.has(label)) break;
    }
    used.add(label);
    result.set(name, label);
  }
  return result;
}

/** 这间屋里摆了位的人（visible 给玩家视角：藏起来的怪不画） */
export function roomTokens(
  c: Campaign,
  room: string,
  visible: (ch: Character) => boolean,
  globalEffects?: Record<string, CustomEffectDef>,
): Token[] {
  const current = c.initiative?.order[c.initiative.turn]?.name;
  const placed = c.characters.flatMap((ch) => {
    const cell = cellOf(c, ch);
    return cell !== undefined && cell.room === room && visible(ch) ? [{ ch, cell }] : [];
  });
  const labels = tokenLabels(placed.map(({ ch }) => ({ name: ch.name, monster: ch.kind === 'monster' })));
  return placed.map(({ ch, cell }) => {
    // 倒地（0 HP 在做死亡豁免）和死了都画成灰的：玩家一眼要看出谁需要救
    const down = isOut(ch) || ch.hp <= 0;
    const states = classifyTokenStates(c, ch, down, globalEffects);
    const size = effectiveSizeOf(ch);
    const span = effectiveSpanOf(ch);
    const mounted = down ? undefined : mountOf(c, ch.name)?.name;
    return {
      name: ch.name,
      label: labels.get(ch.name) ?? '?',
      x: cell.x,
      y: cell.y,
      ...(cell.z !== undefined && cell.z > 0 ? { z: cell.z } : {}),
      ...(size !== 'medium' ? { size } : {}),
      ...(span > 1 ? { span } : {}),
      kind: ch.kind === 'monster' ? 'monster' : (ch.kind === 'pc' ? 'pc' : 'npc'),
      down,
      current: ch.name === current,
      hp: ch.hp,
      maxHp: ch.maxHp,
      tempHp: ch.tempHp ?? 0,
      ...(states.buffs.length > 0 ? { buffs: states.buffs } : {}),
      ...(states.debuffs.length > 0 ? { debuffs: states.debuffs } : {}),
      ...(states.badge !== undefined ? { badge: states.badge } : {}),
      ...(mounted !== undefined ? { mounted } : {}),
    };
  });
}

const TOKEN_FILL = { pc: '#2f7dd4', npc: '#3a9a5b', monster: '#c8372d' } as const;

const ZONE_PALETTE: Record<ZoneTheme, { fill: string; stroke: string; text: string; opacity: number }> = {
  darkness: { fill: '#221238', stroke: '#a87bff', text: '#ede0ff', opacity: 0.54 },
  poison: { fill: '#1f6e2c', stroke: '#69f0ae', text: '#e8ffe9', opacity: 0.36 },
  fire: { fill: '#c63f17', stroke: '#ff8a50', text: '#fff2e6', opacity: 0.36 },
  radiant: { fill: '#c99714', stroke: '#ffe082', text: '#fff9db', opacity: 0.34 },
  frost: { fill: '#196496', stroke: '#80d8ff', text: '#e6f7ff', opacity: 0.36 },
  nature: { fill: '#5d6b24', stroke: '#c5e1a5', text: '#f4ffdf', opacity: 0.36 },
  fog: { fill: '#546e7a', stroke: '#cfd8dc', text: '#f5f8fa', opacity: 0.44 },
};

const HEX_R = 28;
const HEX_W = Math.sqrt(3) * HEX_R;
const HEX_ROW_H = 1.5 * HEX_R;
const HEX_MARGIN_L = 32;
const HEX_MARGIN_T = 26;
const HEX_PAD_R = 16;
const HEX_PAD_B = 16;

function battleCanvasSize(map: BattleMap): { width: number; height: number } {
  if (map.grid === 'hex') {
    const ox = HEX_MARGIN_L + HEX_W / 2;
    const oy = TITLE_H + HEX_MARGIN_T + HEX_R;
    const width = Math.ceil(ox + (map.width - 0.5) * HEX_W + (map.height > 1 ? HEX_W / 2 : 0) + HEX_PAD_R);
    const height = Math.ceil(oy + (map.height - 1) * HEX_ROW_H + HEX_R + HEX_PAD_B);
    return { width, height };
  }
  return {
    width: MARGIN + map.width * CELL,
    height: TITLE_H + MARGIN + map.height * CELL,
  };
}

function buildHexBattleSvg(
  map: BattleMap,
  tokens: readonly Token[],
  title: string,
  marks: readonly { name: string; x: number; y: number }[] = [],
  zones: readonly BattleZone[] = [],
  auras: readonly VisualAuraRing[] = [],
): string {
  const ox = HEX_MARGIN_L + HEX_W / 2;
  const oy = TITLE_H + HEX_MARGIN_T + HEX_R;
  const { width: W, height: H } = battleCanvasSize(map);
  const cxOf = (x: number, y: number): number => ox + x * HEX_W + ((y & 1) === 1 ? HEX_W / 2 : 0);
  const cyOf = (y: number): number => oy + y * HEX_ROW_H;
  const verts = (cx: number, cy: number, rad = HEX_R): Array<[number, number]> => {
    const pts: Array<[number, number]> = [];
    for (let k = 0; k < 6; k++) {
      const ang = ((60 * k - 90) * Math.PI) / 180;
      pts.push([cx + rad * Math.cos(ang), cy + rad * Math.sin(ang)]);
    }
    return pts;
  };
  const polyStr = (pts: readonly [number, number][]): string =>
    pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

  const drawClusterOutline = (
    cells: readonly { x: number; y: number }[],
    stroke: string,
    strokeWidth: number,
    dash?: string,
    opacity = 0.9,
  ): string => {
    const set = new Set(cells.map((c) => `${c.x},${c.y}`));
    const segs: string[] = [];
    for (const c of cells) {
      const vs = verts(cxOf(c.x, c.y), cyOf(c.y), HEX_R - 1.2);
      const nbs = hexNeighbors(c);
      for (let k = 0; k < 6; k++) {
        const nb = nbs[k]!;
        if (!set.has(`${nb.x},${nb.y}`)) {
          const [x1, y1] = vs[k]!;
          const [x2, y2] = vs[(k + 1) % 6]!;
          segs.push(
            `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${stroke}" stroke-opacity="${opacity}" stroke-width="${strokeWidth}" stroke-linecap="round"${dash !== undefined ? ` stroke-dasharray="${dash}"` : ''}/>`,
          );
        }
      }
    }
    return segs.join('');
  };

  const p: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`];
  p.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#1b1d22"/>`);
  p.push(`<text x="12" y="28" font-family="${FONT}" font-size="20" font-weight="bold" fill="#e8dcc0">${esc(title)}</text>`);
  if (W >= 340) {
    p.push(`<text x="${W - 12}" y="27" font-family="${FONT}" font-size="12" fill="#9ca3af" text-anchor="end">六边形宫格 · 5尺</text>`);
  }

  for (let x = 0; x < map.width; x++) {
    p.push(`<text x="${cxOf(x, 0).toFixed(1)}" y="${(TITLE_H + 17).toFixed(1)}" font-family="${FONT}" font-size="12.5" fill="#b8ad93" text-anchor="middle">${x}</text>`);
  }
  for (let y = 0; y < map.height; y++) {
    p.push(`<text x="${(HEX_MARGIN_L - 6).toFixed(1)}" y="${(cyOf(y) + 4.5).toFixed(1)}" font-family="${FONT}" font-size="12.5" fill="${(y & 1) === 1 ? '#988f79' : '#d2c7ac'}" text-anchor="end">${y}</text>`);
  }

  const objectGroups = new Map<string, { name: string; pts: Array<[number, number]> }>();
  for (let y = 0; y < map.height; y++) {
    for (let x = 0; x < map.width; x++) {
      const a = areaAt(map, { x, y });
      const cx = cxOf(x, y);
      const cy = cyOf(y);
      const pts = polyStr(verts(cx, cy, HEX_R));
      let fill = '#d9d2bf';
      let stroke = 'rgba(0,0,0,0.20)';
      let sw = 1;
      if (a?.kind === 'wall') {
        fill = '#3b3c42';
        stroke = '#28292e';
        sw = 1.2;
      } else if (a?.kind === 'outside') {
        fill = '#bdb6a4';
      } else if (a?.kind === 'door') {
        fill = '#9b6a3a';
        stroke = '#6b4422';
        sw = 2.4;
      } else if (a?.kind === 'difficult') {
        fill = '#b6c192';
        stroke = '#4e6b22';
        sw = 1.4;
      } else if (a?.kind === 'object') {
        fill = '#7b808a';
        stroke = '#4a4e56';
        sw = 1.8;
        const gk = `${a.x},${a.y},${areaName(a)}`;
        const grp = objectGroups.get(gk) ?? { name: areaName(a), pts: [] };
        grp.pts.push([cx, cy]);
        objectGroups.set(gk, grp);
      }
      p.push(`<polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`);
      if (a?.kind === 'door') {
        p.push(`<text x="${cx.toFixed(1)}" y="${(cy + 4.5).toFixed(1)}" font-family="${FONT}" font-size="12" font-weight="bold" fill="#fef3c7" text-anchor="middle">门</text>`);
      }
    }
  }
  for (const grp of objectGroups.values()) {
    const mx = grp.pts.reduce((s, v) => s + v[0], 0) / grp.pts.length;
    const my = grp.pts.reduce((s, v) => s + v[1], 0) / grp.pts.length;
    const maxLen = grp.pts.length >= 4 ? 5 : grp.pts.length >= 2 ? 4 : 2;
    const label = grp.name.length <= maxLen ? grp.name : grp.name.slice(0, maxLen);
    p.push(`<text x="${mx.toFixed(1)}" y="${(my + 5).toFixed(1)}" font-family="${FONT}" font-size="${grp.pts.length > 1 ? 13.5 : 12}" font-weight="bold" fill="#fff" stroke="#111" stroke-width="0.6" text-anchor="middle">${esc(label)}</text>`);
  }

  const zoneLabels: Array<{ x: number; y: number; text: string; stroke: string; color: string }> = [];
  for (const aura of auras) {
    const col = ZONE_PALETTE[aura.theme ?? 'radiant'];
    const auraSpan = Math.max(1, aura.span ?? 1);
    const cells: Array<{ x: number; y: number }> = [];
    for (let y = 0; y < map.height; y++) {
      for (let x = 0; x < map.width; x++) {
        if (areaAt(map, { x, y })?.kind === 'wall') continue;
        if (footprintDistanceFeet({ x, y }, 1, { x: aura.x, y: aura.y }, auraSpan, 'hex') <= aura.radius) {
          cells.push({ x, y });
        }
      }
    }
    if (cells.length === 0) continue;
    for (const c of cells) {
      p.push(`<polygon points="${polyStr(verts(cxOf(c.x, c.y), cyOf(c.y), HEX_R - 0.6))}" fill="${col.fill}" fill-opacity="0.18"/>`);
    }
    p.push(drawClusterOutline(cells, col.stroke, 2.2, '6 4', 0.88));
    const maxY = Math.max(...cells.map((c) => c.y));
    const lx = Math.min(Math.max(HEX_MARGIN_L + 34, cxOf(aura.x, aura.y)), W - 34);
    const ly = Math.min(H - 12, cyOf(maxY) + HEX_R * 0.2);
    zoneLabels.push({ x: lx, y: ly, text: aura.name, stroke: col.stroke, color: col.text });
  }

  for (const z of zones) {
    const col = ZONE_PALETTE[z.theme ?? 'fog'];
    const cells: Array<{ x: number; y: number }> = [];
    if (z.shape === 'sphere') {
      const rSteps = Math.max(1, Math.round((z.radius ?? 15) / 5));
      for (let y = 0; y < map.height; y++) {
        for (let x = 0; x < map.width; x++) {
          if (areaAt(map, { x, y })?.kind === 'wall') continue;
          if (hexDistanceCells({ x, y }, { x: z.x, y: z.y }) <= rSteps) cells.push({ x, y });
        }
      }
    } else {
      const zw = z.w ?? 1;
      const zh = z.h ?? 1;
      for (let y = z.y; y < Math.min(map.height, z.y + zh); y++) {
        for (let x = z.x; x < Math.min(map.width, z.x + zw); x++) {
          if (areaAt(map, { x, y })?.kind === 'wall') continue;
          cells.push({ x, y });
        }
      }
    }
    if (cells.length === 0) continue;
    for (const c of cells) {
      p.push(`<polygon points="${polyStr(verts(cxOf(c.x, c.y), cyOf(c.y), HEX_R - 0.6))}" fill="${col.fill}" fill-opacity="${col.opacity}"/>`);
    }
    p.push(drawClusterOutline(cells, col.stroke, 2.5, '8 4', 0.95));
    const minY = Math.min(...cells.map((c) => c.y));
    const avgX = cells.reduce((s, c) => s + cxOf(c.x, c.y), 0) / cells.length;
    const zLabel = `${z.name}${z.roundsLeft !== undefined && z.roundsLeft <= 20 ? `(${z.roundsLeft})` : ''}`;
    const lx = Math.min(Math.max(HEX_MARGIN_L + 36, avgX), W - 36);
    const ly = Math.max(TITLE_H + HEX_MARGIN_T + 14, cyOf(minY) - HEX_R * 0.15);
    zoneLabels.push({ x: lx, y: ly, text: zLabel, stroke: col.stroke, color: col.text });
  }

  for (const m of marks) {
    const cx = cxOf(m.x, m.y);
    const cy = cyOf(m.y);
    p.push(`<path d="M ${cx.toFixed(1)} ${(cy - 12).toFixed(1)} L ${(cx + 12).toFixed(1)} ${cy.toFixed(1)} L ${cx.toFixed(1)} ${(cy + 12).toFixed(1)} L ${(cx - 12).toFixed(1)} ${cy.toFixed(1)} Z" fill="#e8b830" stroke="#fff" stroke-width="2"/>`);
    p.push(`<text x="${cx.toFixed(1)}" y="${(cy + 24).toFixed(1)}" font-family="${FONT}" font-size="12" fill="#fff" stroke="#000" stroke-width="0.5" text-anchor="middle">${esc(m.name.slice(0, 4))}</text>`);
  }

  const orderedTokens = [...tokens].sort((a, b) => (b.span ?? 1) - (a.span ?? 1) || Number(a.mounted !== undefined) - Number(b.mounted !== undefined));
  const cellGroups = new Map<string, Token[]>();
  for (const t of orderedTokens) {
    if ((t.span ?? 1) > 1) continue;
    const k = `${t.x},${t.y}`;
    cellGroups.set(k, [...(cellGroups.get(k) ?? []), t]);
  }
  const badges: string[] = [];

  for (const t of orderedTokens) {
    const span = Math.max(1, t.span ?? 1);
    const cells = hexFootprintCells({ x: t.x, y: t.y }, span);
    const hexCount = cells.length;
    const fill = t.down ? '#6b6b6b' : TOKEN_FILL[t.kind];
    const hasBuff = (t.buffs?.length ?? 0) > 0;
    const hasDebuff = (t.debuffs?.length ?? 0) > 0;
    const hasStatusRing = !t.down && (hasBuff || hasDebuff);

    if (hexCount > 1) {
      for (const hc of cells) {
        p.push(`<polygon points="${polyStr(verts(cxOf(hc.x, hc.y), cyOf(hc.y), HEX_R - 1.2))}" fill="${fill}" fill-opacity="0.22"/>`);
      }
      p.push(drawClusterOutline(cells, fill, 2.6, '6 4', 0.85));
    }

    const siblings = span === 1 ? (cellGroups.get(`${t.x},${t.y}`) ?? [t]) : [t];
    const idx = siblings.indexOf(t);
    const shift = siblings.length > 1 ? (idx === 0 ? -7 : 7) : 0;
    const cx = cells.reduce((s, hc) => s + cxOf(hc.x, hc.y), 0) / hexCount + shift;
    const cy = cells.reduce((s, hc) => s + cyOf(hc.y), 0) / hexCount - shift * 0.6;
    const r = hexCount >= 12
      ? HEX_R * 2.45
      : hexCount >= 7
        ? HEX_R * 2.02
        : hexCount >= 3
          ? HEX_R * 1.24
          : (siblings.length > 1 ? HEX_R * 0.56 : (hasStatusRing ? HEX_R * 0.65 : HEX_R * 0.72));

    if (t.current) {
      const curR = hasStatusRing ? r + (hexCount > 1 ? 8 : 6.2) : r + (hexCount > 1 ? 6 : 5);
      p.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${curR.toFixed(1)}" fill="none" stroke="#f5d142" stroke-width="${hexCount > 1 ? 4.5 : (hasStatusRing ? 3 : 4)}"/>`);
    }
    p.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(2)}" fill="${fill}" stroke="#fff" stroke-width="${hexCount > 1 ? 3 : 2.3}"/>`);

    if (hasStatusRing) {
      const ringR = r + (hexCount > 1 ? 4 : 2.9);
      const rr = ringR.toFixed(2);
      const bgW = hexCount > 1 ? 6.4 : 4.8;
      const fgW = hexCount > 1 ? 4 : 3;
      p.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${rr}" fill="none" stroke="#12141a" stroke-width="${bgW}" stroke-opacity="0.88"/>`);
      if (hasBuff && !hasDebuff) {
        p.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${rr}" fill="none" stroke="#38bdf8" stroke-width="${fgW}"/>`);
      } else if (hasDebuff && !hasBuff) {
        p.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${rr}" fill="none" stroke="#ff3b5c" stroke-width="${fgW}"/>`);
      } else {
        const topY = (cy - ringR).toFixed(2);
        const botY = (cy + ringR).toFixed(2);
        p.push(`<path d="M ${cx.toFixed(1)} ${topY} A ${rr} ${rr} 0 0 0 ${cx.toFixed(1)} ${botY}" fill="none" stroke="#38bdf8" stroke-width="${fgW}"/>`);
        p.push(`<path d="M ${cx.toFixed(1)} ${topY} A ${rr} ${rr} 0 0 1 ${cx.toFixed(1)} ${botY}" fill="none" stroke="#ff3b5c" stroke-width="${fgW}"/>`);
      }
    }

    const fontScale = hexCount >= 12 ? 2.15 : hexCount >= 7 ? 1.85 : hexCount >= 3 ? 1.38 : 1;
    const baseSize = t.label.length <= 1 ? (hasStatusRing ? 20 : 22) : (t.label.length === 2 ? 15 : 12);
    const size = Math.round(baseSize * fontScale);
    p.push(`<text x="${cx.toFixed(1)}" y="${(cy + size * 0.35 - (t.badge !== undefined ? 1.5 * fontScale : 0)).toFixed(1)}" font-family="${FONT}" font-size="${size}" font-weight="bold" fill="#fff" text-anchor="middle">${esc(t.label)}</text>`);
    if (t.down) {
      p.push(`<path d="M ${(cx - r * 0.6).toFixed(1)} ${(cy - r * 0.6).toFixed(1)} L ${(cx + r * 0.6).toFixed(1)} ${(cy + r * 0.6).toFixed(1)} M ${(cx + r * 0.6).toFixed(1)} ${(cy - r * 0.6).toFixed(1)} L ${(cx - r * 0.6).toFixed(1)} ${(cy + r * 0.6).toFixed(1)}" stroke="#fff" stroke-width="${hexCount > 1 ? 4.5 : 3}"/>`);
    }

    if (hexCount > 1) {
      const szText = `${t.size !== undefined ? SIZE_NAMES[t.size] : ''}${hexFootprintCount(span)}格`;
      const sw = Math.max(46, szText.length * 9 + 10);
      const hasZ = (t.z ?? 0) > 0 || t.mounted !== undefined;
      const sx = Math.min(W - sw - 2, Math.max(HEX_MARGIN_L + 2, hasZ ? cx - sw - 2 : cx - sw / 2));
      const sy = Math.max(TITLE_H + 2, cy - r - 15);
      badges.push(`<rect x="${sx.toFixed(1)}" y="${sy.toFixed(1)}" width="${sw}" height="16" rx="8" fill="#14161c" fill-opacity="0.93" stroke="#e8dcc0" stroke-width="1.2"/>`);
      badges.push(`<text x="${(sx + sw / 2).toFixed(1)}" y="${(sy + 11.8).toFixed(1)}" font-family="${FONT}" font-size="10.5" font-weight="bold" fill="#e8dcc0" text-anchor="middle">${esc(szText)}</text>`);
    }
    if (t.badge !== undefined) {
      const charW = [...t.badge].reduce((w, cChar) => w + (cChar.charCodeAt(0) > 127 ? 9.5 : 5.5), 6);
      const bw = Math.min(r * 2.2, Math.max(24, charW * (hexCount > 1 ? 1.15 : 1)));
      const bh = hexCount > 1 ? 16 : 13;
      const bx = Math.min(W - bw - 1, Math.max(HEX_MARGIN_L + 1, cx - bw / 2));
      const by = Math.min(H - bh - 1, cy + r - (hexCount > 1 ? 10 : 8.2));
      const isNegBadge = hasDebuff || t.badge === '濒死';
      const badgeStroke = isNegBadge ? '#ff4d6d' : (t.badge === '稳定' ? '#69f0ae' : '#38bdf8');
      const badgeText = isNegBadge ? '#ffd6de' : (t.badge === '稳定' ? '#e0ffe8' : '#dff6ff');
      badges.push(`<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh}" rx="${(bh / 2).toFixed(1)}" fill="#14161c" fill-opacity="0.94" stroke="${badgeStroke}" stroke-width="1.3"/>`);
      badges.push(`<text x="${(bx + bw / 2).toFixed(1)}" y="${(by + (hexCount > 1 ? 12 : 9.9)).toFixed(1)}" font-family="${FONT}" font-size="${hexCount > 1 ? 11 : 9.5}" font-weight="bold" fill="${badgeText}" text-anchor="middle">${esc(t.badge)}</text>`);
    }
    if ((t.z ?? 0) > 0 || t.mounted !== undefined) {
      const zText = `${t.mounted !== undefined ? '骑' : ''}${(t.z ?? 0) > 0 ? `↑${t.z}'` : ''}`;
      const textW = [...zText].reduce((w, ch) => w + (ch.charCodeAt(0) > 127 ? 10.5 : 7), 0);
      const bw = Math.max(20, textW + 8);
      const bx = Math.min(W - bw - 2, hexCount > 1 ? cx + 3 : cx + r * 0.42);
      const by = Math.max(TITLE_H + 2, hexCount > 1 ? cy - r - 15 : cy - r - 10);
      badges.push(`<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw}" height="16" rx="8" fill="#1b1d22" stroke="#ffd54f" stroke-width="1.4"/>`);
      badges.push(`<text x="${(bx + bw / 2).toFixed(1)}" y="${(by + 11.8).toFixed(1)}" font-family="${FONT}" font-size="10.5" font-weight="bold" fill="#ffd54f" text-anchor="middle">${esc(zText)}</text>`);
    }
  }

  for (const zl of zoneLabels) {
    const bw = Math.max(48, zl.text.length * 10.5 + 14);
    const bx = Math.min(W - bw - 2, Math.max(HEX_MARGIN_L + 2, zl.x - bw / 2));
    const by = Math.min(H - 20, Math.max(TITLE_H + 4, zl.y - 11));
    p.push(`<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="18" rx="9" fill="#14161c" fill-opacity="0.82" stroke="${zl.stroke}" stroke-width="1.2"/>`);
    p.push(`<text x="${(bx + bw / 2).toFixed(1)}" y="${(by + 13).toFixed(1)}" font-family="${FONT}" font-size="11.5" font-weight="bold" fill="${zl.color}" text-anchor="middle">${esc(zl.text)}</text>`);
  }
  p.push(...badges);
  p.push('</svg>');
  return p.join('');
}

/**
 * 叠在底图上的那一层（或者没有底图时的整张图）。坐标都是输出图的像素，左上留出标题和坐标的边。
 * withArt=false 时把地形本身也画出来：地面、墙、门、障碍、难行地形；
 * map.grid === 'hex' 时自动切换为 DMG 5 尺六边形宫格（Pointy-top odd-r）渲染。
 */
export function buildBattleSvg(
  map: BattleMap,
  tokens: readonly Token[],
  title: string,
  withArt: boolean,
  marks: readonly { name: string; x: number; y: number }[] = [],
  zones: readonly BattleZone[] = [],
  auras: readonly VisualAuraRing[] = [],
  origin?: { x: number; y: number },
): string {
  if (map.grid === 'hex') {
    return buildHexBattleSvg(map, tokens, title, marks, zones, auras);
  }
  const originX = origin?.x ?? 0;
  const originY = origin?.y ?? 0;
  const W = MARGIN + map.width * CELL;
  const H = TITLE_H + MARGIN + map.height * CELL;
  const ox = MARGIN;
  const oy = TITLE_H + MARGIN;
  const px = (x: number): number => ox + (x - originX) * CELL;
  const py = (y: number): number => oy + (y - originY) * CELL;
  const p: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`];
  p.push(`<defs><clipPath id="gridClip"><rect x="${ox}" y="${oy}" width="${map.width * CELL}" height="${map.height * CELL}"/></clipPath></defs>`);
  p.push(`<rect x="0" y="0" width="${W}" height="${oy}" fill="#1b1d22"/><rect x="0" y="0" width="${ox}" height="${H}" fill="#1b1d22"/>`);
  p.push(`<text x="10" y="27" font-family="${FONT}" font-size="20" font-weight="bold" fill="#e8dcc0">${esc(title)}</text>`);

  if (!withArt) {
    p.push(`<rect x="${ox}" y="${oy}" width="${map.width * CELL}" height="${map.height * CELL}" fill="#d9d2bf"/>`);
  }
  for (const a of map.areas) {
    const x = px(a.x);
    const y = py(a.y);
    const w = (a.w ?? 1) * CELL;
    const h = (a.h ?? 1) * CELL;
    if (a.kind === 'wall' && !withArt) p.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#3b3c42"/>`);
    if (a.kind === 'outside' && !withArt) p.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#bdb6a4"/>`);
    if (a.kind === 'door') p.push(`<rect x="${x + 3}" y="${y + 3}" width="${w - 6}" height="${h - 6}" fill="#9b6a3a" fill-opacity="${withArt ? 0.35 : 0.9}" stroke="#6b4422" stroke-width="3"/>`);
    if (a.kind === 'difficult') p.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#6f8f3a" fill-opacity="0.3" stroke="#4e6b22" stroke-dasharray="6 4" stroke-width="2"/>`);
    if (a.kind === 'object') {
      p.push(`<rect x="${x + 4}" y="${y + 4}" width="${w - 8}" height="${h - 8}" rx="6" fill="#7b808a" fill-opacity="${withArt ? 0.45 : 0.9}" stroke="#4a4e56" stroke-width="2"/>`);
      p.push(`<text x="${x + w / 2}" y="${y + h / 2 + 6}" font-family="${FONT}" font-size="15" fill="#fff" stroke="#000" stroke-width="0.6" text-anchor="middle">${esc(areaName(a).slice(0, Math.max(1, Math.floor(w / 16))))}</text>`);
    }
  }
  for (const [x, y, w, h] of map.art?.shade ?? []) {
    if (withArt) p.push(`<rect x="${px(x)}" y="${py(y)}" width="${w * CELL}" height="${h * CELL}" fill="#121316" fill-opacity="0.92"/>`);
  }

  // 绘制持续区域效果（黑暗术、毒雾、蛛网术等）与移动光环（灵体卫士）
  if (zones.length > 0 || auras.length > 0) {
    p.push('<g clip-path="url(#gridClip)">');
    for (const aura of auras) {
      const col = ZONE_PALETTE[aura.theme ?? 'radiant'];
      const rCells = Math.max(1, Math.round(aura.radius / 5));
      const auraSpan = Math.max(1, aura.span ?? 1);
      const rx = px(aura.x - rCells) + 2;
      const ry = py(aura.y - rCells) + 2;
      const rw = (rCells * 2 + auraSpan) * CELL - 4;
      const rh = (rCells * 2 + auraSpan) * CELL - 4;
      p.push(`<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" rx="14" fill="${col.fill}" fill-opacity="0.16" stroke="${col.stroke}" stroke-width="2" stroke-dasharray="5 5"/>`);
      const tagX = Math.min(Math.max(ox + 36, rx + rw / 2), W - 36);
      const tagY = Math.max(oy + 15, ry + 15);
      p.push(`<text x="${tagX}" y="${tagY}" font-family="${FONT}" font-size="12" font-weight="bold" fill="${col.text}" stroke="#000" stroke-width="0.5" text-anchor="middle">${esc(aura.name)}</text>`);
    }
    for (const z of zones) {
      const col = ZONE_PALETTE[z.theme ?? 'fog'];
      let rx: number;
      let ry: number;
      let rw: number;
      let rh: number;
      if (z.shape === 'sphere') {
        const rCells = Math.max(1, Math.round((z.radius ?? 15) / 5));
        rx = px(z.x - rCells) + 1;
        ry = py(z.y - rCells) + 1;
        rw = (rCells * 2 + 1) * CELL - 2;
        rh = (rCells * 2 + 1) * CELL - 2;
        p.push(`<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" rx="12" fill="${col.fill}" fill-opacity="${col.opacity}" stroke="${col.stroke}" stroke-width="2.5" stroke-dasharray="8 4"/>`);
        p.push(`<circle cx="${px(z.x) + CELL / 2}" cy="${py(z.y) + CELL / 2}" r="${(rCells + 0.42) * CELL}" fill="none" stroke="${col.stroke}" stroke-opacity="0.55" stroke-width="1.5"/>`);
      } else {
        rx = px(z.x) + 1;
        ry = py(z.y) + 1;
        rw = (z.w ?? 1) * CELL - 2;
        rh = (z.h ?? 1) * CELL - 2;
        p.push(`<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" rx="8" fill="${col.fill}" fill-opacity="${col.opacity}" stroke="${col.stroke}" stroke-width="2.5" stroke-dasharray="8 4"/>`);
      }
      const label = `${z.name}${z.roundsLeft !== undefined && z.roundsLeft <= 20 ? `(${z.roundsLeft})` : ''}`;
      const lx = Math.min(Math.max(ox + 34, rx + rw / 2), W - 34);
      const ly = Math.min(Math.max(oy + 16, ry + 16), H - 8);
      p.push(`<text x="${lx}" y="${ly}" font-family="${FONT}" font-size="13" font-weight="bold" fill="${col.text}" stroke="#000" stroke-width="0.6" text-anchor="middle">${esc(label)}</text>`);
    }
    p.push('</g>');
  }

  // 网格和坐标：玩家报「我走到 (6,8)」时要对得上 dnd_position 的坐标
  p.push(`<g stroke="#000" stroke-opacity="${withArt ? 0.22 : 0.18}" stroke-width="1">`);
  for (let i = 0; i <= map.width; i++) p.push(`<line x1="${ox + i * CELL}" y1="${oy}" x2="${ox + i * CELL}" y2="${H}"/>`);
  for (let j = 0; j <= map.height; j++) p.push(`<line x1="${ox}" y1="${oy + j * CELL}" x2="${W}" y2="${oy + j * CELL}"/>`);
  p.push('</g>');
  for (let i = 0; i < map.width; i++) p.push(`<text x="${ox + i * CELL + CELL / 2}" y="${oy - 7}" font-family="${FONT}" font-size="13" fill="#b8ad93" text-anchor="middle">${originX + i}</text>`);
  for (let j = 0; j < map.height; j++) p.push(`<text x="${ox - 5}" y="${oy + j * CELL + CELL / 2 + 5}" font-family="${FONT}" font-size="13" fill="#b8ad93" text-anchor="end">${originY + j}</text>`);

  for (const m of marks) {
    const cx = px(m.x) + CELL / 2;
    const cy = py(m.y) + CELL / 2;
    p.push(`<path d="M ${cx} ${cy - 12} L ${cx + 12} ${cy} L ${cx} ${cy + 12} L ${cx - 12} ${cy} Z" fill="#e8b830" stroke="#fff" stroke-width="2"/>`);
    p.push(`<text x="${cx}" y="${cy + 26}" font-family="${FONT}" font-size="12" fill="#fff" stroke="#000" stroke-width="0.5" text-anchor="middle">${esc(m.name.slice(0, 4))}</text>`);
  }

  // 同一平面格有多枚棋子（如高空飞行悬在地面角色头顶）时微错位排布，避免完全遮挡；大体型棋子先画在下层
  const orderedTokens = [...tokens].sort((a, b) => (b.span ?? 1) - (a.span ?? 1) || Number(a.mounted !== undefined) - Number(b.mounted !== undefined));
  const cellGroups = new Map<string, Token[]>();
  for (const t of orderedTokens) {
    if ((t.span ?? 1) > 1) continue;
    const k = `${t.x},${t.y}`;
    cellGroups.set(k, [...(cellGroups.get(k) ?? []), t]);
  }
  const badges: string[] = [];
  for (const t of orderedTokens) {
    const span = Math.max(1, t.span ?? 1);
    const fill = t.down ? '#6b6b6b' : TOKEN_FILL[t.kind];
    const hasBuff = (t.buffs?.length ?? 0) > 0;
    const hasDebuff = (t.debuffs?.length ?? 0) > 0;
    const hasStatusRing = !t.down && (hasBuff || hasDebuff);

    if (span > 1) {
      const fx = px(t.x) + 2;
      const fy = py(t.y) + 2;
      const fw = span * CELL - 4;
      const fh = span * CELL - 4;
      p.push(`<rect x="${fx}" y="${fy}" width="${fw}" height="${fh}" rx="10" fill="${fill}" fill-opacity="0.16" stroke="${fill}" stroke-opacity="0.72" stroke-width="2" stroke-dasharray="6 4"/>`);
    }

    const siblings = span === 1 ? (cellGroups.get(`${t.x},${t.y}`) ?? [t]) : [t];
    const idx = siblings.indexOf(t);
    const shift = siblings.length > 1 ? (idx === 0 ? -7 : 7) : 0;
    const cx = px(t.x) + (span * CELL) / 2 + shift;
    const cy = py(t.y) + (span * CELL) / 2 - shift * 0.6;
    const r = span > 1
      ? span * CELL * (hasStatusRing ? 0.39 : 0.42)
      : (siblings.length > 1 ? CELL * 0.34 : (hasStatusRing ? CELL * 0.38 : CELL * 0.42));
    if (t.current) {
      const curR = hasStatusRing ? r + (span > 1 ? 8 : 6.2) : r + (span > 1 ? 6 : 5);
      p.push(`<circle cx="${cx}" cy="${cy}" r="${curR.toFixed(1)}" fill="none" stroke="#f5d142" stroke-width="${span > 1 ? 4.5 : (hasStatusRing ? 3 : 4)}"/>`);
    }
    p.push(`<circle cx="${cx}" cy="${cy}" r="${r.toFixed(2)}" fill="${fill}" stroke="#fff" stroke-width="${span > 1 ? 3 : 2.3}"/>`);
    if (hasStatusRing) {
      const ringR = r + (span > 1 ? 4 : 2.9);
      const rr = ringR.toFixed(2);
      const bgW = span > 1 ? 6.4 : 4.8;
      const fgW = span > 1 ? 4 : 3;
      // 深色衬底环保证蓝圈叠蓝棋子、红圈叠红棋子在任何底图上都清晰分明，且单格棋子外径严格 <=24px 不挤压邻格
      p.push(`<circle cx="${cx}" cy="${cy}" r="${rr}" fill="none" stroke="#12141a" stroke-width="${bgW}" stroke-opacity="0.88"/>`);
      if (hasBuff && !hasDebuff) {
        p.push(`<circle cx="${cx}" cy="${cy}" r="${rr}" fill="none" stroke="#38bdf8" stroke-width="${fgW}"/>`);
      } else if (hasDebuff && !hasBuff) {
        p.push(`<circle cx="${cx}" cy="${cy}" r="${rr}" fill="none" stroke="#ff3b5c" stroke-width="${fgW}"/>`);
      } else {
        const topY = (cy - ringR).toFixed(2);
        const botY = (cy + ringR).toFixed(2);
        p.push(`<path d="M ${cx} ${topY} A ${rr} ${rr} 0 0 0 ${cx} ${botY}" fill="none" stroke="#38bdf8" stroke-width="${fgW}"/>`);
        p.push(`<path d="M ${cx} ${topY} A ${rr} ${rr} 0 0 1 ${cx} ${botY}" fill="none" stroke="#ff3b5c" stroke-width="${fgW}"/>`);
      }
    }
    const fontScale = span > 1 ? Math.min(2.2, 1 + (span - 1) * 0.48) : 1;
    const baseSize = t.label.length <= 1 ? (hasStatusRing ? 20 : 22) : (t.label.length === 2 ? 15 : 12);
    const size = Math.round(baseSize * fontScale);
    p.push(`<text x="${cx}" y="${(cy + size * 0.35 - (t.badge !== undefined ? 1.5 * fontScale : 0)).toFixed(1)}" font-family="${FONT}" font-size="${size}" font-weight="bold" fill="#fff" text-anchor="middle">${esc(t.label)}</text>`);
    if (t.down) p.push(`<path d="M ${cx - r * 0.6} ${cy - r * 0.6} L ${cx + r * 0.6} ${cy + r * 0.6} M ${cx + r * 0.6} ${cy - r * 0.6} L ${cx - r * 0.6} ${cy + r * 0.6}" stroke="#fff" stroke-width="${span > 1 ? 4.5 : 3}"/>`);
    if (span > 1) {
      const szText = `${t.size !== undefined ? SIZE_NAMES[t.size] : ''}${span}×${span}`;
      const sw = Math.max(40, szText.length * 8 + 8);
      const sx = px(t.x) + 4;
      const sy = py(t.y) + 4;
      badges.push(`<rect x="${sx}" y="${sy}" width="${sw}" height="15" rx="7" fill="#14161c" fill-opacity="0.92" stroke="#e8dcc0" stroke-width="1.2"/>`);
      badges.push(`<text x="${sx + sw / 2}" y="${sy + 11.2}" font-family="${FONT}" font-size="10" font-weight="bold" fill="#e8dcc0" text-anchor="middle">${esc(szText)}</text>`);
    }
    if (t.badge !== undefined) {
      const charW = [...t.badge].reduce((w, cChar) => w + (cChar.charCodeAt(0) > 127 ? 9.5 : 5.5), 6);
      const maxBw = span * CELL - 4;
      const bw = Math.min(maxBw, Math.max(24, charW * (span > 1 ? 1.15 : 1)));
      const bh = span > 1 ? 16 : 13;
      const bx = Math.min(W - bw - 1, Math.max(ox + 1, cx - bw / 2));
      const by = Math.min(H - bh - 1, cy + r - (span > 1 ? 10 : 8.2));
      const isNegBadge = hasDebuff || t.badge === '濒死';
      const badgeStroke = isNegBadge ? '#ff4d6d' : (t.badge === '稳定' ? '#69f0ae' : '#38bdf8');
      const badgeText = isNegBadge ? '#ffd6de' : (t.badge === '稳定' ? '#e0ffe8' : '#dff6ff');
      badges.push(`<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh}" rx="${(bh / 2).toFixed(1)}" fill="#14161c" fill-opacity="0.94" stroke="${badgeStroke}" stroke-width="1.3"/>`);
      badges.push(`<text x="${(bx + bw / 2).toFixed(1)}" y="${(by + (span > 1 ? 12 : 9.9)).toFixed(1)}" font-family="${FONT}" font-size="${span > 1 ? 11 : 9.5}" font-weight="bold" fill="${badgeText}" text-anchor="middle">${esc(t.badge)}</text>`);
    }
    if ((t.z ?? 0) > 0 || t.mounted !== undefined) {
      const zText = `${t.mounted !== undefined ? '骑' : ''}${(t.z ?? 0) > 0 ? `↑${t.z}'` : ''}`;
      const textW = [...zText].reduce((w, ch) => w + (ch.charCodeAt(0) > 127 ? 10.5 : 7), 0);
      const bw = Math.max(20, textW + 8);
      const bx = Math.min(W - bw - 2, span > 1 ? px(t.x) + span * CELL - bw - 4 : cx + r * 0.35);
      const by = Math.max(oy + 2, span > 1 ? py(t.y) + 4 : cy - r - 8);
      badges.push(`<rect x="${bx}" y="${by}" width="${bw}" height="15" rx="7" fill="#1b1d22" stroke="#ffd54f" stroke-width="1.4"/>`);
      badges.push(`<text x="${bx + bw / 2}" y="${by + 11.5}" font-family="${FONT}" font-size="10.5" font-weight="bold" fill="#ffd54f" text-anchor="middle">${esc(zText)}</text>`);
    }
  }
  p.push(...badges);
  p.push('</svg>');
  return p.join('');
}

interface SharpImage {
  metadata(): Promise<{ width?: number; height?: number }>;
  extract(region: { left: number; top: number; width: number; height: number }): SharpImage;
  extend(options: { top: number; bottom: number; left: number; right: number; background: string }): SharpImage;
  resize(width: number, height: number, options: { fit: 'fill' }): SharpImage;
  composite(layers: { input: Buffer; left?: number; top?: number }[]): SharpImage;
  flatten(options: { background: string }): SharpImage;
  png(): SharpImage;
  jpeg(options: { quality: number }): SharpImage;
  toBuffer(): Promise<Buffer>;
  toFile(path: string): Promise<unknown>;
}
type SharpFactory = (input: string | Buffer | { create: { width: number; height: number; channels: 3; background: string } }) => SharpImage;

/** 底图路径必须在模组目录或已声明的只读底座目录里 */
function artPath(adv: Adventure, image: string): string | undefined {
  return resolveAdventureImagePath(adv, image);
}

/** 从书里的地图上裁出这间屋（超出原图的部分补黑），缩放到每格 CELL 像素 */
async function cropArt(sharp: SharpFactory, path: string, map: BattleMap): Promise<Buffer | undefined> {
  const art = map.art!;
  const { width: iw, height: ih } = await sharp(path).metadata();
  if (iw === undefined || ih === undefined) return undefined;
  const want = { left: Math.round(art.left), top: Math.round(art.top), width: Math.round(map.width * art.cell), height: Math.round(map.height * art.cell) };
  const left = Math.max(0, want.left);
  const top = Math.max(0, want.top);
  const right = Math.min(iw, want.left + want.width);
  const bottom = Math.min(ih, want.top + want.height);
  if (right <= left || bottom <= top) return undefined;
  const cut = await sharp(path).extract({ left, top, width: right - left, height: bottom - top })
    .extend({ left: left - want.left, top: top - want.top, right: want.left + want.width - right, bottom: want.top + want.height - bottom, background: '#121316' })
    .toBuffer();
  return sharp(cut).resize(map.width * CELL, map.height * CELL, { fit: 'fill' }).png().toBuffer();
}

function openGroundCanvas(
  tokens: readonly Token[],
  marks: readonly { x: number; y: number }[],
  zones: readonly BattleZone[],
): { map: BattleMap; origin: { x: number; y: number } } | undefined {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (x: number, y: number): void => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const t of tokens) {
    const span = Math.max(1, t.span ?? 1);
    include(t.x, t.y);
    include(t.x + span - 1, t.y + span - 1);
  }
  for (const m of marks) include(m.x, m.y);
  for (const z of zones) {
    if (z.shape === 'sphere') {
      const r = Math.max(1, Math.round((z.radius ?? 15) / 5));
      include(Math.max(0, z.x - r), Math.max(0, z.y - r));
      include(z.x + r, z.y + r);
    } else {
      include(z.x, z.y);
      include(z.x + (z.w ?? 1) - 1, z.y + (z.h ?? 1) - 1);
    }
  }
  if (!Number.isFinite(minX)) return undefined;
  const originX = Math.max(0, minX - 1);
  const originY = Math.max(0, minY - 1);
  const width = Math.max(5, maxX - originX + 2);
  const height = Math.max(5, maxY - originY + 2);
  return {
    map: { width, height, areas: [] },
    origin: { x: originX, y: originY },
  };
}

/** 房间是否可画战斗图：有显式场地图，或已有可见摆位/地标/区域（空地战自动包出网格） */
export function hasBattleCanvas(
  c: Campaign,
  room: string,
  visible: (ch: Character) => boolean = (ch) => !hiddenFromPlayers(ch),
): boolean {
  if (mapOf(c, room) !== undefined) return true;
  if (roomTokens(c, room, visible).length > 0) return true;
  if (Object.values(c.initiative?.marks ?? {}).some((m) => m.room === room)) return true;
  return zonesInRoom(c, room).length > 0;
}

/**
 * 画一个房间的战斗图，输出 JPEG（outPath 的扩展名换成 .jpg）。
 * 这间屋既没有场地图也没有任何可见摆位/地标/区域、或 sharp 不可用时返回 undefined。
 */
export async function renderBattleImage(
  c: Campaign,
  adv: Adventure,
  room: string,
  title: string,
  outPath: string,
  visible: (ch: Character) => boolean,
  globalEffects?: Record<string, CustomEffectDef>,
): Promise<string | undefined> {
  const explicitMap = mapOf(c, room);
  const tokens = roomTokens(c, room, visible, globalEffects);
  const marks = Object.entries(c.initiative?.marks ?? {}).filter(([, m]) => m.room === room).map(([name, m]) => ({ name, x: m.x, y: m.y }));
  const zones = zonesInRoom(c, room);
  const openCanvas = explicitMap === undefined ? openGroundCanvas(tokens, marks, zones) : undefined;
  const map = explicitMap ?? openCanvas?.map;
  if (map === undefined) return undefined;
  const sharp = await loadSharp<SharpFactory>();
  if (sharp === undefined) return undefined;
  const path = map.grid === 'hex' || map.art === undefined ? undefined : artPath(adv, map.art.image);
  const base = path === undefined ? undefined : await cropArt(sharp, path, map).catch(() => undefined);
  const auras = activeVisualAurasInRoom(c, room, visible, globalEffects);
  const svg = Buffer.from(buildBattleSvg(map, tokens, title, base !== undefined, marks, zones, auras, openCanvas?.origin));
  const { width: W, height: H } = battleCanvasSize(map);
  const layers = base === undefined ? [{ input: svg }] : [{ input: base, left: MARGIN, top: TITLE_H + MARGIN }, { input: svg }];
  const out = outPath.replace(/\.[a-z]+$/i, '') + '.jpg';
  mkdirSync(dirname(out), { recursive: true });
  await sharp({ create: { width: W, height: H, channels: 3, background: '#1b1d22' } }).composite(layers).jpeg({ quality: 85 }).toFile(out);
  return out;
}
