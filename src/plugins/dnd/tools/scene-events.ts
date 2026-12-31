/** 同步收口规则与撤销；异步投递只读提交后的公开版本，绝不在事务内调 QQ。 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { type Adventure, roomGraph, siteOfRoom } from '../../../dnd/adventure.ts';
import type { Campaign } from '../../../dnd/campaign.ts';
import { renderRoomMap } from '../../../dnd/book-map.ts';
import { deviceLines, devicePhase, releaseObstacles, settleDevices, visibleObjects } from '../../../dnd/devices.ts';
import { findRoom, type DungeonRoom } from '../../../dnd/dungeon.ts';
import { ensureBattleMap } from '../../../dnd/grid-position.ts';
import { fireTrigger, inOpening } from '../../../dnd/story.ts';
import { atRoom, partyPositions, sharedCampaign } from '../../../dnd/split-view.ts';
import type { DndToolDeps, Exec } from './shared.ts';

export interface BoardEvent { room: string; key: string; createdAt: number; adventureId: string; version: string; shared?: boolean }

// 在「开启」到「解决」之间只更新面板。不要在掷先攻前和战斗开场图连续刷屏。
function boardVersion(c: Campaign, room: DungeonRoom): string {
  return JSON.stringify(visibleObjects(c, room).map(o => [o.label, o.phase === 'done']));
}

export function queueBoard(c: Campaign, adv: Adventure, exec: Exec, id: string, shared = false): void {
  if (c.initiative || inOpening(c) || !c.active) return;
  const room = findRoom(roomGraph(adv), id);
  if (!room?.board?.auto || !c.revealed.includes(id)) return;
  const version = boardVersion(c, room);
  if (c.shownBoards?.[id] === version) return;
  exec.board = { room: id, key: c.key, createdAt: c.createdAt, adventureId: adv.id, version, shared };
}

export function captureScene(c: Campaign, adv: Adventure) {
  const room = !c.initiative && siteOfRoom(adv, c.currentRoom)?.rooms.find(r => r.id === c.currentRoom);
  return {
    tagged: c.deviceEncounters?.length ? c.characters.filter(ch => ch.deviceOrigin !== undefined) : [],
    flags: c.battlemaps ? new Set(c.flags) : undefined,
    room: c.currentRoom, fighting: !!c.initiative, opening: inOpening(c),
    split: room && room.board?.auto && partyPositions(c).size > 1,
    version: room && room.board?.auto ? boardVersion(c, room) : undefined,
  };
}

/** 战斗未收尾时不发布；捕获清除死者之前的实体，单纯 end 不算胜利。 */
export function commitScene(c: Campaign, adv: Adventure, exec: Exec, before: ReturnType<typeof captureScene>): string[] {
  // 旗标与已缓存地表在同一次提交中改变。战斗中也要更新通行规则，但不发探索图。
  if (before.flags && (before.flags.size !== c.flags.length || c.flags.some(f => !before.flags!.has(f)))) {
    for (const id of Object.keys(c.battlemaps ?? {})) {
      const room = findRoom(roomGraph(adv), id);
      if (room?.board?.objects.some(o => o.surfaceName && o.clearedBy
        && before.flags!.has(o.clearedBy) !== c.flags.includes(o.clearedBy))) {
        ensureBattleMap(c, id, room.battlemap);
        releaseObstacles(c, room);
      }
    }
  }
  if (c.initiative || inOpening(c)) return [];
  const lines: string[] = [];
  const finished = settleDevices(c, adv, before.tagged);
  for (const room of finished) {
    const b = room.board!;
    const goal = b.counter;
    if (goal && !c.flags.includes(goal.flag) && b.objects.filter(o => o.encounter).every(o => devicePhase(c, b, o) === 'done')) {
      lines.push(...fireTrigger(c, adv, goal.finish).lines);
    }
    releaseObstacles(c, room);
    lines.push(...deviceLines(c, adv, room));
  }
  const local = siteOfRoom(adv, c.currentRoom)?.rooms.find(r => r.id === c.currentRoom);
  if (local?.board?.auto && (before.fighting || before.opening || before.room !== local.id || before.split
    || before.version !== boardVersion(c, local))) {
    queueBoard(c, adv, exec, local.id);
  }
  return lines;
}

function snapshot(deps: DndToolDeps, event: BoardEvent) {
  const found = deps.service.active(event.key);
  if (!found) return;
  const { campaign, adventure } = found;
  if (campaign.createdAt !== event.createdAt || campaign.adventureId !== event.adventureId || campaign.initiative || inOpening(campaign)) return;
  if (!event.shared && (campaign.currentRoom !== event.room || partyPositions(campaign).size > 1)) return;
  const view = sharedCampaign(campaign);
  const room = findRoom(roomGraph(adventure), event.room);
  if (!room?.board?.auto || !view.revealed.includes(event.room) || view.shownBoards?.[event.room] === event.version || boardVersion(view, room) !== event.version) return;
  return { view: atRoom(view, event.room), adventure, room };
}

const sending = new Set<string>();
export async function flushBoard(deps: DndToolDeps, record: Parameters<DndToolDeps['sendImage']>[0], event: BoardEvent, result: string): Promise<string> {
  const token = JSON.stringify([event.key, event.createdAt, event.room, event.version]);
  if (sending.has(token)) return result;
  sending.add(token);
  try {
    const state = snapshot(deps, event);
    if (!state) return result;
    const path = await renderRoomMap(state.view, state.adventure, join(deps.service.mapDir, randomUUID() + '.png'));
    if (!path) return result + '\n【DM】当前玩家图不可用，按公开场景简述；勿重复执行动作。';
    const live = snapshot(deps, event);
    if (!live) return result;
    const caption = '📍 ' + live.room.board!.title + ' · /dnd scene';
    await deps.sendImage(record, path, caption);
    deps.service.store.update(event.key, c => {
      if (c.createdAt !== event.createdAt || c.adventureId !== event.adventureId || boardVersion(c, live.room) !== event.version) return;
      c.shownBoards = { ...c.shownBoards, [event.room]: event.version };
    }, '已出示房间图', { recordHistory: false });
    return result + '\n【DM】已自动发送编号现场图，不要重复发图。';
  } catch (error) {
    deps.logger.warn('im-qqbot: 自动现场图未确认送达 ' + String(error));
    return result + '\n【DM】行动已结算，现场图未确认送达；核对后可用 dnd_map view=room 单独补发，勿重跑行动。';
  } finally {
    sending.delete(token);
  }
}
