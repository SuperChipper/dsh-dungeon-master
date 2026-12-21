/** 解析移动意图、选落点和规划路径。移动力、借机窗口与实际落位由 grid-move 结算。 */
import type { BattleCell, Campaign, Character, InitiativeState, ReactorOption } from './campaign.ts';
import {
  findCharacter, isAbsent, isOut, inInitiative, reactionBlocked, requireCharacter, requireInitiative,
  canReact, cellOf,
} from './combat-state.ts';
import {
  assertTurnActionAllowed, ensureTurnState, hasCondition, isIncapacitated, isInvisibleState,
  movementSpeedInfo,
} from './conditions.ts';
import type { CustomEffectDef } from './custom-effects.ts';
import type { Roller } from './dice.ts';
import {
  domainNamesAtCell, extraCellCostMultiplier, isFootprintHeavilyObscured, stepHazardNamesAt, zonesInRoom,
} from './zones.ts';
import {
  type Cell, type Reach, areaAt, blocksMove, cellKey, footprintBlocksMove, parseKey, pathTo, walk,
  footprintOutsideRoom, wallBetween, type WalkOptions,
} from './terrain.ts';
import { type GridKind, gridOf } from './grid.ts';
import {
  SIZE_NAMES, canGrappleTarget, canPassThroughHostile, dragNoSpeedPenalty, effectiveSizeOf,
  effectiveSpanOf, footprintCells, footprintDistanceFeet, footprintsOverlap2D, footprintsOverlap3D,
  sizeLabel,
} from './size.ts';
import {
  CELL_FEET, DEFAULT_SPEED, MELEE_REACH_FEET, MAX_COORD, distanceFeet, fmtCoord, isHostile, placedIn,
  mountOf, ridersOf, combatDistanceFeet, occupiedHint, occupant, requireCoord, requireAltitude, mapOf,
  spotCells, unknownSpot, terrainHere, characterReaches, fitsGrid,
} from './grid-position.ts';

export interface MoveRequest {
  x?: number;
  y?: number;
  /** 目标离地高度（尺，5 的非负整数倍；省略时保持当前高度） */
  z?: number;
  /** 走到这个人身边最近的空格（同 to=某人，留着兼容） */
  adjacentTo?: string;
  /** 走向一个人（贴上去）、地标或地形（门、门外、熔炉旁）；比让模型算坐标靠谱 */
  to?: string;
  /** 离这个人越远越好 */
  awayFrom?: string;
  /** 最多走多少尺（「往门口挪 10 尺」）；不给就用本回合剩下的移动力 */
  feet?: number;
  /** 走完必须还贴着这个人，做不到就报错（「贴着熊二往门口挪」） */
  keepAdjacent?: string;
  /** 冲刺：本回合移动力翻倍 */
  dash?: boolean;
  /** 拖着一个贴身的人走：每格算双倍，他落在你身后那一格 */
  drag?: string;
  /** 与一名友方角色交换站位（若距离超过 5 尺则先走到其相邻空格，再在对方同意下互换格子） */
  swap?: string;
  /** 友方玩家是否已同意本次交换站位（NPC/同一玩家控制/已传有效 ally_declared_by 或交互按钮确认后为 true） */
  swapApproved?: boolean;
  /** 撤离动作：这次移动不触发借机 */
  disengage?: boolean;
  /** 瞬移（迷踪步、任意门、妖精步等）：跳过路径堵路与借机、不扣步行移动力，仅校验落点合法与可选射程 feet */
  teleport?: boolean;
  /** 倒地时保持爬行（不自动扣半速起身，每格按双倍移动力计算） */
  crawl?: boolean;
  /** 挤压通过狭窄空间（大/巨/超巨型按小一档占格穿行，每格耗双倍移动力，并自动同步「挤压」状态） */
  squeeze?: boolean;
  /** 允许直接穿行伤害/控制类领域区域（默认在可用移动力内自动优先绕开危险区域） */
  enterHazards?: boolean;
  /** 特例豁免移动类状态限制（如自由行动戒指） */
  ignoreStateMods?: boolean;
  /** 反应/他人回合里的移动：不计入本回合移动力 */
  reaction?: boolean;
  /** 工具层移动必须暂停；纯路径查询仍可取得完整路线。不能由模型跳过。 */
  interrupt?: boolean;
  ignoredReactors?: string[];
}

export interface MoveResult {
  name: string;
  from: BattleCell;
  to: BattleCell;
  /** 移动者的有效占地格数（默认 1）与体型（仅多格时附带） */
  span?: number;
  size?: ReturnType<typeof effectiveSizeOf>;
  /** 房间网格形态（六边形时附带，供坐标格式化） */
  grid?: GridKind;
  feet: number;
  /** 本回合累计 */
  totalFeet: number;
  /** 本回合可用（冲刺算双倍） */
  speed: number;
  dashed: boolean;
  /** 这一步离开了谁的触及范围 */
  provokes: string[];
  /** 这一步「进入」了谁的长柄触及范围（长柄大师这类反向触发） */
  enters: Array<{ name: string; reach: number; reaction: string }>;
  disengaged: boolean;
  /** 本次为瞬移（不触发借机、不计入本回合步行移动力） */
  teleported?: boolean;
  /** 起点就贴着、一路没出过触及的敌人：贴身挪位不吃借机，明说出来免得 DM 误报 */
  stayedIn: string[];
  /** 被墙、障碍、敌人挡着绕了路 */
  detour: boolean;
  /** 落脚处的地形名（门、门外、干水渠） */
  where?: string;
  /** 走完贴着的敌人 */
  adjacent: string[];
  dragged?: { name: string; to: BattleCell };
  carriedRiders?: Array<{ name: string; to: BattleCell }>;
  swapped?: { name: string; from: BattleCell; to: BattleCell };
  /** 移动力不够、没走到想去的地方 */
  short?: string;
  notes: string[];
  opportunity?: { reactors: ReactorOption[]; resume: MoveRequest };
  swapConsent?: { ally: string; allyCell: BattleCell; resume: MoveRequest };
}

/** 按直线走过的格子（含起点终点）；没有场地图、直接给坐标时用 */
function straightPath(from: Cell, to: Cell): Cell[] {
  const steps = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y));
  if (steps === 0) return [{ x: from.x, y: from.y }];
  return Array.from({ length: steps + 1 }, (_, i) => ({
    x: Math.round(from.x + ((to.x - from.x) * i) / steps),
    y: Math.round(from.y + ((to.y - from.y) * i) / steps),
  }));
}

const minFeetFootprint = (cells: readonly Cell[], at: Cell, span: number, grid: GridKind = 'square'): number =>
  Math.min(...cells.map((c) => footprintDistanceFeet(at, span, c, 1, grid)));

function hasBlindOrSpecialSight(ch: Character): boolean {
  const text = `${ch.notes ?? ''} ${(ch.traits ?? []).join(' ')}`;
  return /盲视|blindsight|真实视觉|truesight|魔鬼视界|devil'?s\s*sight|震颤感知|tremorsense/i.test(text);
}

export interface MoveGridOptions {
  roller?: Roller;
  globalEffects?: Record<string, CustomEffectDef>;
}

function canFly(ch: Character): boolean {
  return (ch.flySpeed ?? 0) > 0 || ch.hover === true || hasCondition(ch, '飞行术');
}

function validateSwap(c: Campaign, ch: Character, from: BattleCell, request: MoveRequest, grid: GridKind,
  currentMount: Character | undefined, mountedRiders: Character[]) {
  if (request.swap === undefined) return;
  const swapPartner = requireCharacter(c, request.swap);
  const moverSize = effectiveSizeOf(ch);
  const rawSpan = effectiveSpanOf(ch);
  if (swapPartner.name === ch.name) throw new Error('不能和自己交换站位');
  if (currentMount !== undefined) {
    throw new Error(`${ch.name} 正骑在 ${currentMount.name} 身上，无法直接与队友换位（请先下马，或直接移动坐骑 ${currentMount.name}）`);
  }
  if (mountedRiders.length > 0) {
    throw new Error(`${ch.name} 背上正载着 ${mountedRiders.map((r) => r.name).join('、')}，无法直接与队友换位`);
  }
  if (mountOf(c, swapPartner.name) !== undefined || ridersOf(c, swapPartner.name).length > 0) {
    throw new Error(`${swapPartner.name} 当前处于骑乘状态，无法直接与队友交换站位`);
  }
  if (rawSpan !== effectiveSpanOf(swapPartner)) {
    throw new Error(`${ch.name}（${sizeLabel(moverSize, rawSpan, grid)}）与 ${swapPartner.name}（${sizeLabel(effectiveSizeOf(swapPartner), effectiveSpanOf(swapPartner), grid)}）占地格数不同，无法直接互换站位；请各自移动或由大体型方主动让位`);
  }
  if (request.drag !== undefined) throw new Error('swap（交换站位）与 drag（拖带）不能同时使用');
  if (request.x !== undefined || request.y !== undefined || request.to !== undefined || request.adjacentTo !== undefined || request.awayFrom !== undefined) {
    throw new Error('swap 会直接走向队友并互换所在格，无需同时传 x/y/to/adjacent_to/away_from');
  }
  if (isAbsent(swapPartner) || isOut(swapPartner) || swapPartner.hp <= 0) {
    throw new Error(`${swapPartner.name} 不在场或已倒地，无法配合交换站位`);
  }
  if (isHostile(ch, swapPartner)) {
    throw new Error(`${swapPartner.name} 是敌对单位，不能用友方换位（swap）交换站位`);
  }
  const swapAllyCell = cellOf(c, swapPartner);
  if (swapAllyCell === undefined || swapAllyCell.room !== from.room) {
    throw new Error(`${swapPartner.name} 不在当前房间的站位上`);
  }
  if (request.z !== undefined && request.z !== (swapAllyCell.z ?? 0)) {
    throw new Error(`swap 会与队友互换所在格，不能单独指定与 ${swapPartner.name} 不同的高度 z`);
  }
  if (request.ignoreStateMods === true) return { partner: swapPartner, cell: swapAllyCell, fearSources: [] };
  if (isIncapacitated(swapPartner)) {
    throw new Error(`${swapPartner.name} 当前处于失能状态，无法主动配合交换站位（若要拖带请用 drag）`);
  }
  const swapAllyMoveInfo = movementSpeedInfo(swapPartner, swapPartner.speed ?? DEFAULT_SPEED);
  if (swapAllyMoveInfo.zeroSpeed) {
    throw new Error(`${swapPartner.name} 当前移动速度为 0（${swapAllyMoveInfo.zeroReasons.join('、')}），无法主动配合交换站位`);
  }
  return { partner: swapPartner, cell: swapAllyCell, fearSources: swapAllyMoveInfo.fearSources };
}

export function canMakeOpportunityAttack(c: Campaign, other: Character): boolean {
  return inInitiative(c, other.name) && canReact(other) && !hasCondition(other, '失明') && reactionBlocked(c, other.name) === undefined;
}

function movementBudget(c: Campaign, state: InitiativeState, ch: Character, request: MoveRequest,
  isAirborneMove: boolean, currentMount: Character | undefined) {
  const reaction = request.reaction === true;
  const teleport = request.teleport === true;
  const ts = ensureTurnState(c);
  const normalMove = !teleport && !reaction && request.ignoreStateMods !== true;
  if (normalMove && (request.disengage === true || request.dash === true)) {
    assertTurnActionAllowed(ts, ch, 'action');
  }
  if (!teleport && request.disengage === true) {
    state.disengaged = [...new Set([...(state.disengaged ?? []), ch.name])];
    if (!reaction && ts?.actor === ch.name) ts.actionUsed ??= '撤离';
  }
  const disengaged = teleport || state.disengaged?.includes(ch.name) === true;

  const alreadyDashed = state.dashed?.includes(ch.name) === true;
  const wantsDash = !teleport && request.dash === true && !reaction;
  const plannedDash = alreadyDashed || wantsDash;
  const rawBaseSpeed = isAirborneMove
    ? (ch.flySpeed ?? (hasCondition(ch, '飞行术') ? 60 : (ch.speed ?? DEFAULT_SPEED)))
    : (ch.speed ?? DEFAULT_SPEED);
  const moveInfo = request.ignoreStateMods === true
    ? { baseSpeed: rawBaseSpeed, zeroSpeed: false, zeroReasons: [] as string[], notes: [] as string[], fearSources: [] as string[], hasUnboundFear: false }
    : movementSpeedInfo(ch, rawBaseSpeed);
  const baseSpeed = moveInfo.zeroSpeed ? rawBaseSpeed : moveInfo.baseSpeed;
  const plannedSpeed = baseSpeed * (plannedDash ? 2 : 1);
  const usedBefore = reaction ? 0 : state.moved?.[ch.name] ?? 0;
  const isProne = normalMove && hasCondition(ch, '倒地');
  const crawling = isProne && request.crawl === true;
  const autoStandUp = isProne && !crawling && ts?.stoodUp !== true;
  const standCost = autoStandUp ? Math.floor(baseSpeed / 2) : 0;
  const autoDismount = normalMove && currentMount !== undefined;
  const dismountCost = autoDismount ? Math.floor(baseSpeed / 2) : 0;
  if (autoStandUp && request.interrupt === true && usedBefore + standCost > plannedSpeed) {
    throw new Error(`${ch.name} 处于「倒地」，起身需先消耗一半速度（${standCost} 尺），但本回合只剩 ${Math.max(0, plannedSpeed - usedBefore)}/${plannedSpeed} 尺移动力；${plannedDash ? '' : '若冲刺请传 dash=true，'}若倒地爬行请传 crawl=true`);
  }
  if (autoDismount && request.interrupt === true && usedBefore + standCost + dismountCost > plannedSpeed) {
    throw new Error(`${ch.name} 正骑在 ${currentMount.name} 身上，下马需先消耗一半速度（${dismountCost} 尺），但本回合只剩 ${Math.max(0, plannedSpeed - usedBefore - standCost)}/${plannedSpeed} 尺移动力；${plannedDash ? '' : '若冲刺请传 dash=true，'}若本意是骑乘移动请改为移动坐骑 ${currentMount.name}`);
  }
  const used = usedBefore + standCost + dismountCost;
  const maxFeet = request.feet ?? (reaction ? baseSpeed : plannedSpeed - used);
  return {
    reaction, disengaged, ts, alreadyDashed, wantsDash, plannedDash, baseSpeed, moveInfo,
    plannedSpeed, usedBefore, crawling, autoStandUp, standCost, dismountCost, used, maxFeet,
  };
}

export function prepareMove(c: Campaign, name: string, request: MoveRequest, options: MoveGridOptions) {
  const state = requireInitiative(c);
  const ch = requireCharacter(c, name);
  const from = cellOf(c, ch);
  if (from === undefined) throw new Error(`${ch.name} 还没摆位，先 dnd_position set`);
  const map = mapOf(c, from.room);
  const grid = gridOf(map);
  const fromZ = from.z ?? 0;
  const moverSize = effectiveSizeOf(ch);
  const rawSpan = effectiveSpanOf(ch);
  if (map?.art?.strictShade && footprintOutsideRoom(map, from, rawSpan)) {
    throw new Error(`${ch.name} 原站位超出房间边界，请先用 dnd_position set 修正`);
  }
  const squeezingMove = (request.squeeze === true || hasCondition(ch, '挤压')) && rawSpan > 1;
  const moveSpan = squeezingMove ? rawSpan - 1 : rawSpan;
  const sizeNotes: string[] = [];
  const mountedRiders = ridersOf(c, ch.name);
  const riderNames = new Set(mountedRiders.map((r) => r.name));
  const currentMount = mountOf(c, ch.name);
  const currentMountCell = currentMount === undefined ? undefined : cellOf(c, currentMount);
  const swap = validateSwap(c, ch, from, request, grid, currentMount, mountedRiders);
  const teleport = request.teleport === true;
  if (teleport) {
    if (swap !== undefined) throw new Error('teleport（瞬移）与 swap（交换站位）不能同时使用');
    if (request.drag !== undefined) throw new Error('teleport（瞬移）不能与 drag（拖带）同时使用');
    if (request.dash === true || request.disengage === true || request.crawl === true) {
      throw new Error('teleport（瞬移）本身不触发借机且不消耗步行移动力，无需同时传 dash/disengage/crawl');
    }
  }
  const allyZ = swap?.cell.z ?? 0;
  const targetZ = swap !== undefined
    ? (request.swapApproved !== true && distanceFeet(from, swap.cell, grid) <= MELEE_REACH_FEET ? fromZ : allyZ)
    : (request.z !== undefined ? requireAltitude(request.z, 'z', map?.ceiling) : fromZ);
  const isAirborneMove = fromZ > 0 || targetZ > 0 || allyZ > 0;
  const explicit = request.x !== undefined || request.y !== undefined;
  const target = request.to ?? request.adjacentTo;
  const pureVertical = swap === undefined && !explicit && target === undefined && request.awayFrom === undefined && request.z !== undefined;
  const stayingOnMount = currentMount !== undefined && currentMountCell !== undefined && targetZ === (currentMountCell.z ?? 0)
    && (pureVertical || (explicit && footprintsOverlap2D(
      { x: request.x ?? from.x, y: request.y ?? from.y }, moveSpan, currentMountCell, effectiveSpanOf(currentMount), grid,
    )));
  if ((targetZ > 0 || allyZ > 0) && !canFly(ch) && !stayingOnMount && request.ignoreStateMods !== true) {
    if (teleport) {
      sizeNotes.push(`${ch.name} 瞬移至离地 z=${targetZ} 尺（无飞行速度，若无攀爬/蛛行/高台支撑请按坠落结算）`);
    } else {
      throw new Error(`${ch.name} 没有飞行速度（fly_speed）也未处于「飞行术」状态，无法升空到 z=${Math.max(targetZ, allyZ)} 尺`);
    }
  }

  const leavingMount = currentMountCell && !stayingOnMount ? currentMount : undefined;
  const budget = movementBudget(c, state, ch, request, isAirborneMove, leavingMount);
  const { reaction, disengaged, crawling } = budget;

  const dragged = request.drag === undefined ? undefined : requireCharacter(c, request.drag);
  if (dragged !== undefined) {
    const at = cellOf(c, dragged);
    if (at === undefined || at.room !== from.room || combatDistanceFeet(c, at, dragged, from, ch, grid) > MELEE_REACH_FEET) throw new Error(`${dragged.name} 不在 ${ch.name} 身边，拖不了；先走过去`);
    if (!canGrappleTarget(moverSize, effectiveSizeOf(dragged))) {
      sizeNotes.push(`${dragged.name}（${SIZE_NAMES[effectiveSizeOf(dragged)]}）比 ${ch.name}（${SIZE_NAMES[moverSize]}）大 2 档以上，按 5e 规则常规擒抱无法拖带，请确认是否有特殊能力`);
    }
  }
  const keep = request.keepAdjacent === undefined ? undefined : requireCharacter(c, request.keepAdjacent);
  const keepCell = keep === undefined ? undefined : cellOf(c, keep);
  if (keep !== undefined && (keepCell === undefined || keepCell.room !== from.room)) throw new Error(`${keep.name} 不在这个房间的站位上`);

  const others = placedIn(c, from.room).filter(({ ch: o }) => o.name !== ch.name && o.name !== dragged?.name && !riderNames.has(o.name));
  const foes = others.filter(({ ch: o }) => isHostile(ch, o));
  const moverInvisible = request.ignoreStateMods !== true && isInvisibleState(ch) && !hasCondition(ch, '妖火');
  const reactors = disengaged || moverInvisible ? [] : foes.filter(({ ch: other }) =>
    canMakeOpportunityAttack(c, other) && !request.ignoredReactors?.includes(other.name));
  const dragFactor = dragged && !dragNoSpeedPenalty(moverSize, effectiveSizeOf(dragged)) ? 2 : 1;
  const factor = dragFactor * (crawling ? 2 : 1) * (squeezingMove ? 2 : 1);
  return {
    c, state, ch, from, map, grid, request, options, swap, target, explicit, pureVertical, teleport, reaction, fromZ, targetZ,
    moverSize, rawSpan, moveSpan, squeezingMove, sizeNotes, mountedRiders, currentMount, currentMountCell,
    budget, dragged, keep, keepCell, others, foes, reactors, dragFactor, factor,
  };
}

export type GridMove = ReturnType<typeof prepareMove>;

function atHeight(at: Cell, z: number, room: string): BattleCell {
  return { x: at.x, y: at.y, ...(z > 0 ? { z } : {}), room };
}

export function blockedSight(m: GridMove, other: Character, reactorCell: BattleCell, moverCell: BattleCell): string | undefined {
  if (hasBlindOrSpecialSight(other)) return;
  const obs = isFootprintHeavilyObscured(m.c, moverCell, m.moveSpan) ?? isFootprintHeavilyObscured(m.c, reactorCell, effectiveSpanOf(other));
  if (obs !== undefined) return `「${obs.name}」遮蔽视线，${other.name} 无法借机攻击`;
}

function routeRules(m: GridMove) {
  const { c, ch, map, from, fromZ, targetZ, moveSpan, moverSize, grid, foes, others, keep, keepCell, reactors, options, factor } = m;
  // 普通移动 walk 已查全部占地；挤压和载有更大骑手时仍要让完整占地留在轮廓内。
  const fullSpan = Math.max(m.rawSpan, ...m.mountedRiders.map(effectiveSpanOf));
  const crossesEdge = (at: Cell) => fullSpan > moveSpan && footprintOutsideRoom(map, at, fullSpan);
  const keepSpan = keep === undefined ? 1 : effectiveSpanOf(keep);
  const nearKeep = (at: Cell) => keepCell === undefined
    || footprintDistanceFeet({ ...at, z: targetZ }, moveSpan, keepCell, keepSpan, grid) <= MELEE_REACH_FEET;
  const overlaps = (at: Cell, { ch: other, cell }: typeof others[number]) =>
    footprintsOverlap3D({ ...at, z: targetZ }, moveSpan, cell, effectiveSpanOf(other), grid);
  const occupied = (at: Cell, z = targetZ, allowFoes = false) =>
    !(at.x === from.x && at.y === from.y && z === fromZ)
    && others.some(o => (!allowFoes || !isHostile(ch, o.ch)) && overlaps(at, o));

  // 体型相差两档以上可穿过敌人格，按难行计费，仍不能停留。
  const meetsFoe = (at: Cell, passable: boolean) =>
    foes.some(o => overlaps(at, o) && canPassThroughHostile(moverSize, effectiveSizeOf(o.ch)) === passable);
  const terrainCost = (at: Cell, z: number) => Math.max(
    extraCellCostMultiplier(c, ch, { ...at, z }, from.room, options.globalEffects, moveSpan), meetsFoe(at, true) ? 2 : 1,
  );
  const stepCost = (step: BattleCell) => {
    const z = step.z ?? 0;
    const difficult = z < 15 && map !== undefined && footprintCells(step, moveSpan, grid).some(fc => areaAt(map, fc)?.kind === 'difficult');
    return CELL_FEET * factor * Math.max(difficult ? 2 : 1, terrainCost(step, z));
  };
  const provokes = (a: Cell, b: Cell) => {
    // 下降时，寻路的第一步仍从角色实际的离地高度出发。
    const a3 = { ...a, ...(targetZ > 0 ? { z: targetZ } : {}), room: from.room };
    return reactors.filter(({ ch: other, cell }) => {
      if (blockedSight(m, other, cell, a3)) return false;
      const span = effectiveSpanOf(other);
      const before = footprintDistanceFeet(a3, moveSpan, cell, span, grid);
      const after = footprintDistanceFeet({ ...b, z: targetZ }, moveSpan, cell, span, grid);
      return characterReaches(other).some(reach => before <= reach && after > reach);
    }).length;
  };
  const hazards = (a: Cell, b: Cell, z: number) =>
    stepHazardNamesAt(c, ch, { ...a, z }, { ...b, z }, from.room, options.globalEffects, moveSpan);
  const reach = (limits: Partial<WalkOptions>, avoidAtZ?: number) => walk(map, from, {
    provokes, costFactor: factor, highAltitude: fromZ >= 15 && targetZ >= 15,
    cellCostMultiplier: at => terrainCost(at, targetZ), span: moveSpan, ...limits,
    blocked: at => crossesEdge(at) || (limits.blocked?.(at) ?? meetsFoe(at, false)),
    avoid: avoidAtZ === undefined ? undefined : (a, b) => hazards(a, b, avoidAtZ).length > 0,
  });
  return { nearKeep, occupied, overlaps, stepCost, hazards, reach, crossesEdge };
}

type RouteRules = ReturnType<typeof routeRules>;
type Score = (at: Cell) => number;
interface Landing {
  at: Cell;
  score: number;
  feet: number;
  provokes: number;
}

interface Route {
  dest: Cell;
  path: Cell[];
  feet: number;
  short?: string;
  avoided?: string[];
  targetScore?: Score;
  allyDest?: BattleCell;
}

function bestLanding(reached: Map<string, Reach>, score: (at: Cell) => number | undefined) {
  let best: Landing | undefined;
  for (const [k, { feet, provokes }] of reached) {
    const at = parseKey(k);
    const s = score(at);
    if (s === undefined) continue;
    if (!best || s < best.score || (s === best.score && (feet < best.feet || (feet === best.feet && provokes < best.provokes)))) {
      best = { at, score: s, feet, provokes };
    }
  }
  return best;
}

// 三种走法共用一次最短路、必要时一次避险路。各走法分别判断绕行能否达到原目标。
function walkingRoute(m: GridMove, rules: RouteRules, limits: Partial<WalkOptions>,
  pick: (cells: Map<string, Reach>) => Landing | undefined,
  preferSafe: (safe: Pick<Landing, 'feet' | 'score'>, direct: Pick<Landing, 'feet' | 'score'>) => boolean,
  z = m.targetZ,
) {
  const find = (avoidAtZ?: number) => {
    const reached = rules.reach(limits, avoidAtZ);
    const best = pick(reached);
    if (!best) return;
    return { dest: best.at, feet: best.feet, score: best.score, path: pathTo(reached, best.at)! };
  };
  const direct = find();
  if (!direct || m.request.enterHazards === true) return direct;
  const hazards = new Set<string>();
  for (let i = 1; i < direct.path.length; i++) {
    for (const name of rules.hazards(direct.path[i - 1]!, direct.path[i]!, z)) hazards.add(name);
  }
  if (!hazards.size) return direct;
  const safe = find(z);
  return safe && preferSafe(safe, direct) ? { ...safe, avoided: [...hazards] } : direct;
}

function checkOccupant(m: GridMove, dest: Cell, hint = '换一格，或用 to'): void {
  const { c, from, ch, targetZ, moveSpan, swap, request, dragged } = m;
  const at = { ...dest, z: targetZ };
  const blocker = occupant(c, from.room, at, ch.name, moveSpan);
  if (!blocker || blocker === dragged || (request.swapApproved === true && blocker === swap?.partner)) return;
  throw new Error(`${fmtCoord(at)} 已经站着 ${blocker.name}，${hint}${occupiedHint(ch, blocker)}`);
}

function coordinateRoute(m: GridMove, rules: RouteRules): Route {
  const { c, ch, state, grid, map, request, teleport, from, target, targetZ, moveSpan, moverSize,
    pureVertical, rawSpan, squeezingMove, foes, factor } = m;
  const { maxFeet } = m.budget;
  if (target !== undefined || request.awayFrom !== undefined) throw new Error('x/y 和 to/away_from 二选一');
  const start = { x: from.x, y: from.y };
  const dest = pureVertical ? start : { x: requireCoord(request.x ?? from.x, 'x'), y: requireCoord(request.y ?? from.y, 'y') };
  if (!pureVertical && !fitsGrid(dest, moveSpan, grid)) {
    throw new Error(`${ch.name}（${sizeLabel(moverSize, moveSpan, grid)}）在 (${dest.x},${dest.y}) 超出坐标范围 0-${MAX_COORD}`);
  }
  if (rules.crossesEdge(dest)) throw new Error(`${ch.name} 的完整占地超出房间边界，换一格或传 to`);
  if (footprintBlocksMove(map, dest, moveSpan, targetZ >= 15)) {
    if (pureVertical) throw new Error(`(${dest.x},${dest.y}) 无法${teleport ? '落脚' : '停靠'}`);
    const blockedCell = footprintCells(dest, moveSpan, grid).find((fc) => blocksMove(map, fc, targetZ >= 15)) ?? dest;
    if (teleport) throw new Error(`(${blockedCell.x},${blockedCell.y}) 是${terrainHere(map!, blockedCell)}，无法瞬移落脚；换一格或传 to`);
    const sqHint = rawSpan > 1 && !squeezingMove ? '（大体型要挤过狭窄门廊可传 squeeze=true）' : '';
    throw new Error(`(${blockedCell.x},${blockedCell.y}) 是${terrainHere(map!, blockedCell)}，站不上去；要去旁边用 to${sqHint}`);
  }
  checkOccupant(m, dest, pureVertical ? '换一格或换高度' : teleport ? '无法瞬移到已被占用的格子' : undefined);
  if (teleport) {
    const feet = distanceFeet(from, { ...dest, z: targetZ }, grid);
    if (request.feet !== undefined && feet > request.feet) {
      throw new Error(`瞬移距离 ${feet} 尺超过上限 ${request.feet} 尺（起点 ${fmtCoord(from)} → 目标 ${fmtCoord({ ...dest, z: targetZ })}）`);
    }
    return { dest, path: [start, dest], feet };
  }
  if (pureVertical) return { dest, path: [start], feet: 0 };
  const hasExtraTerrain = map !== undefined || foes.length > 0 || (state.zones?.length ?? 0) > 0
    || c.characters.some((o) => o.name !== ch.name && (o.activeStates?.length ?? 0) > 0);
  if (!hasExtraTerrain) {
    const path = straightPath(from, dest);
    return { dest, path, feet: (path.length - 1) * CELL_FEET * factor };
  }
  const route = walkingRoute(m, rules, { stopAt: dest }, reached => {
    const hit = reached.get(cellKey(dest));
    return hit && { at: dest, score: 0, feet: hit.feet, provokes: hit.provokes };
  }, (safe, direct) => safe.feet <= Math.max(maxFeet, direct.feet));
  if (route) return route;
  const sqHint = rawSpan > 1 && !squeezingMove ? `（${ch.name} 当前为${sizeLabel(moverSize, rawSpan, grid)}，若要挤过狭窄通道/门洞请传 squeeze=true）` : '';
  throw new Error(`走不到 (${dest.x},${dest.y})：被墙或敌人堵死了${sqHint}`);
}

function teleportToGoal(m: GridMove, rules: RouteRules, score: Score, goal: string): Route {
  const { c, ch, map, from, grid, request, targetZ, moveSpan, keep, options, target } = m;
  const maxTeleportFeet = request.feet;
  const rangeLimit = maxTeleportFeet ?? (map !== undefined ? Math.max(map.width, map.height) * CELL_FEET : 30);
  const radiusCells = Math.ceil(rangeLimit / CELL_FEET);
  const x0 = map !== undefined ? 0 : Math.max(0, from.x - radiusCells);
  const y0 = map !== undefined ? 0 : Math.max(0, from.y - radiusCells);
  const x1 = map !== undefined ? map.width - 1 : Math.min(MAX_COORD, from.x + radiusCells);
  const y1 = map !== undefined ? map.height - 1 : Math.min(MAX_COORD, from.y + radiusCells);
  let best: { at: Cell; s: number; dist: number; hazardous: boolean } | undefined;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const at = { x, y };
      if (!fitsGrid(at, moveSpan, grid)) continue;
      const dist = distanceFeet(from, { ...at, z: targetZ }, grid);
      if (maxTeleportFeet !== undefined && dist > maxTeleportFeet) continue;
      if (rules.crossesEdge(at) || footprintBlocksMove(map, at, moveSpan, targetZ >= 15)) continue;
      if (rules.occupied(at) || !rules.nearKeep(at)) continue;
      const s = score(at);
      const hazardous = request.enterHazards !== true
        && stepHazardNamesAt(c, ch, from, { ...at, z: targetZ }, from.room, options.globalEffects, moveSpan).length > 0;
      if (
        best === undefined
        || s < best.s
        || (s === best.s && Number(hazardous) < Number(best.hazardous))
        || (s === best.s && hazardous === best.hazardous && dist < best.dist)
      ) {
        best = { at, s, dist, hazardous };
      }
    }
  }
  if (best === undefined) {
    throw new Error(`${maxTeleportFeet !== undefined ? `${maxTeleportFeet} 尺射程内` : '房间内'}没有可瞬移落脚的空格`);
  }
  let short: string | undefined;
  if (target !== undefined && best.s > 0) {
    const limit = keep !== undefined ? `要贴着 ${keep.name}，最多` : maxTeleportFeet !== undefined ? `限 ${maxTeleportFeet} 尺射程，最近只够` : '最近只够';
    short = `${limit}瞬移到这里，离 ${goal} 还有 ${best.s} 尺`;
  }
  return { dest: best.at, path: [from, best.at], feet: best.dist, short };
}

function goalRoute(m: GridMove, rules: RouteRules): Route {
  const { c, ch, from, grid, request, target, targetZ, moveSpan, moverSize, keep, teleport,
    rawSpan, squeezingMove, factor } = m;
  const { plannedDash, plannedSpeed, used, maxFeet } = m.budget;
  if (target === undefined && request.awayFrom === undefined) {
    throw new Error(`${teleport ? 'teleport' : 'move'} 要给 x/y/z，或者 to / adjacent_to / away_from 之一`);
  }
  if (target !== undefined && request.awayFrom !== undefined) throw new Error('to 和 away_from 二选一');
  if (!teleport && maxFeet < CELL_FEET * factor) {
    throw new Error(`${ch.name} 这回合的移动力用完了（已走 ${used}/${plannedSpeed} 尺）${plannedDash ? '' : '；冲刺传 dash=true'}`);
  }
  let score: (at: Cell) => number;
  let goal: string;
  if (target !== undefined) {
    const spot = spotCells(c, from.room, target);
    if (spot === undefined) throw unknownSpot(c, from.room, target);
    // 人和挡路的东西：贴上去就算到；门、门外这种能站的地方：要站进去
    score = spot.blocking
      ? (at) => Math.max(0, minFeetFootprint(spot.cells, at, moveSpan, grid) - MELEE_REACH_FEET)
      : (at) => minFeetFootprint(spot.cells, at, moveSpan, grid);
    goal = spot.label;
  } else {
    const away = requireCharacter(c, request.awayFrom!);
    const awayCell = cellOf(c, away);
    if (awayCell === undefined || awayCell.room !== from.room) throw new Error(`${away.name} 不在这个房间的站位上`);
    const awaySpan = effectiveSpanOf(away);
    score = (at) => -footprintDistanceFeet({ ...at, z: targetZ }, moveSpan, awayCell, awaySpan, grid);
    goal = `远离 ${away.name}`;
  }
  if (teleport) return teleportToGoal(m, rules, score, goal);
  const best = walkingRoute(m, rules, { maxFeet },
    reached => bestLanding(reached, at => !rules.occupied(at) && rules.nearKeep(at) ? score(at) : undefined),
    (safe, direct) => safe.score <= direct.score,
  );
  if (!best) {
    const sqHint = rawSpan > 1 && !squeezingMove ? `（${ch.name} 为${sizeLabel(moverSize, rawSpan, grid)}，挤过狭道可传 squeeze=true）` : '';
    throw new Error(`${keep === undefined ? '' : `贴着 ${keep.name} 的`}格子都走不到或站满了${sqHint}`);
  }
  let short: string | undefined;
  if (target !== undefined && best.score > 0) {
    const limit = keep !== undefined ? `要贴着 ${keep.name}，最多` : request.feet !== undefined ? `限 ${request.feet} 尺，只够` : '移动力只够';
    short = `${limit}走到这里，离 ${goal} 还有 ${best.score} 尺`;
  }
  return { ...best, short, targetScore: target === undefined ? undefined : score };
}

function swapRoute(m: GridMove, rules: RouteRules, swap: NonNullable<GridMove['swap']>): Route {
  const { c, ch, grid, map, request, from, fromZ, options, factor, keepCell, keep } = m;
  const { maxFeet, plannedDash, plannedSpeed } = m.budget;
  const { partner: swapPartner, cell: swapAllyCell, fearSources } = swap;
  const allyZ = swapAllyCell.z ?? 0;
  const stepHigh = allyZ >= 15;
  const mapMult = !stepHigh && map !== undefined && areaAt(map, swapAllyCell)?.kind === 'difficult' ? 2 : 1;
  const zoneMult = extraCellCostMultiplier(c, ch, swapAllyCell, from.room, options.globalEffects);
  const swapStepFeet = CELL_FEET * factor * Math.max(mapMult, zoneMult);
  const alreadyAdjacent = distanceFeet(from, swapAllyCell, grid) <= MELEE_REACH_FEET
    && (from.x !== swapAllyCell.x || from.y !== swapAllyCell.y || fromZ !== allyZ)
    && wallBetween(map, from, swapAllyCell) === undefined;
  const swapAdjZ = alreadyAdjacent ? fromZ : allyZ;
  if (swapAdjZ > 0 && !canFly(swapPartner) && request.ignoreStateMods !== true) {
    const where = alreadyAdjacent ? `换到空中 z=${swapAdjZ} 尺位置` : `在空中 z=${swapAdjZ} 尺交换站位`;
    throw new Error(`${swapPartner.name} 没有飞行能力，无法${where}`);
  }
  if (keepCell !== undefined && distanceFeet(swapAllyCell, keepCell, grid) > MELEE_REACH_FEET) {
    throw new Error(`与 ${swapPartner.name} 交换站位后在 ${fmtCoord(swapAllyCell)}，不再贴着 ${keep!.name}`);
  }
  let approach: Route;
  if (alreadyAdjacent) {
    if (maxFeet < swapStepFeet) {
      throw new Error(`${ch.name} 剩余移动力不足以与 ${swapPartner.name} 交换站位（需 ${swapStepFeet} 尺，可用 ${Math.max(0, maxFeet)}/${plannedSpeed} 尺${plannedDash ? '' : '；冲刺传 dash=true'}）`);
    }
    const dest = { x: from.x, y: from.y };
    approach = { dest, path: [dest], feet: 0 };
  } else {
    const needed = (feet: number) => Math.max(feet + swapStepFeet, Math.abs(allyZ - fromZ) * factor);
    const best = walkingRoute(m, rules, {}, reached => bestLanding(reached, at => {
      if (rules.occupied(at, swapAdjZ)) return;
      if (distanceFeet({ ...at, z: swapAdjZ }, swapAllyCell, grid) > MELEE_REACH_FEET) return;
      if (at.x === swapAllyCell.x && at.y === swapAllyCell.y && swapAdjZ === allyZ) return;
      if (wallBetween(map, at, swapAllyCell) === undefined) return 0;
    }), safe => needed(safe.feet) <= maxFeet, swapAdjZ);
    if (!best) throw new Error(`无法与 ${swapPartner.name} 交换站位：其周围 5 尺没有可落脚的空格（被墙壁或其他生物堵满）`);
    const totalNeeded = needed(best.feet);
    if (totalNeeded > maxFeet) {
      throw new Error(`${ch.name} 移动力不足以走到 ${swapPartner.name} 身边并完成换位（共需 ${totalNeeded} 尺，当前可用 ${Math.max(0, maxFeet)}/${plannedSpeed} 尺${plannedDash ? '' : '；若使用冲刺请传 dash=true'}）`);
    }
    approach = best;
  }
  const allyDest = atHeight(approach.dest, swapAdjZ, from.room);
  if (footprintOutsideRoom(map, allyDest, m.rawSpan) || footprintOutsideRoom(map, swapAllyCell, m.rawSpan)) {
    throw new Error('换位后占地超出房间边界，请先用 dnd_position set 修正站位');
  }
  for (const name of fearSources) {
    const source = findCharacter(c, name);
    if (!source) continue;
    const cell = cellOf(c, source);
    if (cell?.room === from.room && distanceFeet(allyDest, cell, grid) < distanceFeet(swapAllyCell, cell, grid)) {
      throw new Error(`${swapPartner.name} 正对 ${source.name} 处于「恐慌」状态，不能通过换位移向恐惧源`);
    }
  }
  if (request.swapApproved !== true) return approach;
  const dest = { x: swapAllyCell.x, y: swapAllyCell.y };
  return { ...approach, dest, path: [...approach.path, dest], feet: approach.feet + swapStepFeet, allyDest };
}

function trajectory(m: GridMove, route: Route): BattleCell[] {
  const { from, fromZ, targetZ, teleport } = m;
  const { path, dest } = route;
  const start = atHeight(from, fromZ, from.room);
  if (teleport) {
    if (dest.x === from.x && dest.y === from.y && targetZ === fromZ) return [start];
    return [start, atHeight(dest, targetZ, from.room)];
  }
  const horizontal = path.length - 1;
  const steps = Math.max(horizontal, Math.abs(targetZ - fromZ) / CELL_FEET);
  if (!steps) return [start];
  return Array.from({ length: steps + 1 }, (_, k) => {
    const at = path[Math.round(k * horizontal / steps)]!;
    const z = Math.round((fromZ + (targetZ - fromZ) * k / steps) / CELL_FEET) * CELL_FEET;
    return atHeight(at, z, from.room);
  });
}

export function planRoute(m: GridMove) {
  const { c, ch, from, grid, moveSpan, targetZ, keep, teleport, request, factor, swap, options } = m;
  if (teleport && request.feet !== undefined && request.feet < 0) throw new Error('teleport 射程 feet 不能为负数');
  const rules = routeRules(m);
  let route: Route;
  if (m.explicit || m.pureVertical) {
    route = coordinateRoute(m, rules);
  } else {
    route = swap ? swapRoute(m, rules, swap) : goalRoute(m, rules);
    checkOccupant(m, route.dest);
  }
  if (keep && !rules.nearKeep(route.dest)) {
    throw new Error(`走到 ${fmtCoord({ ...route.dest, z: targetZ })} 就不贴着 ${keep.name} 了；不给坐标、传 to + keep_adjacent，工具会挑贴着他的格子`);
  }
  const path3d = trajectory(m, route);
  let feet = route.feet;
  if (!teleport) {
    feet = route.path.length === 1
      ? path3d.slice(1).reduce((sum, step) => sum + CELL_FEET * factor * extraCellCostMultiplier(c, ch, step, from.room, options.globalEffects, moveSpan), 0)
      : Math.max(feet, Math.abs(targetZ - m.fromZ) * factor);
  }
  if (!teleport && !m.reaction) {
    for (const srcName of m.budget.moveInfo.fearSources) {
      const srcCh = findCharacter(c, srcName);
      if (!srcCh) continue;
      const srcCell = cellOf(c, srcCh);
      if (srcCell?.room !== from.room) continue;
      const distance = (at: BattleCell) => footprintDistanceFeet(at, moveSpan, srcCell, effectiveSpanOf(srcCh), grid);
      const startDist = distance(from);
      if (path3d.some((step, i) => i > 0 && distance(step) < startDist)) {
        throw new Error(`${ch.name} 正对 ${srcCh.name} 处于「恐慌」状态，不能主动移向恐惧源（若免疫或强制位移请传 ignore_state_mods=true 或用 set）`);
      }
    }
  }
  return { ...route, feet, path3d, rules };
}

/** 伤害可能使专注结束，提示按结算后的领域和实际走过的路段重新查询。 */
export function addDomainNotes(m: GridMove, plan: ReturnType<typeof planRoute>, speed: number, committedDash: boolean,
  carriedRiders: NonNullable<MoveResult['carriedRiders']>, notes: string[]): void {
  const { c, ch, from, options, moveSpan, reaction, teleport, foes, targetZ } = m;
  const { usedBefore, standCost, used, baseSpeed } = m.budget;
  const { rules, path3d, dest, targetScore, feet, avoided: avoidedHazards = [] } = plan;
  const leftAfterMove = reaction ? 0 : Math.max(0, speed - (m.state.moved?.[ch.name] ?? 0));
  const crossedDomains = new Set<string>();
  const crossedHazards = new Set<string>();
  let firstDomainEntryIdx: number | undefined;
  const domainsAt = (at: BattleCell) => domainNamesAtCell(c, ch, at, from.room, options.globalEffects, moveSpan);
  let prevDom = domainsAt(from);
  for (let i = 1; i < path3d.length; i++) {
    const curDom = domainsAt(path3d[i]!);
    const stepHaz = stepHazardNamesAt(c, ch, path3d[i - 1]!, path3d[i]!, from.room, options.globalEffects, moveSpan);
    for (const h of stepHaz) crossedHazards.add(h);
    for (const name of [...stepHaz, ...curDom]) {
      crossedDomains.add(name);
      if (firstDomainEntryIdx === undefined && !prevDom.includes(name)) firstDomainEntryIdx = i;
    }
    prevDom = curDom;
  }
  if (avoidedHazards.length > 0 && crossedHazards.size === 0) {
    notes.push(
      `已自动绕开领域/区域「${avoidedHazards.join('、')}」（走安全路线耗 ${feet} 尺，未触发区域效果${!reaction ? `；本回合还剩 ${leftAfterMove}/${speed} 尺移动力，可在攻击/动作后继续拆分移动` : ''}；若玩家本意是直线穿行该区域可 dnd_undo 后传 enter_hazards=true）`,
    );
  }
  if (!teleport && crossedDomains.size > 0) {
    const splitTips: string[] = [];
    if (firstDomainEntryIdx !== undefined && !reaction) {
      const edgeCell = path3d[firstDomainEntryIdx - 1]!;
      const edgeFeet = path3d.slice(1, firstDomainEntryIdx).reduce((sum, st) => sum + rules.stepCost(st), 0);
      const leftAtEdge = Math.max(0, speed - (usedBefore + standCost + edgeFeet));
      splitTips.push(
        `若不想直接踩进领域，可 dnd_undo 后先停在域外边缘 ${fmtCoord(edgeCell)}（耗 ${edgeFeet} 尺，还剩 ${leftAtEdge}/${speed} 尺），先执行攻击/推撞/施法/换位等动作，再用剩余移动力拆分移动`,
      );
    }
    if (crossedHazards.size > 0 && !reaction) {
      const safeGoal = (reached: Map<string, Reach>, allowFoes = false) => {
        if (!targetScore) {
          const hit = reached.get(cellKey(dest));
          return hit && { at: dest, feet: hit.feet };
        }
        return bestLanding(reached, at =>
          !rules.occupied(at, targetZ, allowFoes) && rules.nearKeep(at) && targetScore(at) === 0 ? 0 : undefined);
      };
      if (foes.length > 0) {
        const unblockedReached = rules.reach({ blocked: () => false, maxFeet: Math.max(speed - used, feet) }, targetZ);
        const unblockedGoal = safeGoal(unblockedReached, true);
        if (unblockedGoal) {
          const uPath = pathTo(unblockedReached, unblockedGoal.at) ?? [];
          const blockingFoes = foes.filter(foe => uPath.some(at => rules.overlaps(at, foe))).map(foe => foe.ch.name);
          if (blockingFoes.length > 0) {
            splitTips.push(`若先攻击清掉或推开挡路的「${blockingFoes.join('、')}」，再用剩余移动力拆分移动，只需 ${unblockedGoal.feet} 尺即可无伤绕开`);
          }
        }
      }
      const dashBudget = Math.max(0, baseSpeed * 2 - used);
      if (!committedDash && dashBudget > feet) {
        const dashGoal = safeGoal(rules.reach({ maxFeet: dashBudget }, targetZ));
        if (dashGoal !== undefined) {
          splitTips.push(`若改用冲刺（dash=true）可花 ${dashGoal.feet} 尺无伤绕开`);
        }
      }
    }
    for (const z of zonesInRoom(c, from.room)) {
      if (!crossedDomains.has(z.name) || z.concentration !== true || z.source === undefined) continue;
      if (z.source === ch.name) {
        splitTips.push(`「${z.name}」由 ${ch.name} 本人专注维持，可在移动前自由解除专注清场`);
      } else {
        const srcCh = findCharacter(c, z.source);
        if (srcCh !== undefined && !isHostile(ch, srcCh)) {
          splitTips.push(`「${z.name}」为友方 ${z.source} 专注维持`);
        }
      }
    }
    if (firstDomainEntryIdx === undefined && !reaction && leftAfterMove > 0) {
      splitTips.push(`落位后还剩 ${leftAfterMove}/${speed} 尺移动力，可在走出领域执行攻击/施法等动作后继续拆分移动`);
    }
    notes.push(
      `领域/拆分移动提醒：本次移动经过「${[...crossedDomains].join('、')}」。5e 允许在动作、多次攻击、附赠动作前后拆分移动${splitTips.length > 0 ? `——${splitTips.join('；')}` : ''}`,
    );
  }
  if (carriedRiders.length > 0 && crossedDomains.size > 0) {
    const touched = [...new Set([...crossedHazards, ...crossedDomains])];
    notes.push(`骑手 ${carriedRiders.map((r) => r.name).join('、')} 随 ${ch.name} 同步经过「${touched.join('、')}」，请按法术效果确认骑手是否同样受影响`);
  }
}
