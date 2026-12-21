/** 回合移动结算。先在完整路线查找反应窗口，再按实际走过的路段落位、扣费、触发区域效果。 */
import type { BattleCell, Campaign, Character, InitiativeState } from './campaign.ts';
import { changeCondition } from './combat-effects.ts';
import { isOut, movementOption, pushLog, reactionsOf } from './combat-state.ts';
import { hasCondition, isInvisibleState } from './conditions.ts';
import { cryptoRoller } from './dice.ts';
import { settleMovementHazards } from './zones.ts';
import { areaAt, areaName, footprintBlocksMove, nearestFree, surfaceBlocksWalk, wallBetweenFootprints } from './terrain.ts';
import { hexFootprintCount } from './grid.ts';
import {
  SIZE_NAMES, canPassThroughHostile, effectiveSizeOf, effectiveSpanOf, footprintCells,
  footprintDistanceFeet, footprintsOverlap3D, sizeLabel,
} from './size.ts';
import {
  MELEE_REACH_FEET, distanceFeet, fmtCoord, syncMountedRiders, adjacentFoes, characterReaches,
} from './grid-position.ts';
import {
  type MoveRequest, type MoveResult, type MoveGridOptions, type GridMove, prepareMove, planRoute,
  addDomainNotes, blockedSight, canMakeOpportunityAttack,
} from './grid-route.ts';

type MovePlan = ReturnType<typeof planRoute>;

interface Crossing {
  stop: number;
  actor: Character;
  reaction: string;
  enterReach?: number;
}

// 离开触及在跨出前暂停，长柄进入触及在跨入后暂停。路径提示保留原来的视线判定，
// 只有实际打开反应窗口时额外检查墙体。
function scanReactions(m: GridMove, path: BattleCell[], sightNotes: Set<string>, interrupt: boolean) {
  const { map, moveSpan, grid } = m;
  const triggers: Crossing[] = [];
  const stayedIn: string[] = [];
  for (const { ch: other, cell } of m.reactors) {
    const span = effectiveSpanOf(other);
    const distances = path.map(at => footprintDistanceFeet(at, moveSpan, cell, span, grid));
    const reaches = characterReaches(other);
    const firstVisible = (reaction: string, enterReach?: number) => {
      for (let i = 0; i + 1 < path.length; i++) {
        const before = distances[i]!, after = distances[i + 1]!;
        const crossed = enterReach === undefined
          ? reaches.some(reach => before <= reach && after > reach)
          : before > enterReach && after <= enterReach;
        if (!crossed) continue;
        const stop = enterReach === undefined ? i : i + 1;
        const at = path[stop]!;
        if (interrupt && wallBetweenFootprints(map, at, moveSpan, cell, span) !== undefined) continue;
        const reason = blockedSight(m, other, cell, at);
        if (reason) {
          sightNotes.add(reason);
          continue;
        }
        triggers.push({ stop, actor: other, reaction, enterReach });
        return true;
      }
      return false;
    };
    const left = firstVisible('借机攻击');
    if (!interrupt && !left && path.length > 1) {
      const held = reaches.find(reach => distances[0]! <= reach);
      if (held !== undefined && distances.every(d => d <= held)) stayedIn.push(other.name);
    }
    for (const r of reactionsOf(other)) {
      if (r.enter === true) firstVisible(r.name, r.range ?? MELEE_REACH_FEET);
    }
  }
  return { triggers, stayedIn };
}

// 仅保留恢复后仍适用的限制，冲刺由暂停时已消耗的移动力决定。
function resumeLimits(request: MoveRequest): MoveRequest {
  return {
    ...(request.keepAdjacent !== undefined ? { keepAdjacent: request.keepAdjacent } : {}),
    ...(request.crawl === true ? { crawl: true } : {}),
    ...(request.enterHazards === true ? { enterHazards: true } : {}),
    ...(request.ignoreStateMods === true ? { ignoreStateMods: true } : {}),
  };
}

function pauseForReaction(m: GridMove, plan: MovePlan, sightNotes: Set<string>): MoveResult['opportunity'] {
  const { request, reaction, fromZ, targetZ: fullDestZ, swap } = m;
  if (request.interrupt !== true || !m.reactors.length) return;
  const { triggers } = scanReactions(m, plan.path3d, sightNotes, true);
  if (!triggers.length) return;
  const fullDest = plan.dest;
  const swapPartner = swap?.partner;
  const first = Math.min(...triggers.map((t) => t.stop));
  const here = triggers.filter((t) => t.stop === first);
  const reactorOptions = here.map(({ actor, reaction }) => movementOption(actor, reaction));
  plan.path3d = plan.path3d.slice(0, first + 1);
  plan.feet = plan.path3d.slice(1).reduce((sum, step) => sum + plan.rules.stepCost(step), 0);
  plan.short = '已在借机触发处暂停，剩余路程等反应结算后再走';
  return { reactors: reactorOptions, resume: {
    ...(swapPartner !== undefined
      ? { swap: swapPartner.name, ...(request.swapApproved === true ? { swapApproved: true } : {}) }
      : { x: fullDest.x, y: fullDest.y, ...(fullDestZ !== 0 || fromZ !== 0 ? { z: fullDestZ } : {}) }),
    interrupt: true, reaction, ...resumeLimits(request),
    ignoredReactors: [...new Set([...(request.ignoredReactors ?? []), ...here.map(t => t.actor.name)])],
    ...(request.drag !== undefined ? { drag: request.drag } : {}),
    ...(request.squeeze === true ? { squeeze: true } : {}),
  } };
}

function clearMount(state: InitiativeState, name: string): void {
  delete state.mounts?.[name];
  if (state.mounts && !Object.keys(state.mounts).length) delete state.mounts;
}

function planDragged(m: GridMove, path: BattleCell[], to: BattleCell): MoveResult['dragged'] {
  const { dragged, from, grid, map, moveSpan, others } = m;
  const behind = path.at(-2);
  if (!dragged || !behind || (behind.x === to.x && behind.y === to.y && behind.z === to.z)) return;
  const dragSpan = effectiveSpanOf(dragged);
  let cell = { ...behind };
  const occupied = (at: { x: number; y: number; z?: number }) =>
    others.some(o => footprintsOverlap3D(at, dragSpan, o.cell, effectiveSpanOf(o.ch), grid));
  // 多格生物退到身后仍重叠、或身后格受阻/被他人占据时，找紧邻新占格且不隔墙的空地。
  if (footprintsOverlap3D(cell, dragSpan, to, moveSpan, grid)
    || footprintBlocksMove(map, cell, dragSpan, (cell.z ?? 0) >= 15)
    || occupied(cell)) {
    const flying = (to.z ?? 0) >= 15;
    const searchMap = flying && map
      ? {
        ...map,
        areas: map.areas.map(a => a.kind === 'object' || surfaceBlocksWalk(a)
          ? { kind: 'difficult' as const, x: a.x, y: a.y, ...(a.w !== undefined ? { w: a.w } : {}), ...(a.h !== undefined ? { h: a.h } : {}) }
          : a),
      }
      : map;
    const free = nearestFree(
      searchMap,
      footprintCells(to, moveSpan, grid),
      (cand) => {
        const cand3d = { ...cand, z: to.z };
        return footprintsOverlap3D(cand3d, dragSpan, to, moveSpan, grid)
          || footprintDistanceFeet(cand3d, dragSpan, to, moveSpan, grid) > MELEE_REACH_FEET
          || wallBetweenFootprints(searchMap, to, moveSpan, cand, dragSpan) !== undefined
          || footprintBlocksMove(map, cand, dragSpan, flying)
          || occupied(cand3d);
      },
      dragSpan,
    );
    if (!free || footprintDistanceFeet({ ...free, z: to.z }, dragSpan, to, moveSpan, grid) > MELEE_REACH_FEET) {
      throw new Error(`没有足够容纳 ${dragged.name} 的合法拖带落点，请换一格`);
    }
    cell = { x: free.x, y: free.y, ...(to.z !== undefined && to.z > 0 ? { z: to.z } : {}), room: from.room };
  }
  return { name: dragged.name, to: cell };
}

function updateSqueeze(m: GridMove, to: BattleCell, notes: string[]): void {
  const { c, ch, map, grid, rawSpan, moveSpan, moverSize, squeezingMove } = m;
  if (rawSpan <= 1) return;
  const tightAtDest = footprintBlocksMove(map, to, rawSpan, (to.z ?? 0) >= 15);
  const sqDesc = grid === 'hex' ? `${hexFootprintCount(moveSpan)}格` : `${moveSpan}×${moveSpan}`;
  if (squeezingMove && tightAtDest) {
    if (!hasCondition(ch, '挤压')) {
      changeCondition(c, ch.name, '挤压', true);
      notes.push(`${ch.name}（${sizeLabel(moverSize, rawSpan, grid)}）正挤在狭窄空间中，已自动挂上「挤压」状态（移动双倍耗速、攻击/敏捷豁免劣势、被攻击优势）`);
    } else {
      notes.push(`${ch.name} 仍在狭窄空间中以挤压姿态（${sqDesc}）穿行，每格按双倍耗速`);
    }
  } else if (!tightAtDest && hasCondition(ch, '挤压')) {
    changeCondition(c, ch.name, '挤压', false);
    notes.push(`${ch.name} 已进入宽阔区域，自动解除「挤压」状态`);
  } else if (squeezingMove) {
    notes.push(`${ch.name} 以挤压姿态（${sqDesc}）穿行，每格按双倍耗速`);
  }
}

function settleSwap(m: GridMove, swapped: NonNullable<MoveResult['swapped']>, swapPartner: Character, notes: string[]): void {
  const { c, state, grid, foes, options, request } = m;
  const allyHazardLines = settleMovementHazards(c, swapPartner, [swapped.from, swapped.to], options.roller ?? cryptoRoller, options.globalEffects);
  notes.push(...allyHazardLines);
  const allyDisengaged = state.disengaged?.includes(swapPartner.name) === true;
  const allyInvisible = request.ignoreStateMods !== true && isInvisibleState(swapPartner) && !hasCondition(swapPartner, '妖火');
  if (allyDisengaged || allyInvisible) return;
  const allyLeaves = foes
    .filter(({ ch: foe, cell }) => canMakeOpportunityAttack(c, foe)
      && !blockedSight(m, foe, cell, swapped.from)
      && characterReaches(foe).some(reach => distanceFeet(swapped.from, cell, grid) <= reach && distanceFeet(swapped.to, cell, grid) > reach))
    .map(({ ch: foe }) => foe.name);
  if (allyLeaves.length > 0) {
    notes.push(`${swapPartner.name} 配合换位离开了 ${allyLeaves.join('、')} 的触及范围（敌方可决定是否消耗反应对其借机）`);
  }
}

export function moveOnGrid(c: Campaign, name: string, request: MoveRequest, options: MoveGridOptions = {}): MoveResult {
  const m = prepareMove(c, name, request, options);
  const plan = planRoute(m);
  const { ch, state, from, grid, map, moveSpan, rawSpan, moverSize, swap, dragged, foes, dragFactor, factor, mountedRiders,
    currentMount, currentMountCell, reaction, teleport, sizeNotes } = m;
  const { dismountCost, disengaged, ts, autoStandUp, standCost, crawling, usedBefore,
    alreadyDashed, wantsDash, baseSpeed, moveInfo } = m.budget;
  const blockedSightNotes = new Set<string>();
  let opportunity = pauseForReaction(m, plan, blockedSightNotes);
  const { feet, path3d, dest, allyDest } = plan;
  const to = path3d.at(-1)!;
  const draggedTo = planDragged(m, path3d, to);
  let { short } = plan;
  const actuallyLeftMount = currentMount !== undefined && currentMountCell !== undefined
    && !footprintsOverlap3D({ ...dest, z: m.targetZ }, moveSpan, currentMountCell, effectiveSpanOf(currentMount), grid);
  const finalDismountCost = actuallyLeftMount ? dismountCost : 0;

  // 未超出基础速度前就因借机或等待队友同意换位暂停时，不提前扣掉冲刺和主动作；等后续 settle 继续超速路段时再落账
  const actualTotal = usedBefore + standCost + finalDismountCost + feet;
  const pausedForConsent = swap !== undefined && request.swapApproved !== true;
  const deferDash = (opportunity !== undefined || pausedForConsent) && wantsDash && !alreadyDashed && actualTotal <= baseSpeed;
  if (deferDash && opportunity !== undefined) {
    opportunity.resume.dash = true;
    short = '已在借机触发处暂停，剩余路程与冲刺待反应结算后再继续';
  }
  const committedDash = alreadyDashed || (wantsDash && !deferDash);
  if (committedDash && !alreadyDashed) {
    (state.dashed ??= []).push(ch.name);
    if (ts?.actor === ch.name) ts.actionUsed ??= '冲刺';
  }
  const speed = baseSpeed * (committedDash ? 2 : 1);
  const report = scanReactions(m, path3d, blockedSightNotes, false);
  const provokes: string[] = [];
  const enters: MoveResult['enters'] = [];
  for (const { actor, reaction, enterReach } of report.triggers) {
    if (enterReach === undefined) provokes.push(actor.name);
    else enters.push({ name: actor.name, reach: enterReach, reaction });
  }
  const stayedIn = opportunity ? [] : report.stayedIn;
  (state.positions ??= {})[ch.name] = to;
  const carriedRiders = mountedRiders.length > 0 ? syncMountedRiders(c, ch, from, to, grid) : [];
  if (draggedTo) state.positions[draggedTo.name] = draggedTo.to;
  const draggedDismountedFrom = draggedTo && state.mounts?.[draggedTo.name];
  if (draggedTo && draggedDismountedFrom !== undefined) clearMount(state, draggedTo.name);
  let swapped: MoveResult['swapped'];
  if (swap && allyDest && !opportunity) {
    const { partner: swapPartner, cell: swapAllyCell } = swap;
    state.positions[swapPartner.name] = allyDest;
    swapped = { name: swapPartner.name, from: swapAllyCell, to: allyDest };
    pushLog(c, `${ch.name} 与 ${swapPartner.name} 交换站位 ${fmtCoord(allyDest)}↔${fmtCoord(swapAllyCell)}`);
  }
  const moved = state.moved ?? {};
  const notes: string[] = [...moveInfo.notes, ...sizeNotes, ...blockedSightNotes];
  updateSqueeze(m, to, notes);
  const passedHostiles = new Set<string>();
  if (!teleport) {
    for (const step of path3d.slice(1)) {
      for (const { ch: foe, cell } of foes) {
        if (canPassThroughHostile(moverSize, effectiveSizeOf(foe))
          && footprintsOverlap3D(step, moveSpan, cell, effectiveSpanOf(foe), grid)) passedHostiles.add(foe.name);
      }
    }
  }
  if (passedHostiles.size) {
    notes.push(`${ch.name} 穿过体型悬殊敌方空间（${[...passedHostiles].join('、')}），途经格按难行地形（双倍耗速）结算`);
  }
  if (dragged !== undefined && dragFactor === 1) {
    notes.push(`${ch.name}（${SIZE_NAMES[moverSize]}）比 ${dragged.name}（${SIZE_NAMES[effectiveSizeOf(dragged)]}）大至少 2 档，拖带免双倍移动力惩罚`);
  }
  if (draggedDismountedFrom !== undefined) {
    notes.push(`${dragged!.name} 被拖离坐骑 ${draggedDismountedFrom}，已自动解除骑乘绑定`);
  }
  if (actuallyLeftMount) {
    clearMount(state, ch.name);
    if (finalDismountCost > 0) {
      notes.push(`已自动花费 ${finalDismountCost} 尺移动力从 ${currentMount.name} 下马并解除骑乘（若本意是骑乘移动，请 dnd_undo 后改移动坐骑 ${currentMount.name}）`);
    } else {
      notes.push(`已解除与坐骑 ${currentMount.name} 的骑乘绑定`);
    }
  }
  if (carriedRiders.length > 0 && (provokes.length > 0 || opportunity !== undefined)) {
    notes.push(`坐骑 ${ch.name} 触发借机时（5e 规则），敌方借机攻击可选择以坐骑或骑手（${carriedRiders.map((r) => r.name).join('、')}）为目标`);
  }
  if (autoStandUp) {
    changeCondition(c, ch.name, '倒地', false);
    if (ts !== undefined && ts.actor === ch.name) ts.stoodUp = true;
    notes.push(`已自动花费 ${standCost} 尺移动力从倒地起身并解除「倒地」（若本意是保持倒地爬行，请 dnd_undo 后传 crawl=true）`);
  } else if (crawling) {
    notes.push(`${ch.name} 保持倒地爬行（每格算双倍耗速）`);
  }
  if (!teleport && !reaction) moved[ch.name] = actualTotal;
  state.moved = moved;

  const hazardLines = settleMovementHazards(c, ch, path3d, options.roller ?? cryptoRoller, options.globalEffects, moveSpan);
  notes.push(...hazardLines);
  addDomainNotes(m, plan, speed, committedDash, carriedRiders, notes);
  if (swapped && swap) settleSwap(m, swapped, swap.partner, notes);

  // 沿途区域伤害可能把角色击倒，此时借机和换位确认都不能恢复。
  const down = ch.hp <= 0 || isOut(ch);
  if (down) opportunity = undefined;
  let swapConsent: MoveResult['swapConsent'];
  if (swap && request.swapApproved !== true && !opportunity && !down) {
    const { partner: swapPartner, cell: swapAllyCell } = swap;
    swapConsent = {
      ally: swapPartner.name,
      allyCell: swapAllyCell,
      resume: {
        swap: swapPartner.name,
        swapApproved: true,
        interrupt: request.interrupt, reaction, ...resumeLimits(request),
        ...(deferDash ? { dash: true } : {}),
        ...(request.ignoredReactors !== undefined ? { ignoredReactors: request.ignoredReactors } : {}),
      },
    };
  }

  // 若区域伤害导致高空坠机（z 已清零），同步返回值中的 to
  const postPos = state.positions[ch.name] ?? to;
  if (!teleport && moveInfo.hasUnboundFear) notes.push(`${ch.name} 处于恐慌：不能主动移向恐惧源`);
  if (!teleport && moveInfo.zeroReasons.length > 0) notes.push(`${ch.name} 处于${moveInfo.zeroReasons.join('、')}，速度应为 0`);
  const area = map === undefined || (postPos.z ?? 0) >= 15 ? undefined : areaAt(map, postPos);
  return {
    name: ch.name,
    from,
    to: postPos,
    ...(rawSpan > 1 ? { span: moveSpan, size: moverSize } : {}),
    ...(grid === 'hex' ? { grid } : {}),
    feet,
    totalFeet: moved[ch.name] ?? 0,
    speed,
    dashed: committedDash,
    provokes,
    enters,
    disengaged: !teleport && disengaged,
    ...(teleport ? { teleported: true } : {}),
    stayedIn,
    detour: !teleport && swapped === undefined && feet > distanceFeet(from, postPos, grid) * factor,
    ...(area !== undefined && area.kind !== 'wall' ? { where: areaName(area) } : {}),
    adjacent: adjacentFoes(c, ch, postPos),
    ...(draggedTo !== undefined ? { dragged: draggedTo } : {}),
    ...(carriedRiders.length > 0 ? { carriedRiders } : {}),
    ...(swapped !== undefined ? { swapped } : {}),
    ...(short !== undefined ? { short } : {}),
    notes,
    ...(opportunity !== undefined ? { opportunity } : {}),
    ...(swapConsent !== undefined ? { swapConsent } : {}),
  };
}
