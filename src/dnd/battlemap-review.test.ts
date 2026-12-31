import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import sharp from 'sharp';
import { writeProofs } from '../../scripts/battlemap-proof.mjs';
import { annotatedMap, auditRoom, reviewMaps } from '../../scripts/battlemap-review.mjs';
import { battleGrid, spanOf } from '../../scripts/battlemap-scale.mjs';
import { adventureFromDungeon, roomGraph } from './adventure.ts';
import { createCampaign } from './campaign.ts';
import { releaseObstacles } from './devices.ts';
import { findRoom } from './dungeon.ts';
import { SUNKEN_BELL } from './dungeons/sunken-bell.ts';
import { ensureBattleMap } from './grid-position.ts';
import { captureScene, commitScene } from '../plugins/dnd/tools/scene-events.ts';

const grid = { cx: 60, cy: 60, lx: 11, ly: 9, feet: 10, legend: 'legend.png' };
const adv = adventureFromDungeon(structuredClone(SUNKEN_BELL));
const room = findRoom(roomGraph(adv), 'gate')!;
const raw = { width: 6, height: 4, areas: [], art: { image: 'player.png', left: 11, top: 9, cell: 30 } };
const door = { kind: 'door' as const, x: 1, y: 0, name: '北门', to: 'nave' };
const wet = { kind: 'difficult' as const, surface: 'slime' as const, name: '黏液', x: 3, y: 1 };
const spec = { note: 'fixture', rows: ['#....#', '......', '......', '......'], areas: [door, wet] };

describe('战场制图比例与验收流水线', () => {
  it('同一幅 3×2 原格框：5 尺不变、10 尺横纵 ×2、20 尺 ×4，保留原点；校验比例偏差与浮点误差', () => {
    for (const [feet, factor] of [[5, 1], [10, 2], [20, 4]] as const) {
      const battle = battleGrid({ ...grid, feet });
      const box = spanOf(battle, [[11, 9, 180, 120]]);
      expect(box).toEqual({ c0: 0, r0: 0, width: 3 * factor, height: 2 * factor });
      expect(box.width * battle.cell).toBe(180);
      expect(box.height * battle.cell).toBe(120);
    }
    expect(spanOf(battleGrid(grid), [[41, 39, 30, 30]])).toEqual({ c0: 1, r0: 1, width: 1, height: 1 });
    // cell 保留三位小数；spanOf 对极小浮点误差保持边界稳定；cx/cy 偏差超过 5% 报错。
    const fractional = battleGrid({ cx: 60.251, cy: 60.252, lx: 0, ly: 0, feet: 10, legend: 'legend.png' });
    expect(fractional.cell).toBe(30.126);
    const epsGrid = battleGrid({ cx: 0.3 * 100, cy: 0.3 * 100, lx: 0, ly: 0, feet: 5, legend: 'legend.png' });
    expect(spanOf(epsGrid, [[0, 0, 90, 60]])).toEqual({ c0: 0, r0: 0, width: 3, height: 2 });
    expect(() => battleGrid({ ...grid, cx: 60, cy: 70 })).toThrow(/偏差/);
    for (const feet of [undefined, 7.5, 0]) expect(() => battleGrid({ ...grid, feet })).toThrow(/图例/);
    expect(() => battleGrid({ ...grid, legend: '' })).toThrow(/图例/);
  });

  it('拒绝越界、涂黑地形及交叠标注', () => {
    expect(() => annotatedMap(raw, { ...spec, rows: ['...'] })).toThrow(/轮廓/);
    for (const extra of [{ ...wet, x: 0, y: 0 }, wet, { ...wet, x: 6 }]) {
      expect(() => annotatedMap(raw, { ...spec, areas: [...spec.areas, extra] })).toThrow(/遮罩|整数/);
    }
  });

  it('真实入口、反向出口、孤岛和门外邻接', () => {
    const run = (areas: unknown[], opts: Record<string, unknown> = {}) =>
      auditRoom(adv, room, annotatedMap(raw, { ...spec, areas }), opts);
    expect(run([door, wet]).runs[0]!.cells.length).toBe(8);
    expect(() => run([])).toThrow(/漏标/);
    expect(() => run([{ ...door, to: 'unknown' }])).toThrow(/公开出口/);
    expect(() => run([door, { kind: 'outside', x: 5, y: 2, to: 'nave' }])).toThrow(/门外过道/);
    expect(() => run([door, { kind: 'wall', x: 2, y: 0, h: 4 }])).toThrow(/孤立/);
    expect(() => run([door, { ...wet, x: 0, y: 1, w: 6, h: 3 }])).toThrow(/不足|空格/);
    const reverse = structuredClone(adv);
    const r = findRoom(roomGraph(reverse), 'gate')!;
    r.exits = [];
    findRoom(roomGraph(reverse), 'nave')!.exits.push({ to: 'gate', label: '南门' });
    expect(auditRoom(reverse, r, annotatedMap(raw, spec), spec).runs[0]!.from).toBe('nave');
  });

  it('地表清除、恢复且不重生已消失障碍或覆盖手绘', () => {
    const second = { ...wet, x: 4 };
    const map = annotatedMap(raw, { ...spec, areas: [door, wet, second] });
    map.review = 'verified';
    const c = createCampaign('fixture', adv);
    const fixture = structuredClone(adv);
    const r = findRoom(roomGraph(fixture), 'gate')!;
    r.battlemap = map;
    r.board = { title: '地面', objects: [{ point: 'floor', clearedBy: 'clean', surfaceName: '黏液' }] };
    const copy = ensureBattleMap(c, r.id, map)!;
    const before = captureScene(c, fixture);
    c.flags.push('clean');
    commitScene(c, fixture, {}, before);
    expect(copy.areas).toEqual([door]);
    expect(map.areas.length).toBe(3);
    const after = captureScene(c, fixture);
    c.flags = [];
    commitScene(c, fixture, {}, after);
    releaseObstacles(c, r);
    expect(copy.areas.filter(a => a.surface).length).toBe(2);
    copy.handDrawn = true;
    c.flags.push('clean');
    releaseObstacles(c, r);
    expect(copy.areas.length).toBe(3);
  });

  it('同图视觉签收与 writeProofs：默认草稿、变更失效、贴边小数裁剪与空 runs 安全输出', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'battle-review-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true, maxRetries: 4 }));
    const image = (name: string, background: string) =>
      sharp({ create: { width: 210, height: 150, channels: 3, background } }).png().toFile(join(folder, name));
    await image('player.png', 'white');
    await image('legend.png', 'grey');
    const fixture = structuredClone(adv);
    fixture.sites[0]!.maps = [{ image: 'player.png', rooms: { gate: [11, 9, 180, 120] } }];
    const build = (opts: Record<string, unknown> = {}) =>
      reviewMaps({ adv: fixture, root: folder, raw: { gate: raw }, grids: { 'player.png': grid }, specs: { gate: spec }, accepted: {}, ...opts });
    type ReviewEntry = { fingerprint: string; runs?: unknown[]; scale: { feet: number; factor: number }; status: string };
    const first = await build();
    const firstReport = first.report as Record<string, ReviewEntry>;
    expect(first.maps.gate.review).toBe('draft');
    const accepted = { gate: firstReport.gate!.fingerprint };
    expect((await build({ accepted })).maps.gate.review).toBe('verified');
    const manual = { gate: { ...spec, manual: '有高差' } };
    const hold = await build({ specs: manual });
    const holdReport = hold.report as Record<string, ReviewEntry>;
    await expect(build({ specs: manual, accepted: { gate: holdReport.gate!.fingerprint } })).rejects.toThrow(/高差/);
    await expect(build({ accepted, specs: { gate: { ...spec, areas: [door] } } })).rejects.toThrow(/重新目视/);
    const gate = fixture.sites[0]!.rooms.find(r => r.id === 'gate')!;
    gate.playerView += '!';
    await expect(build({ accepted })).rejects.toThrow(/重新目视/);
    gate.playerView = room.playerView;
    await image('player.png', 'blue');
    await expect(build({ accepted })).rejects.toThrow(/重新目视/);
    await expect(build({ grids: { 'player.png': { ...grid, feet: 5 } } })).rejects.toThrow(/图例换算/);

    // writeProofs：小数贴边裁切（left + cell * width 紧贴图像右/下缘）及空 runs 数组均不抛错。
    const proofDir = join(folder, 'proofs');
    const edgeMap = {
      ...first.maps.gate,
      art: { ...first.maps.gate.art, left: 29.6, top: 29.6, cell: 30.066 },
    };
    await writeProofs(proofDir, folder, {
      maps: { gate: edgeMap },
      report: { gate: { ...firstReport.gate!, runs: [] } },
    });
    expect(existsSync(join(proofDir, 'gate.png'))).toBe(true);
    expect(JSON.parse(readFileSync(join(proofDir, 'report.json'), 'utf8')).gate.runs).toEqual([]);
  });
});
