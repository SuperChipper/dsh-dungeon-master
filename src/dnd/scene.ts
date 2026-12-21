import { type Adventure, roomGraph } from './adventure.ts';
import { type Campaign, partyPositions, visibleExits } from './campaign.ts';
import { deviceLines } from './devices.ts';
import { type DungeonRoom, findRoom } from './dungeon.ts';
import { atRoom, privateRooms, sharedCampaign, viewerRoom } from './split-view.ts';
import { evalCondition, inOpening } from './story.ts';

export interface Exploration {
  /** 已探索但尚未向全队共享；空数组区分已确认公开和旧档未登记。 */
  privateRooms?: string[];
  focus?: { room: string; point: string };
  markers?: Record<string, Record<string, string>>;
  notes?: Record<string, Array<{ label: string; text: string }>>;
  trials?: Array<{ room: string; actor: string; action: string; feedback: string }>;
}

/** Public projection: never format trigger ids, raw flags, DM notes, unseen exits or unrevealed locations. */
export function sceneRooms(c: Campaign, adv: Adventure): DungeonRoom[] {
  const rooms = roomGraph(adv).rooms;
  return rooms.filter(r => r.id === c.currentRoom || (r.mechanism?.remoteFrom?.includes(c.currentRoom) && c.revealed.includes(r.id)))
    .sort((a, b) => Number(b.id === c.currentRoom) - Number(a.id === c.currentRoom));
}

export function focusLabel(c: Campaign, adv: Adventure): string | undefined {
  const f = c.exploration?.focus;
  return f?.room === c.currentRoom ? findRoom(roomGraph(adv), f.room)?.points?.find(p => p.id === f.point)?.label : undefined;
}

export function indicators(c: Campaign, adv: Adventure, room: DungeonRoom): string[] {
  return (room.mechanism?.indicators ?? []).filter(i => !i.when || evalCondition(c, adv, i.when)).map(i => i.text);
}

/** 先用原档定位查询者，再校验群视角；不能先删掉分队成员，让其查询静默落回主队。 */
export function sceneView(c: Campaign, adv: Adventure, viewer?: string, query = ''): Campaign | string {
  const group = sharedCampaign(c);
  const q = query.trim();
  let target: string | undefined;
  if (q) {
    const known = roomGraph(adv).rooms.filter(r => group.revealed.includes(r.id));
    const matches = known.filter(r => r.name === q || (/^[0-9]+[a-z]?$/i.test(q)
      && (r.name.startsWith(q + '.') || r.id.endsWith('-' + q))));
    target = known.find(r => r.id === q)?.id;
    if (!target && matches.length > 1) return '有多个已公开房间匹配，请指定完整房间编号。';
    target ??= matches[0]?.id;
  } else {
    target = viewerRoom(c, viewer);
    if (!target) return '你控制的角色在不同房间，请用 /dnd scene party 或 /dnd map room 房间编号。';
  }
  if (!target || !group.revealed.includes(target)) return '该房间未探索或尚未共享。归队或由 DM 确认共享后才能在群内查看。';
  return atRoom(group, target);
}

export function publicScene(c: Campaign, adv: Adventure, viewer?: string): string {
  if (inOpening(c)) return '尚未进入第一个场景。';
  const view = sceneView(c, adv, viewer);
  if (typeof view === 'string') return view;
  c = view;
  const graph = roomGraph(adv);
  const rooms = sceneRooms(c, adv);
  const focus = focusLabel(c, adv);
  const lines = ['📍 ' + (rooms[0]?.name ?? '当前位置') + (focus ? ' · ' + focus : '')];
  for (const [id, party] of partyPositions(c)) {
    if (id !== c.currentRoom && !c.revealed.includes(id)) continue;
    lines.push((id === c.currentRoom ? '在场' : findRoom(graph, id)?.name ?? '分队') + '：' + party.map(p => p.name).join('、'));
  }
  if (c.exploration?.privateRooms?.length) lines.push('另有分队探索内容尚未共享。');
  const doors = visibleExits(c, adv).slice(0, 8).map((e, i) => {
    const label = e.known ? e.name : (e.label.match(/^(?:正)?[东南西北]{1,2}/u)?.[0] ?? '出口' + (i + 1)) + '（未探索）';
    return label + (e.locked ? '［过不去］' : '');
  });
  if (doors.length) lines.push('🚪 ' + doors.join('；'));
  for (const room of rooms) {
    const fields = [...(c.exploration?.notes?.[room.id] ?? []).map(n => n.label + '：' + n.text)];
    // 隔墙时只保留已公开的记录，不实时透视房内状态。
    if (room.id === c.currentRoom) fields.unshift(...indicators(c, adv, room), ...deviceLines(c, adv, room));
    if (fields.length) lines.push((room.id === c.currentRoom ? '现场' : room.name + '记录') + '｜' + fields.join('；'));
  }
  const recent = c.exploration?.trials?.filter(t => rooms.some(r => r.id === t.room)).slice(-5) ?? [];
  if (recent.length) lines.push('最近尝试：', ...recent.map(t => '· ' + t.actor + ' · ' + t.action + ' → ' + t.feedback));
  const shown = new Set(c.shownHandouts?.map(h => h.id));
  const titles = adv.handouts?.filter(h => shown.has(h.id) && rooms.some(r => r.id === h.room)).map(h => h.title);
  if (titles?.length) lines.push('📜 ' + titles.join('、') + '（/dnd map puzzle）');
  return lines.join('\n');
}

/** Only sent to the DM. Keep control ids out of the player view. */
export function sceneHint(c: Campaign, adv: Adventure, includeMissing = true): string {
  const hints: string[] = [];
  const hidden = privateRooms(c);
  if (hidden.length) hints.push('分队未共享房间：' + hidden.join('、') + '。勿向全队复述；确认已共享才用 dnd_scene share room=房间id。');
  for (const r of sceneRooms(c, adv)) {
    if (includeMissing && !hidden.includes(r.id)) {
      const missing = adv.handouts?.filter(h => h.room === r.id && h.auto && !c.shownHandouts?.some(e => e.id === h.id));
      if (missing?.length) hints.push('未记出示：' + missing.map(h => h.id + ' ' + h.title).join('、') + '。先核对上次交接与送达情况，确认已公开且缺图才用 dnd_handout show 补发，勿重演行动。');
    }
    if (r.id === c.currentRoom && r.points?.length) hints.push('地标 dnd_scene focus：' + r.points.map(p => p.label + '=' + p.id).join('、'));
    if (r.id === c.currentRoom) hints.push(...deviceLines(c, adv, r));
    if (r.mechanism) hints.push('机关 room=' + r.id + '（用 dnd_scene operate，勿重复触发）：' + r.mechanism.actions.map(a => a.label + '=' + a.id).join('、') + '；' + indicators(c, adv, r).join('；'));
  }
  const focus = focusLabel(c, adv);
  if (focus) hints.push('当前地标：' + focus);
  const state = c.exploration;
  const records = state?.notes?.[c.currentRoom];
  if (records?.length) hints.push(records.map(n => n.label + '：' + n.text).join('；'));
  const latest = state?.trials?.filter(t => t.room === c.currentRoom).at(-1);
  if (latest) hints.push('上次：' + latest.actor + ' · ' + latest.action + ' → ' + latest.feedback);
  return hints.join('\n');
}
