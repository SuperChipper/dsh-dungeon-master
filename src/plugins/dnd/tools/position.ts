/** dnd_position。坐标与参数在此解析，实际移动、范围与持续区域交给战场规则。 */
import { roomGraph } from '../../../dnd/adventure.ts';
import {
  type MoveRequest, areaReport, battleGridLines, battleLines, clearBattleMap, dismountOnGrid, distancesFrom,
  ensureBattleMap, hiddenFromPlayers, mapOf, mountOnGrid, removeBattleZone, removePosition, setBattleMap, setPositions,
} from '../../../dnd/battlefield.ts';
import { type Campaign, assertCanAct, assertDeclaredByOwner, fightRooms, spendReaction, useResource } from '../../../dnd/campaign.ts';
import {
  assertNoPending, cellOf, effectiveControllerId, findCharacter, isDelegated, isOut, requireCharacter, requireInitiative, roomOf,
} from '../../../dnd/combat-state.ts';
import { assertTurnActionAllowed, ensureTurnState, hasCondition } from '../../../dnd/conditions.ts';
import { type RoomGraph, findRoom, resolveRoom } from '../../../dnd/dungeon.ts';
import { beginMovement } from '../../../dnd/movement.ts';
import { eligibleSpellReactors, holdNotice, hostileSpellcasterHints, isPlayerReactor } from '../../../dnd/pending-attack.ts';
import { effectiveSpanOf } from '../../../dnd/size.ts';
import { DRAFT_PLACEMENT_HINT, footprintOutsideRoom, terrainLine } from '../../../dnd/terrain.ts';
import { type BattleZoneInput, inferSpellSaveDc } from '../../../dnd/zones.ts';
import { fightRoom, parseFormationInput, parsePlacements, resolveRoomId } from './combat-setup.ts';
import { holdSpell, settleZone } from './spell-effects.ts';
import { releaseObstacles } from '../../../dnd/devices.ts';
import { SECRET_NOTE, combatLedgerSuffix, int, recordSpentSlot, str, strList, type Exec, type ToolKit } from './shared.ts';

type Args = Record<string, unknown>;
export const ZONE_OPTIONS = {
  obscured: ['light', 'heavy', 'darkness'],
  onSave: ['half', 'none'],
  triggers: ['enter', 'turn_start', 'turn_end'],
  targetSide: ['all', 'enemies', 'allies'],
} as const;

function terrain(c: Campaign, graph: RoomGraph, args: Args, clear: boolean): string {
  const room = resolveRoomId(graph, args.room) ?? fightRoom(c);
  const authored = findRoom(graph, room);
  const name = authored?.name ?? room;
  if (clear) {
    const hadMap = mapOf(c, room) !== undefined;
    const restored = clearBattleMap(c, room, authored?.battlemap);
    if (restored && authored?.board) releaseObstacles(c, authored);
    if (restored?.review === 'draft') return `已清除 ${name} 的临时场地图。${DRAFT_PLACEMENT_HINT}`;
    if (restored) return `已清除 ${name} 的临时场地图，并恢复模组预设场地图。`;
    return hadMap ? `已清除 ${name} 的自定义场地图。` : `${name} 当前没有保存的自定义场地图。`;
  }
  const { width, height, grid, ceiling, areas } = args;
  if (authored?.battlemap?.art && (!mapOf(c, room) || authored.battlemap.art.strictShade)) {
    ensureBattleMap(c, room, authored.battlemap);
  }
  const { map, misplaced } = setBattleMap(c, room, { width, height, grid, ceiling, areas });
  const unknown = map.areas.filter((a) => a.to !== undefined && findRoom(graph, a.to) === undefined).map((a) => a.to);
  const lines = [`已存 ${name} 的场地图（再进这间沿用）。${terrainLine(map)}`];
  if (unknown.length > 0) lines.push(`【DM】to 里的房间 id 不认识：${unknown.join('、')}，用 dnd_lookup 查准再画一次。`);
  if (misplaced.length > 0) lines.push(`【DM】这些人现在站在不可通行的位置：${misplaced.join('、')}，用 set 挪出来。`);
  return lines.join('\n');
}

// 区域未匹配房间时沿用目标或施法者所在房间。地形编辑则要严格校验 room。
function zoneRoom(graph: RoomGraph, raw: unknown): string | undefined {
  const room = str(raw);
  return room && resolveRoom(graph, room)?.id;
}

function zoneCenter(c: Campaign, graph: RoomGraph, args: Args) {
  const x = int(args.x), y = int(args.y);
  const room = zoneRoom(graph, args.room);
  if (x !== undefined && y !== undefined) return { x, y, room };
  const at = str(args.at);
  if (!at) throw new Error('dnd_position zone 需要给 x/y 坐标，或传 at="角色/标记名"');
  const who = findCharacter(c, at);
  const point = who ? cellOf(c, who) : c.initiative?.marks?.[at];
  if (!point) throw new Error(`找不到定位对象「${at}」的坐标，请传 x 和 y`);
  const half = who && mapOf(c, point.room)?.grid !== 'hex' ? Math.floor(effectiveSpanOf(who) / 2) : 0;
  return { x: point.x + half, y: point.y + half, room: room ?? point.room };
}

function placeZone(kit: ToolKit, c: Campaign, graph: RoomGraph, args: Args, exec: Exec): string {
  assertNoPending(c, '放置持续区域');
  if (c.initiative?.paused !== undefined) {
    throw new Error(`当前战斗处于暂停交涉状态（${c.initiative.paused.reason}），施放持续区域前请先调用 dnd_initiative action="resume" 恢复先攻。`);
  }
  const zoneName = str(args.name);
  if (zoneName === undefined) throw new Error('dnd_position zone 要给 name（如 "黑暗术"、"毒雾"、"蛛网术"）');
  const casterName = str(args.caster);
  const caster = casterName ? requireCharacter(c, casterName) : undefined;
  const center = zoneCenter(c, graph, args);
  const spendKey = str(args.spend);
  if (spendKey && !caster) throw new Error('dnd_position zone 传 spend 扣减法术位时必须同时指定 caster="施法者角色名"');
  const lines: string[] = [];
  let slot: ReturnType<typeof recordSpentSlot>;
  if (caster) {
    const turn = ensureTurnState(c);
    assertTurnActionAllowed(turn, caster, 'action');
    if (turn?.actor === caster.name && (spendKey || hasCondition(caster, '迟缓术'))) turn.actionUsed ??= zoneName;
    if (spendKey) {
      const spent = useResource(c, caster.name, spendKey);
      slot = recordSpentSlot(c, caster.name, spent.key, zoneName, false);
      lines.push(`${caster.name}「${spent.key}」${spent.before}→${spent.resource.current}/${spent.resource.max}`);
    }
  }

  const raw = str(args.shape), size = int(args.size);
  const cubeCells = raw === 'cube' && size !== undefined ? Math.max(1, Math.round(size / 5)) : undefined;
  const triggers = strList(args.triggers)?.filter((t): t is typeof ZONE_OPTIONS.triggers[number] =>
    ZONE_OPTIONS.triggers.some((kind) => t === kind));
  const zoneInput: BattleZoneInput = {
    name: zoneName, ...center, source: caster?.name,
    shape: raw === 'cube' ? 'rect' : raw === 'rect' || raw === 'sphere' ? raw : undefined,
    radius: int(args.radius) ?? (raw === 'sphere' ? size : undefined),
    w: int(args.w) ?? cubeCells, h: int(args.h) ?? cubeCells, height: int(args.zone_height),
    concentration: typeof args.concentration === 'boolean' ? args.concentration : undefined,
    rounds: int(args.rounds),
    obscured: ZONE_OPTIONS.obscured.find((value) => value === args.obscured),
    difficult: typeof args.difficult === 'boolean' ? args.difficult : undefined,
    damage: str(args.damage), damageType: str(args.damage_type), saveAbility: str(args.save_ability),
    saveDc: int(args.save_dc) ?? (caster && inferSpellSaveDc(caster)),
    onSave: ZONE_OPTIONS.onSave.find((value) => value === args.on_save),
    onFailConditions: strList(args.on_fail_conditions), triggers: triggers?.length ? triggers : undefined,
    perStep: typeof args.per_step === 'boolean' ? args.per_step : undefined,
    targetSide: ZONE_OPTIONS.targetSide.find((value) => value === args.target_side),
  };
  const effect = { kind: 'zone', zoneInput, spellWarn: slot?.warning } as const;
  const spellcaster = args.is_spell === false ? undefined : caster;
  if (spellcaster) {
    const reactors = eligibleSpellReactors(c, spellcaster, { spellName: zoneName });
    if (reactors.length) {
      const pending = holdSpell(kit, c, exec, {
        attacker: spellcaster.name, target: spellcaster.name, reactors, spellName: zoneName,
        spellLevel: int(args.spell_level) ?? slot?.level,
        casterSpentSlot: slot && { key: slot.key, amount: 1 }, effect,
      });
      lines.push(`${spellcaster.name} 正在施放持续区域法术「${zoneName}」（还没落地） #R${pending.seq}`, holdNotice(pending), SECRET_NOTE);
      return lines.join('\n');
    }
  }
  lines.push(...settleZone(c, effect).lines);
  if (spellcaster) lines.push(...hostileSpellcasterHints(c, spellcaster, { kind: 'spell', spellName: zoneName }));
  return lines.join('\n') + combatLedgerSuffix(c);
}

function place(c: Campaign, graph: RoomGraph, args: Args): string[] {
  assertNoPending(c, '重新摆位');
  const formation = parseFormationInput(args.formation);
  const name = str(args.name), mount = str(args.mount);
  let placements = args.placements;
  if (name || mount || [args.x, args.y, args.z, args.near].some((v) => v !== undefined)) {
    if (!name || placements !== undefined) throw new Error('单人摆位用 name + x/y、near 或 mount，与 placements 二选一');
    placements = [{
      name, mount, x: args.x, y: args.y, near: args.near,
      z: args.z ?? (mount ? undefined : cellOf(c, requireCharacter(c, name))?.z),
    }];
  }
  const parsed = parsePlacements(placements, formation !== undefined);
  // 允许给尚未加入先攻的增援摆位，其房间也要加载校准底图。
  const names = parsed.filter(p => !p.mark).map(p => p.name);
  for (const side of [formation, formation?.enemies]) {
    if (side) names.push(...side.front ?? [], ...side.mid ?? [], ...side.back ?? []);
  }
  for (const name of new Set(names)) {
    const ch = findCharacter(c, name);
    const room = ch && roomOf(c, ch);
    if (room) syncBounds(c, graph, room);
  }
  return setPositions(c, parsed, formation);
}

function syncBounds(c: Campaign, graph: RoomGraph, room: string): void {
  const authored = findRoom(graph, room);
  const map = authored?.battlemap;
  if (map && (map.review || map.art?.strictShade || map.areas.some(a => a.surface))) ensureBattleMap(c, room, map);
  if (authored?.board) releaseObstacles(c, authored);
}

export const MOVEMENT_ACTIONS = { move: '移动', swap: '交换站位', mount: '骑乘', dismount: '下马' };

function isMovement(action: string): action is keyof typeof MOVEMENT_ACTIONS {
  return Object.hasOwn(MOVEMENT_ACTIONS, action);
}

function move(kit: ToolKit, c: Campaign, action: keyof typeof MOVEMENT_ACTIONS, args: Args, exec: Exec): string {
  const ch = requireCharacter(c, String(args.name ?? ''));
  assertNoPending(c, MOVEMENT_ACTIONS[action]);
  const reaction = args.reaction === true;
  const dmOverride = args.dm_override === true;
  const ignoreStateMods = args.ignore_state_mods === true;
  if (dmOverride && !str(args.declared_by) && !reaction && args.use_reaction !== true && !isDelegated(ch)) {
    // 指挥坐骑时还要检查当前骑手的托管状态，换位、上下马不能借此绕过授权。
    const current = c.initiative?.order[c.initiative.turn]?.name;
    const rider = current && action === 'move' ? findCharacter(c, current) : undefined;
    if (!rider || c.initiative?.mounts?.[rider.name] !== ch.name || !isDelegated(rider)) {
      throw new Error('dnd_position: dm_override 还要给 declared_by（委托的玩家编号，如 U4），并在回复里写明是谁委托的（若角色已打托管标记或为反应移动则免填 declared_by）');
    }
  }
  const owner = {
    declaredBy: kit.memberId(exec, args.declared_by, 'declared_by'), recentSenders: kit.sendersOf(exec), dmOverride,
  };
  assertCanAct(c, ch, { ...owner, reaction, ignoreStateMods, combatOnly: true, allowControlledMount: action === 'move' });
  if (reaction) requireInitiative(c).rebrief = true;
  if (args.use_reaction === true) {
    const label = action === 'mount' ? '反应上马' : action === 'dismount' ? '反应下马' : '反应移动';
    assertDeclaredByOwner(ch, owner, label);
    spendReaction(c, ch.name);
  }

  const movement = { x: int(args.x), y: int(args.y), dash: args.dash === true, reaction, ignoreStateMods };
  const to = str(args.to), adjacentTo = str(args.adjacent_to);
  if (action === 'mount') {
    const mount = str(args.mount) ?? to ?? adjacentTo;
    if (!mount) throw new Error('dnd_position action="mount" 需要传 mount="坐骑名"');
    return mountOnGrid(c, ch.name, mount, movement);
  }
  const z = int(args.z);
  if (action === 'dismount') {
    return dismountOnGrid(c, ch.name, { ...movement, z, roller: kit.service.roller, globalEffects: kit.service.globalEffects() });
  }

  const swap = str(args.swap) ?? (action === 'swap' ? to ?? adjacentTo : undefined);
  if (action === 'swap' && !swap) {
    throw new Error('dnd_position action="swap" 需要传 swap="队友角色名"（或 to="队友角色名"）');
  }
  const request: MoveRequest = {
    ...movement, z, feet: int(args.feet), keepAdjacent: str(args.keep_adjacent), drag: str(args.drag),
    disengage: args.disengage === true, teleport: args.teleport === true, crawl: args.crawl === true,
    squeeze: args.squeeze === true, enterHazards: args.enter_hazards === true,
  };
  if (swap) {
    const ally = requireCharacter(c, swap);
    request.swap = ally.name;
    if (!isPlayerReactor(ally) || effectiveControllerId(ally) === effectiveControllerId(ch)) {
      request.swapApproved = true;
    } else if (str(args.ally_declared_by)) {
      assertDeclaredByOwner(ally, {
        declaredBy: kit.memberId(exec, args.ally_declared_by, 'ally_declared_by'),
        recentSenders: owner.recentSenders, dmOverride: args.ally_dm_override === true,
      }, '同意交换站位');
      request.swapApproved = true;
    } else if (args.ally_dm_override === true) {
      throw new Error('dnd_position: ally_dm_override 需要同时提供 ally_declared_by（授权委托的玩家编号，如 U4），并在回复里写明是谁委托的');
    }
  } else {
    request.to = to;
    request.adjacentTo = adjacentTo;
    request.awayFrom = str(args.away_from);
  }
  const result = beginMovement(c, ch.name, request, { roller: kit.service.roller, globalEffects: kit.service.globalEffects() });
  if (c.initiative?.movement) kit.deps.onPendingAttack?.(kit.recordOf(exec));
  return result;
}

export async function runPosition(kit: ToolKit, args: Args, exec: Exec): Promise<string> {
  const action = String(args.action);
  let outside: string[] = [];
  const text = kit.mutate(exec, (c, adventure) => {
    const graph = roomGraph(adventure);
    const roomName = (id: string) => findRoom(graph, id)?.name ?? id;
    // 不擅自挪动旧战斗的角色。允许分批修正，但仍有人越界时不触发开战图。
    const checked = (result: string) => {
      outside = c.characters.flatMap(ch => {
        if (isOut(ch)) return [];
        const cell = cellOf(c, ch);
        if (!cell) return [];
        const map = mapOf(c, cell.room);
        return map?.art?.strictShade && footprintOutsideRoom(map, cell, effectiveSpanOf(ch))
          ? [`${ch.name}(${cell.x},${cell.y})`] : [];
      });
      return result;
    };
    if (action === 'terrain' || action === 'clear_terrain') return checked(terrain(c, graph, args, action === 'clear_terrain'));
    // 旧战役会缓存开战时的粗略矩形；跨房作战和中途恢复都可能跳过开战导入。
    const rooms = fightRooms(c);
    rooms.add(fightRoom(c));
    for (const room of rooms) syncBounds(c, graph, room);
    if (action === 'area') {
      const shape = str(args.shape);
      if (shape !== 'sphere' && shape !== 'cube' && shape !== 'line') throw new Error('area 要给 shape：sphere / cube / line');
      const size = int(args.size);
      if (size === undefined) throw new Error('area 要给 size（尺）');
      return areaReport(c, { shape, size, at: str(args.at), caster: str(args.caster), x: int(args.x), y: int(args.y) });
    }
    if (action === 'zone') return placeZone(kit, c, graph, args, exec);
    if (action === 'remove_zone') {
      assertNoPending(c, '移除持续区域');
      const removed = removeBattleZone(c, String(args.name ?? ''), zoneRoom(graph, args.room));
      return `已移除持续区域：${removed.map((z) => `${z.name}(${z.id})`).join('、')}${combatLedgerSuffix(c)}`;
    }
    if (action === 'set') {
      const notes = place(c, graph, args);
      return checked([...battleLines(c, roomName), ...notes].join('\n'));
    }
    if (isMovement(action)) {
      return move(kit, c, action, args, exec) + combatLedgerSuffix(c);
    }
    if (action === 'remove') {
      assertNoPending(c, '删除站位');
      return removePosition(c, String(args.name ?? ''));
    }
    if (action !== 'show') throw new Error(`dnd_position: 未知 action ${action}`);
    requireInitiative(c);
    const lines = battleLines(c, roomName);
    const from = str(args.from);
    if (from !== undefined) lines.push(distancesFrom(c, from));
    if (lines.length === 0) return '还没有人摆位，用 dnd_position set。';
    const grid = args.text_grid === true ? battleGridLines(c, roomName, (ch) => !hiddenFromPlayers(ch)) : undefined;
    if (grid !== undefined) lines.push('', '玩家视角示意图（原样发送，含代码块围栏）：', ...grid);
    return checked(lines.join('\n'));
  });

  if (outside.length) return `${text}\n【DM】旧站位超出房间边界：${outside.join('、')}。请用 dnd_position set 修正后再出图。`;
  // 先落盘再发图。发送失败不能让已成功的场地修改回滚或被重复执行。
  if ((action !== 'set' && action !== 'terrain') || !kit.deps.onBattlePlacement) return text;
  try {
    return await kit.deps.onBattlePlacement(kit.recordOf(exec)) ? `${text}\n开战图片已发给玩家。` : text;
  } catch (err) {
    kit.deps.logger.warn(`im-qqbot: 开战图发送失败: ${String(err)}`);
    return text;
  }
}
