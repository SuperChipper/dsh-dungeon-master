/** 房间公开图层。只读登记的地标名和可见结果，决不格式化 when/then、怪物或隐藏出口。 */
import type { Adventure } from './adventure.ts';
import type { Campaign, Character } from './campaign.ts';
import type { DungeonRoom } from './dungeon.ts';

export interface SceneBoard {
  title: string;
  /** 按展示顺序编号。encounter 只用于须在原房间全灭的遭遇；其余点可单独绑定状态。 */
  objects: Array<{ point: string; encounter?: string; clearedBy?: string; doneLabel?: string; obstacle?: string; surfaceName?: string }>;
  counter?: { label: string; finish: string; flag: string; closed: string; opened: string };
  /** 首次进入及实质进度变化时自动展示；未配置则只接受主动查图。 */
  auto?: boolean;
}
export interface DeviceEncounter { id: string; room: string; pending: number[] }
export type ObjectPhase = 'idle' | 'active' | 'done' | 'unknown';

export function validateBoard(room: DungeonRoom, flags: Set<string>): void {
  const b = room.board;
  if (b === undefined) return;
  const bad = (what: string): never => { throw new Error('房间 ' + room.id + ' 的 board：' + what); };
  const text = (value: string) => typeof value === 'string' && value.trim().length > 0;
  if (!text(b?.title) || !Array.isArray(b.objects) || b.objects.length === 0 || b.objects.length > 12) bad('须有公开标题和 1–12 个对象');
  if (b.auto !== undefined && typeof b.auto !== 'boolean') bad('auto 必须是布尔值');
  const points = new Set<string>(), events = new Set<string>();
  for (const o of b.objects) {
    if (!o || !room.points?.some(p => p.id === o.point) || points.has(o.point)) bad('未知或重复地标');
    points.add(o.point);
    if (o.doneLabel !== undefined && !text(o.doneLabel)) bad('完成标签无效');
    if (o.obstacle !== undefined && (!text(o.obstacle) || !room.battlemap?.areas.some(a => a.kind === 'object' && a.name === o.obstacle))) bad('需绑定本房已登记的同名障碍');
    if (o.surfaceName !== undefined && (!o.clearedBy || !text(o.surfaceName)
      || !room.battlemap?.areas.some(a => a.surface && a.name === o.surfaceName))) bad('地表需绑定清除标志和同名地形');
    if (o.clearedBy !== undefined && (!flags.has(o.clearedBy) || o.encounter !== undefined)) bad('无效状态标志或与遭遇重复绑定');
    if (o.encounter === undefined) continue;
    const t = room.triggers?.find(t => t.id === o.encounter);
    if (!t?.spawn?.length || t.once === false || events.has(o.encounter)) bad('遭遇需指向唯一的本房一次性刷怪事件');
    events.add(o.encounter);
  }
  if (b.counter !== undefined) {
    const k = b.counter;
    const finish = room.triggers?.find(t => t.id === k?.finish);
    if (!events.size || !finish?.set?.includes(k.flag) || finish.spawn?.length || finish.requires || finish.mutex?.length
      || ![k.label, k.opened, k.closed].every(text)) bad('计数完成事件须无额外条件、无刷怪且设置指定标志');
  }
}

export function devicePhase(c: Campaign, board: SceneBoard, o: SceneBoard['objects'][number]): ObjectPhase {
  if (o.clearedBy && c.flags.includes(o.clearedBy)) return 'done';
  if (!o.encounter) return 'idle';
  // P0 旧档只信已完成的公开终态，不从已开柜或怪物消失推断死亡。
  if (board.counter && c.flags.includes(board.counter.flag)) return 'done';
  const tracked = c.deviceEncounters?.find(e => e.id === o.encounter);
  if (tracked) return tracked.pending.length ? 'active' : 'done';
  return c.firedTriggers.includes(o.encounter) ? 'unknown' : 'idle';
}

export function visibleObjects(c: Campaign, room: DungeonRoom) {
  const board = room.board;
  if (!board || !c.revealed.includes(room.id)) return [];
  return board.objects.map((o, i) => {
    const point = room.points!.find(p => p.id === o.point)!;
    const phase = devicePhase(c, board, o);
    const suffix = phase === 'done' ? o.doneLabel ?? '已解决' : phase === 'active' ? '处理中' : phase === 'unknown' ? '待核对' : '';
    return { x: point.x, y: point.y, n: i + 1, phase, label: point.label, suffix };
  });
}

export function deviceLines(c: Campaign, _adv: Adventure, room: DungeonRoom): string[] {
  const b = room.board;
  const visible = visibleObjects(c, room);
  if (!b || !visible.length) return [];
  const lines: string[] = [];
  if (b.counter) {
    const k = b.counter;
    const sources = b.objects.filter(o => o.encounter);
    const count = sources.filter(o => devicePhase(c, b, o) === 'done').length;
    const uncertain = visible.some(o => o.phase === 'unknown');
    lines.push(k.label + ' ' + (uncertain ? '待核对' : count + '/' + sources.length) + ' · ' + (c.flags.includes(k.flag) ? k.opened : k.closed));
  }
  lines.push(visible.map(v => v.n + ' ' + v.label + (v.suffix ? '〔' + v.suffix + '〕' : '')).join(' · '));
  return lines;
}

/** 只撤掉同一底图上与公开对象精确绑定的预置障碍；不替换临时或手绘图。 */
export function releaseObstacles(c: Campaign, room: DungeonRoom): void {
  const b = room.board;
  const map = c.battlemaps?.[room.id], base = room.battlemap;
  if (!b || !map?.art || !base?.art || map.art.image !== base.art.image || map.art.cell !== base.art.cell
    || map.art.left !== base.art.left || map.art.top !== base.art.top) return;
  for (const o of b.objects) {
    const done = devicePhase(c, b, o) === 'done';
    if (o.surfaceName && !map.handDrawn && map.review === 'verified') {
      for (const patch of base.areas.filter(a => a.surface && a.name === o.surfaceName)) {
        const i = map.areas.findIndex(a => a.surface === patch.surface && a.name === patch.name
          && a.x === patch.x && a.y === patch.y && a.w === patch.w && a.h === patch.h);
        if (done && i >= 0) map.areas.splice(i, 1);
        if (!done && i < 0) map.areas.unshift({ ...patch });
      }
    }
    if (!o.obstacle || !done) continue;
    for (const a of base.areas.filter(a => a.kind === 'object' && a.name === o.obstacle)) {
      map.areas = map.areas.filter(x => x.kind !== 'object' || x.name !== a.name
        || x.x !== a.x || x.y !== a.y || x.w !== a.w || x.h !== a.h);
    }
  }
}

export function assertDeviceEvent(c: Campaign, room: DungeonRoom, id: string): void {
  const board = room.board;
  if (!board) return;
  if (c.initiative?.rehearsal && (id === board.counter?.finish || board.objects.some(o => o.encounter === id))) {
    throw new Error('演练不触发真实机关');
  }
  if (id === board.counter?.finish) {
    if (c.flags.includes(board.counter.flag) || !board.objects.filter(o => o.encounter).every(o => devicePhase(c, board, o) === 'done')) {
      throw new Error('该房间由关联遭遇自动结算；未全部解决或已完成，勿重复触发');
    }
  }
  if (!board.objects.some(o => o.encounter === id)) return;
  if (!c.revealed.includes(room.id)) throw new Error('还未进入该机关所在房间');
  if (board.counter && (c.flags.includes(board.counter.flag) || board.objects.some(o => devicePhase(c, board, o) === 'active'))) {
    throw new Error('上一组遭遇尚未解决，或本轮机关已完成');
  }
}

export function trackSpawn(c: Campaign, room: DungeonRoom, id: string, made: Character[]): void {
  if (!room.board?.objects.some(o => o.encounter === id)) return;
  if (!made.length || made.some(ch => ch.room !== room.id)) throw new Error('机关必须在来源房间内生成本组遭遇');
  const pending = made.map((ch, index) => { ch.deviceOrigin = { id, index }; return index; });
  (c.deviceEncounters ??= []).push({ room: room.id, id, pending });
}

/** 计时由 DM 裁定。明确关闭已完成的机关标志时，只复位这组来源和它的预置阻挡。 */
export function resetDevices(c: Campaign, room: DungeonRoom): void {
  const b = room.board!;
  const ids = new Set(b.objects.flatMap(o => o.encounter ? [o.encounter] : []));
  ids.add(b.counter!.finish);
  if (c.initiative || c.pending || c.characters.some(ch => ch.deviceOrigin && ids.has(ch.deviceOrigin.id) && !ch.conditions.includes('死亡'))) {
    throw new Error('仍有战斗、待结算或存活的机关召唤物，不能复位');
  }
  c.firedTriggers = c.firedTriggers.filter(id => !ids.has(id));
  c.deviceEncounters = c.deviceEncounters?.filter(e => !ids.has(e.id));
  for (const ch of c.characters) if (ch.deviceOrigin && ids.has(ch.deviceOrigin.id)) delete ch.deviceOrigin;
  const map = c.battlemaps?.[room.id], base = room.battlemap;
  if (!map?.art || !base?.art || map.art.image !== base.art.image || map.art.cell !== base.art.cell
    || map.art.left !== base.art.left || map.art.top !== base.art.top) return;
  for (const obj of b.objects) {
    if (!obj.encounter || !obj.obstacle) continue;
    for (const area of base.areas.filter(a => a.kind === 'object' && a.name === obj.obstacle)) {
      const exists = map.areas.some(a => a.kind === 'object' && a.name === area.name
        && a.x === area.x && a.y === area.y && a.w === area.w && a.h === area.h);
      if (!exists) map.areas.unshift({ ...area });
    }
  }
}

/** 桌上明确裁定跳过先攻、在原房击杀残敌。仅限本次实际生成的存活目标。 */
export function narrativeDefeat(c: Campaign, id: string, confirmed: boolean): string[] {
  const tracked = c.deviceEncounters?.find(e => e.id === id && e.pending.length);
  if (!confirmed || !tracked || c.initiative || c.pending || tracked.room !== c.currentRoom) {
    throw new Error('仅在非战斗、同房且明确叙事击杀时用 defeated=true；撤退、失踪或谈判不算击杀');
  }
  const pending = tracked.pending.map(index => c.characters.find(ch => ch.kind === 'monster'
    && ch.room === tracked.room && ch.deviceOrigin?.id === id && ch.deviceOrigin.index === index));
  if (pending.includes(undefined)) throw new Error('召唤物不全在原房，不能按同房全灭结算');
  for (const ch of pending) {
    if (!ch || ch.conditions.includes('死亡')) continue;
    ch.hp = 0;
    ch.conditions.push('死亡');
  }
  return ['按本桌明确裁定在原房击败本组召唤物。'];
}

/** 记录本房死亡，移除、逃跑、投降或单纯 end 均不是击杀。允许先攻清除死者前传入原实体。 */
export function settleDevices(c: Campaign, adv: Adventure, removed: readonly Character[]): DungeonRoom[] {
  if (!c.deviceEncounters?.some(e => e.pending.length)) return [];
  const completed = new Set<string>();
  for (const ch of [...c.characters, ...removed]) {
    const origin = ch.deviceOrigin;
    if (!origin || ch.kind !== 'monster' || !ch.conditions.includes('死亡')) continue;
    const e = c.deviceEncounters.find(e => e.id === origin.id && e.room === ch.room);
    if (!e || !e.pending.includes(origin.index)) continue;
    e.pending = e.pending.filter(index => index !== origin.index);
    if (!e.pending.length) completed.add(e.room);
  }
  return completed.size ? adv.sites.flatMap(s => s.rooms).filter(r => completed.has(r.id) && r.board) : [];
}
