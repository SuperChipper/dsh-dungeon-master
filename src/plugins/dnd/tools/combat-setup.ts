/** 先攻和站位工具共用的阵型、房间与回合提示。 */
import { type Adventure, roomGraph } from '../../../dnd/adventure.ts';
import {
  type FormationInput, type Placement, type SideFormationSpec, ensureBattleMap, parseFormationRank, turnPositionNote,
} from '../../../dnd/battlefield.ts';
import { type Campaign, type Character, fightRooms, outsideRooms, resolveFightRoom } from '../../../dnd/campaign.ts';
import {
  canReact, findCharacter, inInitiative, isControlledBy, isDmDelegated, reactionBlocked, requireInitiative, roomOf,
} from '../../../dnd/combat-state.ts';
import type { CustomEffectDef } from '../../../dnd/custom-effects.ts';
import { type RoomGraph, exitsOf, findRoom, resolveRoom } from '../../../dnd/dungeon.ts';
import { areaName, terrainLine } from '../../../dnd/terrain.ts';
import { releaseObstacles } from '../../../dnd/devices.ts';
import { combatLedgerSuffix, int, str, strList } from './shared.ts';

function parseSideFormationSpec(raw: unknown, label: string): SideFormationSpec {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} 必须是对象，包含 front / mid / back 数组`);
  }
  const o = raw as Record<string, unknown>;
  const spacing = o.spacing;
  if (spacing !== undefined && spacing !== 'compact' && spacing !== 'normal' && spacing !== 'spread') {
    throw new Error(`${label}.spacing 只能是 compact / normal / spread`);
  }
  return {
    entry: str(o.entry ?? o.near ?? o.at), x: int(o.x), y: int(o.y), spacing,
    front: strList(o.front), mid: strList(o.mid ?? o.middle), back: strList(o.back ?? o.rear),
  };
}

export function parseFormationInput(value: unknown): FormationInput | undefined {
  if (value === undefined) return undefined;
  const base = parseSideFormationSpec(value, 'formation');
  const o = value as Record<string, unknown>;
  return {
    ...base, autoRest: o.auto_rest === true || o.autoRest === true,
    enemies: o.enemies === undefined ? undefined : parseSideFormationSpec(o.enemies, 'formation.enemies'),
  };
}

export function parsePlacements(value: unknown, allowOmit = false): Placement[] {
  if (value === undefined && allowOmit) return [];
  if (!Array.isArray(value)) throw new Error('dnd_position: set 要给 placements 数组或 formation 阵型');
  return value.map((raw) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const name = str(o.name);
    if (!name) throw new Error('placements 每一项要有 name');
    const near = str(o.near), mount = str(o.mount);
    const rank = parseFormationRank(o.rank);
    if (o.rank !== undefined && rank === undefined) {
      throw new Error(`${name} 的 rank 只能是 front / mid / back（或 前排 / 中排 / 后排）`);
    }
    if (o.x === undefined && o.y === undefined && near === undefined && rank === undefined && mount === undefined) {
      throw new Error(`${name} 要给 x/y、near、mount，或 rank（front/mid/back 按阵型自动摆位）`);
    }
    // 坐标保留原值，交给 setPositions 拒绝非整数，不能在这里先取整。
    return { name, near, mount, rank, mark: o.mark === true, x: o.x as number, y: o.y as number, z: o.z as number };
  });
}

/** 开战时的先攻加值表 {角色名: 骰子表达式}；数字也收，转成常数表达式 */
export function initiativeBonusArg(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [rawName, rawExpr] of Object.entries(value as Record<string, unknown>)) {
    const name = rawName.trim();
    const expr = typeof rawExpr === 'number' ? String(rawExpr) : str(rawExpr);
    if (name && expr) out[name] = expr;
  }
  return out;
}

/** 有指定房间时按 id 或名称匹配，省略则交给调用方选择默认房间。 */
export function resolveRoomId(graph: RoomGraph, value: unknown): string | undefined {
  const name = str(value);
  if (!name) return;
  const room = resolveRoom(graph, name);
  if (!room) throw new Error(`没有这个房间: ${name}`);
  return room.id;
}

/** dnd_position terrain 不给 room 时画哪间：当前行动者所在的房间，兜底主交战房，没开战就是队伍所在 */
export function fightRoom(c: Campaign): string {
  const current = c.initiative?.order[c.initiative.turn]?.name;
  const ch = current === undefined ? undefined : findCharacter(c, current);
  return (ch === undefined ? undefined : roomOf(c, ch)) ?? resolveFightRoom(c);
}

/**
 * 开战时关于场地的一段：模组写了场地图就先拷进战役档；有图就说从哪扇门进来、怎么贴门摆位，
 * 没图就要 DM 先画。冶炼洞窟那一仗是在空地上摆的人，门半路才补，「退到门外」没处放。
 */
export function battlemapHint(c: Campaign, adventure: Adventure, room: string): string {
  const graph = roomGraph(adventure);
  const authored = findRoom(graph, room);
  const map = ensureBattleMap(c, room, authored?.battlemap);
  if (authored?.board) releaseObstacles(c, authored);
  if (map === undefined) {
    const exits = exitsOf(graph, room).filter((e) => e.hidden !== true).map((e) => `${e.label}→${e.to}`);
    return '【场地】这间还没有场地图：先 dnd_position terrain 按房间描述画（width/height；墙 wall，门 door 并填 to=通往的房间 id，'
      + '门外走廊 outside，熔炉石柱这类 object，碎石水渠 difficult），存下来再进这间沿用；然后再 set 摆位。'
      + (exits.length > 0 ? `出口：${exits.join('；')}。` : '');
  }
  if (map.review === 'draft') return `【场地】${terrainLine(map)}`;
  const from = c.enteredFrom?.[room];
  const door = from === undefined ? undefined : map.areas.find((a) => a.kind === 'door' && a.to === from);
  // 从书里的地图生成的场地图只标了屋子轮廓外的墙；屋里的石柱、坑、隔墙、门要 DM 照房间描述补
  const artNote = map.art !== undefined && !map.areas.some((a) => a.kind !== 'wall')
    ? `这张场地图用模组地图做底图（dnd_map 发给玩家看），只标了屋子轮廓外的墙（涂黑的格子自动算墙）：屋里的石柱、坑、隔墙、门和障碍要按房间描述用 dnd_position terrain 补上（width=${map.width} height=${map.height} 不变就保留底图）。`
    : '';
  return `【场地】${terrainLine(map)}。${artNote}`
    + (door !== undefined
      ? `队伍是从「${areaName(door)}」进来的：PC 用 set placements near="${areaName(door)}" 摆在门边（或一次调用 dnd_position action="set" 传 formation={entry:"${areaName(door)}", front:[前排], mid:[中排], back:[后排]} 自动按前中后成阵，同时在 placements 或 formation.enemies 给出敌方站位）。`
      : 'PC 摆位可以用 near=门或地标的名字（推荐直接传 formation={front:[前排], mid:[中排], back:[后排]} 自动排布我方阵型，同时用 placements 或 formation.enemies 给出敌方站位）。');
}

/** 参战者里有人不在交战房间时的提醒：多半是赶过来了但没 dnd_move，战后位置会对不上 */
export function positionNote(c: Campaign, adventure: Adventure, names: readonly string[], rooms: ReadonlySet<string>): string {
  const away = outsideRooms(c, names, rooms);
  if (away.length === 0) return '';
  const graph = roomGraph(adventure);
  const where = away.map((a) => `${a.name}（在「${findRoom(graph, a.room)?.name ?? a.room}」）`).join('、');
  return `\n【DM】${where} 不在交战的房间。已经赶到的，轮到他时先 dnd_move 过来（不在先攻表里的随时能移动）；`
    + '真是隔着房间远程参战就不用管。';
}

export function orderLine(c: Campaign): string {
  const state = requireInitiative(c);
  return state.order.map((e, i) => `${i === state.turn ? '▶' : ''}${e.name}(${e.init})`).join(' > ');
}

/**
 * 战斗中有人走进交战房间、或者刷出了新怪时，提醒模型用 join 拉进先攻表；
 * 不提醒的话模型要么让他们一直站着不动，要么 end 再 start 把整场重来。
 */
export function combatJoinHint(c: Campaign, room: string, movers: string[], spawned: string[]): string | undefined {
  if (c.initiative === undefined) return undefined;
  const arrivals = fightRooms(c).has(room) ? movers : [];
  const late = [...arrivals, ...spawned].filter((name) => !inInitiative(c, name));
  if (late.length === 0) return undefined;
  return `【DM】战斗进行中，${late.join('、')} 还不在先攻表里。他们参战就调用 dnd_initiative join participants=[${late.join(', ')}]；`
    + '不要 end 再 start。';
}

export interface TurnPromptOptions {
  /** false = 这场战斗已经给过完整规则，只给一句精简提示；缺省 true */
  full?: boolean;
  /** 轮到的 PC 的玩家最近没发过言 */
  absent?: boolean;
}

/** 轮到某角色时给模型的指引：怪物继续结算，PC 必须停下等玩家 */
export function turnPrompt(ch: Character | undefined, name: string, options: TurnPromptOptions = {}): string {
  const full = options.full !== false;
  if (ch?.kind !== 'pc') {
    return full
      ? `轮到 ${name}（由你决定行动）。结算完调用 dnd_initiative next，直到轮到某个 PC 为止。`
      : `轮到 ${name}（你决定），结算完 next。`;
  }
  if (ch.hp === 0 && !ch.conditions.includes('稳定') && !ch.conditions.includes('死亡')) {
    return `轮到 ${name}（0 HP）：掷死亡豁免 dnd_check type=death，然后 dnd_initiative next。`;
  }
  if (isDmDelegated(ch)) {
    return full
      ? `轮到 ${name}（当前由 DM 托管接管，保留全部反应能力）。由你直接代为行动并结算（免 declared_by / 玩家按钮），结算完调用 dnd_initiative next，直到轮到其他真实玩家 PC 为止。`
      : `轮到 ${name}（DM 托管中），你代为结算后 next。`;
  }
  const delegateNick = ch.delegated?.mode === 'player' ? (ch.delegated.player ?? ch.delegated.playerId) : undefined;
  const player = delegateNick !== undefined
    ? `${delegateNick}（代 ${ch.player ?? '原玩家'}）`
    : (ch.player ?? '玩家');
  const absent = options.absent === true
    ? `${player} 最近 10 分钟没发过言：问一句等他，一直不回可用 dnd_character update delegate="队友名"|"dm" 托管（保留反应防丢），或 next dm_override=true 跳过并在回复里说明。`
    : '';
  if (!full) return `轮到 ${name}〈${player}〉：停下等他本人宣告（规矩同前）。${absent}`;
  return `轮到 ${name}〈${player}〉。到此停下：描述局面后问他做什么，等他本人宣告；`
    + '不要替他选目标、选武器或推断行动，这条回复里也不要再结算别人的回合。'
    + `回复发出后系统会自动给他发「结束回合」按钮，不用你在回复里画按钮或列菜单。${absent}`;
}

/**
 * 战斗里的回合提示：每场战斗 PC、怪物各给一次完整规则，之后只给精简一句——完整规则只在这里给（守则里只留了要点），
 * 每个回合整段重复只是在上下文里堆 token。破例（反应/借机攻击打断了顺序、goto 修过指针）后下一个 PC 回合再给一次完整的。
 * 会改 c.initiative 上的记录，调用方要在 store.update 里用。
 */
export function combatTurnPrompt(
  c: Campaign,
  name: string,
  extra: { recentSenders?: readonly string[]; force?: boolean; globalEffects?: Record<string, CustomEffectDef> } = {},
): string {
  const ch = findCharacter(c, name);
  const state = c.initiative;
  const player = ch?.kind === 'pc' && !isDmDelegated(ch);
  const kind = player ? 'pc' : 'monster';
  const absent = player && ch.playerId !== undefined && extra.recentSenders !== undefined
    && !extra.recentSenders.some((id) => isControlledBy(ch, id));
  if (state === undefined) return turnPrompt(ch, name, { absent });
  const briefed = state.briefed ?? [];
  const first = !briefed.includes(kind);
  const full = extra.force === true || first || (kind === 'pc' && state.rebrief === true);
  if (first) state.briefed = [...briefed, kind];
  if (kind === 'pc') delete state.rebrief;
  else if (extra.force === true) state.rebrief = true;
  const position = turnPositionNote(c, name, extra.globalEffects);
  const reaction = ch?.kind === 'pc' ? `\n反应 ${canReact(ch) && reactionBlocked(c, ch.name) === undefined ? 1 : 0}/1` : '';
  return `${turnPrompt(ch, name, { full, absent })}${reaction}${position.length > 0 ? `\n${position}` : ''}${combatLedgerSuffix(c)}`;
}
