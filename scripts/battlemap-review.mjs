/** 战场生产层：标注独立于生成结果；验收用实际引擎和新建的内存战役，不载入在玩团档。 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { battleGrid } from './battlemap-scale.mjs';
import { expectedLargePlusSrdSize, roomGraph, validateAdventure } from '../src/dnd/adventure.ts';
import { exitsOf, findRoom } from '../src/dnd/dungeon.ts';
import { createCampaign, startInitiative, upsertCharacter } from '../src/dnd/campaign.ts';
import { setBattleMap, setPositions } from '../src/dnd/battlefield.ts';
import { areaAt, areaCells, blocksMove, cellKey, parseBattleMap, walk } from '../src/dnd/terrain.ts';
import { footprintCells, effectiveSpanOf } from '../src/dnd/size.ts';

const digest = value => createHash('sha256').update(value).digest('hex');
const text = s => typeof s === 'string' && s.trim().length > 0;
const check = (ok, message) => { if (!ok) throw new Error(message); };

/** 行列与投影一致。# 是房间外，不是水；水、坑等必须在房间内部显式写 areas。 */
export function annotatedMap(raw, spec) {
  const { width, height, art } = raw;
  check(text(spec.note), '缺原图/正文核对说明');
  check(spec.manual === undefined || text(spec.manual), 'manual 需写明原因');
  check(Array.isArray(spec.rows) && spec.rows.length === height && spec.rows.every(row =>
    typeof row === 'string' && row.length === width && /^[.#]+$/.test(row)), '逐格轮廓尺寸/字符不符');
  check(Array.isArray(spec.areas), '缺地形表');
  const shade = [];
  for (const [y, row] of spec.rows.entries()) {
    for (const m of row.matchAll(/#+/g)) {
      const above = shade.find(([x0, y0, w, h]) => x0 === m.index && w === m[0].length && y0 + h === y);
      if (above) above[3]++;
      else shade.push([m.index, y, m[0].length, 1]);
    }
  }
  const map = parseBattleMap({ width, height, areas: spec.areas, ceiling: spec.ceiling,
    art: { ...art, shade, strictShade: true }, review: 'draft' });
  for (const area of map.areas) {
    // areaCells 只返回实际可见的格，遮罩或后画的区域均会导致缺格。
    check(areaCells(map, area).length === (area.w ?? 1) * (area.h ?? 1),
      '标注重叠或落在遮罩内 ' + cellKey(area));
  }
  return map;
}

function simulate(adv, room, map, door, monsters) {
  const c = createCampaign('offline:map-review', adv);
  c.currentRoom = room.id;
  c.enteredFrom = { [room.id]: door.to };
  const party = Array.from({ length: 6 }, (_, i) => 'P' + (i + 1));
  const enemies = monsters.map((_, i) => 'E' + (i + 1));
  for (const name of party) upsertCharacter(c, { name, maxHp: 10, room: room.id, kind: 'pc' });
  for (const [i, name] of enemies.entries()) {
    const { size = expectedLargePlusSrdSize(monsters[i].srd), footprint } = monsters[i];
    upsertCharacter(c, { name, maxHp: 10, room: room.id, kind: 'monster', size, footprint });
  }
  startInitiative(c, () => 10);
  // 候选图只在这一份临时战役放行，签收前不写回模组。
  setBattleMap(c, room.id, { ...map, review: 'verified' });
  setPositions(c, [], { entry: door.name, front: party.slice(0, 2), mid: party.slice(2, 4),
    back: party.slice(4), enemies: { front: enemies } });
  const taken = new Set();
  return c.characters.map(ch => {
    const at = c.initiative.positions?.[ch.name];
    check(at, '漏放 ' + ch.name);
    const span = effectiveSpanOf(ch);
    for (const cell of footprintCells(at, span)) {
      const key = cellKey(cell);
      check(!taken.has(key) && !blocksMove(map, cell) && !areaAt(map, cell)?.surface, '非法布阵占地 ' + key);
      taken.add(key);
    }
    return { name: ch.name, x: at.x, y: at.y, span };
  });
}

export function auditRoom(adv, room, map, spec) {
  const exits = exitsOf(roomGraph(adv), room.id).filter(e => !e.hidden);
  const doors = map.areas.filter(a => a.kind === 'door');
  const paths = map.areas.filter(a => a.kind === 'outside');
  const exceptions = spec.exceptions ?? {};
  const known = id => exits.some(e => e.to === id);
  for (const [id, reason] of Object.entries(exceptions)) {
    check(known(id) && text(reason) && !doors.some(d => d.to === id), '无效特殊出口 ' + id);
  }
  for (const d of doors) check(known(d.to) && text(d.name), '门未匹配公开出口 ' + d.to);
  for (const e of exits) check(doors.some(d => d.to === e.to) || text(exceptions[e.to]), '漏标出口 ' + e.to);
  for (const p of paths) {
    check(doors.some(d => d.to === p.to && areaCells(map, d).some(a => areaCells(map, p).some(b =>
      Math.abs(a.x - b.x) + Math.abs(a.y - b.y) === 1))), '门外过道未接到对应门 ' + p.to);
  }
  check(doors.length, '无可核对的公开入口');
  check(new Set(doors.map(d => d.name)).size === doors.length, '门名重复');
  const dry = [];
  for (let y = 0; y < map.height; y++) for (let x = 0; x < map.width; x++) {
    const at = { x, y };
    if (!blocksMove(map, at) && !areaAt(map, at)?.surface) dry.push(at);
  }
  const reached = walk(map, doors[0], { blocked: () => false });
  const unreachable = dry.find(at => !reached.has(cellKey(at)));
  if (unreachable) throw new Error('孤立地板或门 ' + cellKey(unreachable));
  const encounters = [...(room.triggers ?? [])];
  if (room.encounter?.length) encounters.push({ id: 'encounter', spawn: room.encounter });
  const waves = encounters.filter(t => t.spawn?.length).map(t => ({ id: t.id,
    enemies: t.spawn.flatMap(monster => Array.from({ length: monster.count ?? 1 }, () => monster)) }));
  if (!waves.length) waves.push({ id: 'probe', enemies: [{}, {}] });
  const runs = [];
  for (const d of doors) for (const wave of waves) {
    try {
      const cells = simulate(adv, room, map, d, wave.enemies);
      runs.push({ from: d.to, wave: wave.id, cells });
    } catch (err) { throw new Error(d.name + '/' + wave.id + '：' + err.message); }
  }
  return { dry: dry.length, runs };
}

/** 只有视觉签收与本次程序验收同时通过才放行。未标注的灰度输出永远是草稿。 */
export async function reviewMaps({ adv, raw, root, specs, grids, accepted, preview = false }) {
  const maps = Object.fromEntries(Object.entries(raw).map(([id, m]) => [id, { ...m, review: 'draft' }]));
  const report = {};
  const sources = new Map();
  for (const id of Object.keys(accepted)) check(specs[id], '已签收标注丢失：' + id);
  for (const [id, spec] of Object.entries(specs)) {
    check(raw[id], id + '：原图裁剪丢失');
    try { maps[id] = annotatedMap(raw[id], spec); }
    catch (err) { throw new Error(id + '：' + err.message); }
  }
  // 枢纽/大纲的双向出口由模组加载器补全，必须对副本执行与开团相同的标准化。
  const candidate = structuredClone(adv);
  for (const room of candidate.sites.flatMap(s => s.rooms ?? [])) {
    if (specs[room.id]) check(!room.battlemap, room.id + '：与手绘图冲突');
    room.battlemap ??= maps[room.id];
  }
  adv = validateAdventure(candidate);
  for (const [id, spec] of Object.entries(specs)) {
    try {
      const room = findRoom(roomGraph(adv), id);
      check(room, '未找到房间');
      const map = maps[id];
      const { image, left, top, cell } = map.art;
      const grid = battleGrid(grids[image]);
      check(+grid.cell.toFixed(3) === cell, '战斗格和图例换算不符');
      const source = adv.sites.flatMap(s => s.maps ?? []).find(m => m.image === image && Object.hasOwn(m.rooms, id));
      check(source, '投影与房间不匹配');
      if (!sources.has(image)) {
        const data = readFileSync(join(root, image));
        const { width, height } = await sharp(data).metadata();
        sources.set(image, { width, height, hash: digest(data), legend: digest(readFileSync(join(root, grid.legend))) });
      }
      const img = sources.get(image);
      check(left + cell * map.width <= img.width && top + cell * map.height <= img.height, '底图裁剪越界');
      const fingerprint = digest(JSON.stringify([id, img, grid, source.rooms[id], map, spec,
        room.playerView, room.dmNotes, room.encounter, room.triggers, room.board, exitsOf(roomGraph(adv), id)]));
      const result = { note: spec.note, manual: spec.manual, exceptions: spec.exceptions, fingerprint,
        scale: { legend: grid.legend, feet: grid.feet, factor: grid.factor, cell } };
      try { Object.assign(result, auditRoom(adv, room, map, spec)); }
      catch (err) { result.error = err.message; }
      const ok = !result.manual && !result.error;
      if (accepted[id] !== undefined && !preview) {
        check(accepted[id] === fingerprint, '底图、裁剪、正文或标注改变，需重新目视签收');
        check(ok, result.manual ?? result.error);
      }
      if (ok && accepted[id] === fingerprint) map.review = 'verified';
      result.status = map.review === 'verified' ? 'verified' : ok ? 'pending' : 'draft';
      report[id] = result;
      maps[id] = map;
    } catch (err) { throw new Error(id + '：' + err.message); }
  }
  return { maps, report };
}
