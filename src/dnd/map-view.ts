/**
 * 给玩家看的地图：dnd_map（DM 调）和 /dnd map（玩家敲）共用这一个入口，两边看到的永远是同一张。
 *
 * 选图顺序：打仗时发交战房间的战斗图（有底图用底图，没底图按场地图画）；平时发探索地图（书里的玩家版地图
 * 加迷雾，没有就画方框示意图）。位置、轮次这些说明都画进图的标题条里，消息本身不再附一大段文字。
 */
import { type Adventure, roomGraph, siteOfRoom } from './adventure.ts';
import { hasBattleCanvas, renderBattleImage, roomTokens } from './battle-image.ts';
import { cellOf, hiddenFromPlayers, mapOf } from './battlefield.ts';
import { renderBookMap } from './book-map.ts';
import { focusLabel } from './scene.ts';
import { privateRooms, sharedCampaign } from './split-view.ts';
import { type Campaign, type Character, explored, fightRooms, findCharacter, isOut, partyPositions, roomOf } from './campaign.ts';
import type { CustomEffectDef } from './custom-effects.ts';
import { findRoom } from './dungeon.ts';
import { renderMapPng } from './map-render.ts';
import { type GridKind, gridOf } from './grid.ts';
import { type CreatureSize, sizeLabel } from './size.ts';
import { areaName, surfaceBlocksWalk } from './terrain.ts';
import { exitsLine } from './text-map.ts';
import { activeVisualAurasInRoom, formatZonePlayerLegend, zonesInRoom } from './zones.ts';

export type MapView = 'auto' | 'battle' | 'explore';

export interface RenderedMap {
  path: string;
  kind: 'battle' | 'book' | 'schematic';
  /** 战斗图实际渲染的房间 id（供图例与标题对齐） */
  room?: string;
}

/** 模组房间名常带书里的区域号（「14. 莫阿的墓」），标题里留着：书里的地图也按这个编号 */
function roomName(adv: Adventure, room: string): string {
  return findRoom(roomGraph(adv), room)?.name ?? room;
}

/**
 * 交战房间：没开战就是队伍所在；战斗跨多个房间时，优先有场地图且有可见敌人的主战场
 * （避免当前行动者在未画图或无怪的旁室时，把战斗图错切到空旁室或退回探索/文字图）。
 */
export function battleRoom(c: Campaign): string {
  const state = c.initiative;
  if (state === undefined) return c.currentRoom;
  const current = state.order[state.turn]?.name;
  const ch = current === undefined ? undefined : findCharacter(c, current);
  const currentRoom = (ch === undefined ? undefined : roomOf(c, ch)) ?? c.currentRoom;

  const candidates = new Set<string>([currentRoom, ...fightRooms(c)]);
  for (const [name, pos] of Object.entries(state.positions ?? {})) {
    const actor = findCharacter(c, name);
    if (actor !== undefined && !isOut(actor) && roomOf(c, actor) === pos.room) candidates.add(pos.room);
  }
  if (candidates.size <= 1) return currentRoom;

  const inOrderNames = new Set(state.order.map((e) => e.name));
  const score = (room: string) => {
    const hasMap = mapOf(c, room) !== undefined ? 1 : 0;
    let visibleFoes = 0;
    let placedVisible = 0;
    let participants = 0;
    for (const actor of c.characters) {
      if (isOut(actor) || roomOf(c, actor) !== room) continue;
      if (inOrderNames.has(actor.name)) participants++;
      if (!hiddenFromPlayers(actor)) {
        if (actor.kind === 'monster') visibleFoes++;
        if (cellOf(c, actor)?.room === room) placedVisible++;
      }
    }
    return {
      hasMap,
      hasFoes: visibleFoes > 0 ? 1 : 0,
      hasPlaced: placedVisible > 0 ? 1 : 0,
      isCurrent: room === currentRoom ? 1 : 0,
      visibleFoes,
      placedVisible,
      participants,
    };
  };

  return [...candidates].sort((a, b) => {
    const sa = score(a);
    const sb = score(b);
    return (sb.hasMap - sa.hasMap)
      || (sb.hasFoes - sa.hasFoes)
      || (sb.hasPlaced - sa.hasPlaced)
      || (sb.isCurrent - sa.isCurrent)
      || (sb.visibleFoes - sa.visibleFoes)
      || (sb.placedVisible - sa.placedVisible)
      || (sb.participants - sa.participants);
  })[0]!;
}

/** 按玩家/DM 给的房间 id、编号或名称解析已知/交战房间，避免泄露未揭示房间。 */
export function resolveBattleRoom(c: Campaign, adv: Adventure, query: string): string | undefined {
  const q = query.trim();
  if (q.length === 0) return undefined;
  const knownIds = new Set<string>([
    c.currentRoom,
    ...c.revealed,
    ...fightRooms(c),
    ...Object.keys(c.battlemaps ?? {}),
  ]);
  const fight = fightRooms(c);
  const rooms = roomGraph(adv).rooms.filter((r) => knownIds.has(r.id));
  const byFightFirst = [...rooms].sort((a, b) => Number(fight.has(b.id)) - Number(fight.has(a.id)));
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const numPrefix = new RegExp(`^${escaped}\\.\\s*`, 'i');
  const idSuffix = new RegExp(`-${escaped}$`, 'i');
  return byFightFirst.find((r) => r.id === q)?.id
    ?? byFightFirst.find((r) => r.name === q)?.id
    ?? byFightFirst.find((r) => numPrefix.test(r.name) || idSuffix.test(r.id))?.id
    ?? byFightFirst.find((r) => r.name.includes(q))?.id
    ?? (knownIds.has(q) ? q : undefined);
}

export function battleTitle(c: Campaign, adv: Adventure, room: string): string {
  const state = c.initiative;
  if (state === undefined) return roomName(adv, room);
  const current = state.order[state.turn]?.name;
  return [`第 ${state.round} 轮`, roomName(adv, room), ...(current !== undefined ? [`轮到 ${current}`] : [])].join(' · ');
}

export function exploreTitle(c: Campaign, adv: Adventure): string {
  const site = siteOfRoom(adv, c.currentRoom);
  const { seen, total } = explored(c, adv);
  return [site?.name ?? adv.name, roomName(adv, c.currentRoom), `已探索 ${seen}/${total}`].join(' · ');
}

/** 说明里「能去」最多列几处：再多手机上一屏装不下 */
const MAX_EXITS = 6;

/**
 * 图下面那几行字：图上画不出来的东西。
 * 战斗图配图例（圆片上的字是谁、谁倒了、有名字的障碍和难行地形）；探索地图配「你们在哪、能去哪」。
 * 地点、轮次、轮到谁已经在图的标题条上，这里不重复。
 */
export function mapCaption(
  c: Campaign,
  adv: Adventure,
  kind: RenderedMap['kind'],
  globalEffects?: Record<string, CustomEffectDef>,
  roomOverride?: string,
): string {
  if (kind === 'battle') {
    const room = roomOverride ?? battleRoom(c);
    const grid = gridOf(mapOf(c, room));
    const tokens = roomTokens(c, room, (ch) => !hiddenFromPlayers(ch), globalEffects);
    const placedNames = new Set(tokens.map((t) => t.name));
    const stateSuffix = (t: { buffs?: string[]; debuffs?: string[] }): string => {
      const tags = [...(t.debuffs ?? []), ...(t.buffs ?? [])];
      return tags.length > 0 ? `[${tags.join(',')}]` : '';
    };
    const allyGroup = (k: 'pc' | 'npc'): string => {
      const placed = tokens.filter((t) => t.kind === k && !t.down).map((t) => {
        const hp = `${t.hp}/${t.maxHp}${t.tempHp > 0 ? `(+${t.tempHp})` : ''}`;
        const alt = (t.z ?? 0) > 0 ? `↑${t.z}'` : '';
        const sz = (t.span ?? 1) > 1 ? `[${sizeLabel(t.size ?? 'large', t.span, grid)}]` : '';
        const st = stateSuffix(t);
        return t.label === t.name ? `${t.name}${sz}${alt}${hp}${st}` : `${t.label}=${t.name}${sz}${alt}${hp}${st}`;
      });
      const unplaced = (c.initiative?.order ?? [])
        .map((e) => findCharacter(c, e.name))
        .filter((ch): ch is NonNullable<typeof ch> => ch !== undefined && ch.kind === k && !isOut(ch) && ch.hp > 0 && !placedNames.has(ch.name) && roomOf(c, ch) === room)
        .map((ch) => `${ch.name}${ch.hp}/${ch.maxHp}${(ch.tempHp ?? 0) > 0 ? `(+${ch.tempHp})` : ''}`);
      return [...placed, ...unplaced].join(' ');
    };
    const monsterGroup = legendEntries(tokens.filter((t) => t.kind === 'monster' && !t.down), grid).join(' ');
    const lines = [
      ...(allyGroup('pc') ? [`🔵 ${allyGroup('pc')}`] : []),
      ...(allyGroup('npc') ? [`🟢 ${allyGroup('npc')}`] : []),
      ...(monsterGroup ? [`🔴 ${monsterGroup}`] : []),
    ];
    const down = tokens.filter((t) => t.down).map((t) => t.name);
    if (down.length > 0) lines.push(`⚪ 倒地：${down.join('、')}`);
    const anyBuffRing = tokens.some((t) => !t.down && (t.buffs?.length ?? 0) > 0);
    const anyDebuffRing = tokens.some((t) => !t.down && (t.debuffs?.length ?? 0) > 0);
    if (anyBuffRing || anyDebuffRing) {
      const ringParts = [
        ...(anyBuffRing ? ['蓝圈=正面增益'] : []),
        ...(anyDebuffRing ? ['红圈=负面/受控'] : []),
      ];
      lines.push(`💠 状态圈：${ringParts.join('，')}`);
    }
    const roomZones = zonesInRoom(c, room);
    const roomAuras = activeVisualAurasInRoom(c, room, (ch) => !hiddenFromPlayers(ch), globalEffects);
    if (roomZones.length > 0 || roomAuras.length > 0) {
      const zParts = [
        ...roomZones.map(formatZonePlayerLegend),
        ...roomAuras.map((a) => `${a.name}（${a.caster}·${a.radius}尺光环）`),
      ];
      lines.push(`🌀 区域：${zParts.join('；')}`);
    }
    const areas = mapOf(c, room)?.areas ?? [];
    const objects = new Set(areas.filter(a => a.kind === 'object').map(areaName));
    const rough = new Set(areas.filter(a => a.kind === 'difficult' && (a.name || a.surface) && !surfaceBlocksWalk(a)).map(areaName));
    const hazards = new Set(areas.filter(surfaceBlocksWalk).map(areaName));
    const terrain = [
      ...(objects.size ? [`挡路：${[...objects].join('、')}`] : []),
      ...(rough.size ? [`难行：${[...rough].join('、')}`] : []),
      ...(hazards.size ? [`地面禁行，高飞可越：${[...hazards].join('、')}`] : []),
    ];
    if (terrain.length > 0) lines.push(`🧱 ${terrain.join('；')}`);
    // 门是图上的棕色格子，门外是浅色那几格：不说的话新玩家认不出来
    const doors = [...new Set(areas.filter((a) => a.kind === 'door').map((a) => {
      const name = a.name ?? '门';
      return a.to === undefined ? name : `${name}（通${plainRoomName(adv, a.to)}）`;
    }))];
    const hasOutside = areas.some((a) => a.kind === 'outside');
    if (doors.length > 0 || hasOutside) {
      lines.push(`🚪 ${[...(doors.length > 0 ? [`棕色格是门：${doors.join('、')}`] : []), ...(hasOutside ? ['门外的格子也能站人'] : [])].join('；')}`);
    }
    return lines.join('\n');
  }
  c = sharedCampaign(c);
  const lines: string[] = [];
  const positions = partyPositions(c);
  if (positions.size > 1) {
    lines.push(`📍 ${[...positions].map(([room, members]) => `${members.map((m) => m.name).join('、')}：${plainRoomName(adv, room)}`).join('｜')}`);
  } else {
    const focus = focusLabel(c, adv);
    lines.push(focus ? '📍 你们在：' + focus : '📍 红点是你们所在的区域；多段房间未定位时看红框');
  }
  const exits = exitsLine(c, adv, MAX_EXITS);
  if (exits !== undefined) lines.push(exits);
  return lines.join('\n');
}

/**
 * 图例条目。同名带编号的怪合成一条（「翼1–8=翼手族」），八只怪逐个列要占一整行；
 * 编号不连续就列出来（「翼1,3,5=翼手族」）。
 */
function legendEntries(
  tokens: readonly { name: string; label: string; z?: number; size?: CreatureSize; span?: number; buffs?: string[]; debuffs?: string[] }[],
  grid: GridKind = 'square',
): string[] {
  const entries: string[] = [];
  const packs = new Map<string, { prefix: string; base: string; nums: number[] }>();
  for (const t of tokens) {
    const alt = (t.z ?? 0) > 0 ? `↑${t.z}'` : '';
    const sz = (t.span ?? 1) > 1 ? `[${sizeLabel(t.size ?? 'large', t.span, grid)}]` : '';
    const tags = [...(t.debuffs ?? []), ...(t.buffs ?? [])];
    const st = tags.length > 0 ? `[${tags.join(',')}]` : '';
    const name = /^(.*?)(\d+)$/.exec(t.name);
    const label = /^(.*?)(\d+)$/.exec(t.label);
    if (alt !== '' || st !== '' || sz !== '' || name === null || label === null || name[2] !== label[2]) {
      entries.push(t.label === t.name ? `${t.name}${sz}${alt}${st}` : `${t.label}=${t.name}${sz}${alt}${st}`);
      continue;
    }
    const key = `${label[1]}=${name[1]}`;
    if (!packs.has(key)) {
      packs.set(key, { prefix: label[1]!, base: name[1]!, nums: [] });
      entries.push(key); // 占位，保持出现顺序
    }
    packs.get(key)!.nums.push(Number(name[2]));
  }
  return entries.map((e) => {
    const pack = packs.get(e);
    if (pack === undefined) return e;
    const nums = [...pack.nums].sort((a, b) => a - b);
    if (nums.length === 1) return `${pack.prefix}${nums[0]}=${pack.base}${nums[0]}`;
    const run = nums.every((n, i) => i === 0 || n === nums[i - 1]! + 1);
    return `${pack.prefix}${run ? `${nums[0]}–${nums[nums.length - 1]}` : nums.join(',')}=${pack.base}`;
  });
}

/** 说明文字里去掉书里的区域号，读起来顺（标题条里留着，对得上书里的地图） */
function plainRoomName(adv: Adventure, room: string): string {
  return roomName(adv, room).replace(/^\d+[a-zA-Z]?(–\d+[a-zA-Z]?)?\.\s*/, '');
}

/**
 * 画一张地图。view=battle 但交战房间还没有场地图时抛错（让调用方提示先画）；
 * 其余情况画不出来（没装 sharp）返回 undefined，调用方退回文字地图。
 */
export async function renderPartyMap(
  c: Campaign,
  adv: Adventure,
  outPath: string,
  view: MapView = 'auto',
  options: { schematic?: boolean; globalEffects?: Record<string, CustomEffectDef>; room?: string } = {},
): Promise<RenderedMap | undefined> {
  if (view === 'battle' || (view === 'auto' && c.initiative !== undefined)) {
    const room = options.room ?? battleRoom(c);
    if (privateRooms(c).includes(room)) throw new Error('分队房间尚未公开，确认共享后才能在群内展示。');
    const visible = (ch: Character): boolean => !hiddenFromPlayers(ch);
    if (!hasBattleCanvas(c, room, visible) && view === 'battle') throw new Error(`「${roomName(adv, room)}」还没有场地图`);
    const path = await renderBattleImage(c, adv, room, battleTitle(c, adv, room), outPath, visible, options.globalEffects);
    if (path !== undefined) return { path, kind: 'battle', room };
    if (view === 'battle') return undefined;
  }
  c = sharedCampaign(c);
  const title = exploreTitle(c, adv);
  const book = options.schematic === true ? undefined : await renderBookMap(c, adv, outPath, title);
  if (book !== undefined) return { path: book, kind: 'book' };
  const schematic = await renderMapPng(c, adv, outPath, title);
  return schematic === undefined ? undefined : { path: schematic, kind: 'schematic' };
}
