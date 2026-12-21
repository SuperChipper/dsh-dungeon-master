import type { Campaign, Character } from './campaign.ts';
import { isAbsent, isControlledBy, isOut, roomOf } from './combat-state.ts';

/** 留守或已退队的 NPC：不随整队 dnd_move 移动，也不计入分头行动告警。 */
export function isStationedNpc(ch: Character): boolean {
  return ch.kind === 'npc' && (ch.companionStatus === 'stationed' || ch.companionStatus === 'retired');
}

/** 按房间分组的队伍位置（活着的且在队的 PC 与随行 NPC，不含留守/退队 NPC）；全队在一起时只有一组 */
export function partyPositions(c: Campaign): Map<string, Character[]> {
  const groups = new Map<string, Character[]>();
  for (const ch of c.characters) {
    if (ch.kind === 'monster' || isOut(ch) || isAbsent(ch) || isStationedNpc(ch)) continue;
    const room = roomOf(c, ch)!;
    groups.set(room, [...(groups.get(room) ?? []), ch]);
  }
  return groups;
}

/** 老档仅在确有 PC 分队时保守遮住非主队房间，不把留守 NPC 当成另一队。 */
export function privateRooms(c: Campaign): string[] {
  if (c.exploration?.privateRooms) return c.exploration.privateRooms;
  if (c.begun === false) return [];
  const pcs = [...partyPositions(c)].filter(([, members]) => members.some(ch => ch.kind === 'pc'));
  return pcs.length > 1 ? pcs.map(([id]) => id).filter(id => id !== c.currentRoom) : [];
}

/** 移动后调用。新房即使人数多/平手成为主房，也不是全队已经共享的房间。 */
export function noteArrival(c: Campaign, roomId: string, firstVisit: boolean): void {
  if (partyPositions(c).size <= 1) {
    const hidden = c.exploration?.privateRooms;
    if (!hidden?.length) return;
    const stayedPrivate = c.characters.some((ch) => {
      if (ch.kind === 'monster' || isStationedNpc(ch) || (!isOut(ch) && !isAbsent(ch))) return false;
      const rawRoom = ch.room ?? (isAbsent(ch) ? undefined : c.currentRoom);
      return rawRoom !== undefined && hidden.includes(rawRoom);
    });
    if (!stayedPrivate) {
      c.exploration!.privateRooms = [];
    } else if (hidden.includes(roomId)) {
      c.exploration!.privateRooms = hidden.filter(id => id !== roomId);
    }
    return;
  }
  const hidden = (c.exploration ??= {}).privateRooms ??= [];
  if (firstVisit && !hidden.includes(roomId)) hidden.push(roomId);
}

/** 只投影视角，不移动队伍。没有独立 room 的成员仍要留在原主房。 */
export function atRoom(c: Campaign, room: string): Campaign {
  if (room === c.currentRoom) return c;
  return {
    ...c, currentRoom: room,
    // 老档的私有房间是按原主房推断的，不能因切换查询视角把公开与未共享反过来。
    exploration: { ...c.exploration, privateRooms: privateRooms(c) },
    characters: c.characters.map(ch => ch.room === undefined && ch.kind !== 'monster' ? { ...ch, room: c.currentRoom } : ch),
  };
}

/** 群用只读视图。保留遮蔽清单，供出口、整层图再次过滤；不回写 DM 档。 */
export function sharedCampaign(c: Campaign): Campaign {
  const hidden = new Set(privateRooms(c));
  if (!hidden.size) return c;
  const visible = (room: string) => !hidden.has(room);
  const revealed = c.revealed.filter(visible);
  const current = visible(c.currentRoom) ? c.currentRoom
    : [...partyPositions(c).keys()].find(id => revealed.includes(id)) ?? revealed[0] ?? '';
  const state = c.exploration;
  return atRoom({
    ...c, revealed,
    characters: c.characters.filter(ch => visible(roomOf(c, ch) ?? '')),
    discoveredExits: c.discoveredExits.filter(key => key.split('|').every(visible)),
    exploration: {
      ...state, privateRooms: [...hidden],
      focus: state?.focus && visible(state.focus.room) ? state.focus : undefined,
      notes: state?.notes && Object.fromEntries(Object.entries(state.notes).filter(([id]) => visible(id))),
      markers: state?.markers && Object.fromEntries(Object.entries(state.markers).filter(([id]) => visible(id))),
      trials: state?.trials?.filter(t => visible(t.room)),
    },
  }, current);
}

/** 按真实绑定定位，只有没有自有在场 PC 时才看受托角色。不同房间不能随便挑一个。 */
export function viewerRoom(c: Campaign, viewer?: string): string | undefined {
  if (!viewer) return c.currentRoom;
  const controlled = [...partyPositions(c).values()].flat().filter(ch => isControlledBy(ch, viewer));
  const owned = controlled.filter(ch => ch.playerId === viewer);
  const rooms = new Set((owned.length ? owned : controlled).map(ch => roomOf(c, ch)));
  return rooms.size > 1 ? undefined : [...rooms][0] ?? c.currentRoom;
}
