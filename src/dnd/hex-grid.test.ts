import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type Adventure, AdventureLibrary } from './adventure.ts';
import { buildBattleSvg, renderBattleImage, roomTokens } from './battle-image.ts';
import { battleGridLines } from './battlefield.ts';
import { CampaignStore, requireCharacter, upsertCharacter } from './campaign.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { registerDndTools } from '../plugins/dnd/dnd-tools.ts';
import {
  cellDistanceFeet,
  cubeToOddr,
  hexDisk,
  hexDistanceCells,
  hexFootprintCells,
  hexFootprintCount,
  hexLineCells,
  hexNeighbors,
  hexRayCells,
  oddrToCube,
  parseGridKind,
} from './grid.ts';
import { mapCaption } from './map-view.ts';
import {
  effectiveSpanOf,
  footprintCells,
  footprintDistanceFeet,
  footprintsOverlap2D,
  formatFootprintCoord,
} from './size.ts';
import { parseBattleMap, wallBetween } from './terrain.ts';
import { type DndToolDefinition } from './tool-views.ts';

function buildHexArenaAdventure(): Adventure {
  return {
    id: 'hex-cavern',
    name: '六角溶洞测试场',
    truth: ['用于测试可选六边形宫格战场，不影响默认方格模式。'],
    hook: '你们踏入开阔的地下溶洞。',
    start: 'cavern',
    chapters: [{ id: 'ch1', name: '溶洞', mode: 'dungeon', goal: '演练', dmGuide: '无' }],
    flags: [],
    leads: [],
    quests: [],
    npcs: [],
    sites: [
      {
        id: 'cave',
        name: '幽暗溶洞',
        entry: 'cavern',
        rooms: [
          {
            id: 'cavern',
            name: '回声溶洞',
            x: 0,
            y: 0,
            w: 6,
            h: 6,
            playerView: '宽阔的天然溶洞，中央立着一根钟乳石柱。',
            dmNotes: '测试六边形战斗地图。',
            exits: [],
          },
        ],
      },
    ],
  };
}

function setupHexTable(rollValue = 15) {
  const root = mkdtempSync(join(tmpdir(), 'dnd-hex-'));
  const advDir = join(root, 'adventures');
  mkdirSync(advDir, { recursive: true });
  const adv = buildHexArenaAdventure();
  writeFileSync(join(advDir, `${adv.id}.json`), JSON.stringify(adv));
  const library = new AdventureLibrary({ adventures: advDir });
  const service = new DndService({
    store: new CampaignStore(root),
    library,
    mapDir: root,
    roller: () => rollValue,
  });
  const key = 'group:HEX_TEST';
  service.start(key, adv.id, false);
  service.store.update(key, (c) => {
    upsertCharacter(c, {
      name: '战士',
      kind: 'pc',
      player: '阿强',
      playerId: 'P1',
      maxHp: 50,
      hp: 50,
      ac: 17,
      level: 7,
      speed: 30,
      abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 10, cha: 10 },
      weapons: [{ name: '长剑', damage: '1d8', ability: 'str' }],
    });
    upsertCharacter(c, {
      name: '法师',
      kind: 'pc',
      player: '阿明',
      playerId: 'P2',
      maxHp: 38,
      hp: 38,
      ac: 14,
      level: 8,
      speed: 50,
      abilities: { str: 8, dex: 14, con: 14, int: 18, wis: 12, cha: 10 },
      weapons: [{ name: '短杖', damage: '1d6', ability: 'str' }],
    });
    upsertCharacter(c, {
      name: '青年绿龙',
      kind: 'monster',
      room: 'cavern',
      maxHp: 136,
      hp: 136,
      ac: 18,
      speed: 40,
      size: 'large',
      reach: 10,
      abilities: { str: 19, dex: 12, con: 17, int: 16, wis: 13, cha: 15 },
      attackBonus: 7,
      damage: '2d10+4',
    });
    upsertCharacter(c, {
      name: '地精弓手',
      kind: 'monster',
      room: 'cavern',
      maxHp: 12,
      hp: 12,
      ac: 13,
      speed: 30,
      size: 'small',
      abilities: { str: 8, dex: 14, con: 10, int: 10, wis: 8, cha: 8 },
      attackBonus: 4,
      damage: '1d6+2',
    });
    c.begun = true;
    c.spawned.push('cavern');
  });

  const tools = new Map<string, DndToolDefinition>();
  const record = {
    sessionKey: key,
    scope: 'group' as const,
    peerId: 'HEX_TEST',
    replyTarget: { scope: 'group' as const, targetId: 'HEX_TEST' },
    agent: { whenIdle: () => Promise.resolve(), followup: vi.fn() },
    recentSenders: [{ id: 'P1', at: Date.now() }, { id: 'P2', at: Date.now() }],
  };
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  registerDndTools(
    { get: () => ({ register: (d: DndToolDefinition) => tools.set(d.name, d) }) } as never,
    {
      service,
      manager: {
        findByAgent: () => record,
        sessionKey: (_s: string, id: string) => `group:${id}`,
        getSessionRecord: () => record,
      } as never,
      logger,
      sendImage: vi.fn(),
      onTurnChange: vi.fn(),
    },
  );

  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const def = tools.get(name);
    if (!def) throw new Error(`missing tool ${name}`);
    const out = await def.execute(args, { agent: record.agent } as never) as { text?: string } | string;
    return typeof out === 'string' ? out : (out.text ?? JSON.stringify(out));
  };

  return {
    root,
    key,
    adv,
    service,
    call,
    campaign: () => service.store.load(key)!,
  };
}

describe('六边形宫格几何基础（grid.ts & terrain.ts）', () => {
  it('Pointy-top odd-r 坐标转换、6 向等距与 DMG 多格占格（1/3/7/12 格）准确', () => {
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const c = oddrToCube(x, y);
        expect(c.q + c.r + c.s).toBe(0);
        expect(cubeToOddr(c.q, c.r)).toEqual({ x, y });
      }
    }

    // 偶数行 (4, 4) 的 6 个邻格：(4,3), (5,4), (4,5), (3,5), (3,4), (3,3) —— 注意 (5,3) 与 (5,5) 距离是 2 格（10尺）而非 1 格！
    const nbs = hexNeighbors({ x: 4, y: 4 });
    expect(nbs).toHaveLength(6);
    for (const nb of nbs) {
      expect(hexDistanceCells({ x: 4, y: 4 }, nb)).toBe(1);
    }
    expect(hexDistanceCells({ x: 4, y: 4 }, { x: 5, y: 3 })).toBe(2);
    expect(cellDistanceFeet({ x: 4, y: 4 }, { x: 5, y: 3 }, 'hex')).toBe(10);
    // 同样的两点在方格下是斜对角 5 尺
    expect(cellDistanceFeet({ x: 4, y: 4 }, { x: 5, y: 3 }, 'square')).toBe(5);

    expect(hexDisk({ x: 5, y: 5 }, 1)).toHaveLength(7);
    expect(hexDisk({ x: 5, y: 5 }, 2)).toHaveLength(19);

    expect(hexFootprintCells({ x: 5, y: 5 }, 1)).toHaveLength(1);
    expect(hexFootprintCells({ x: 5, y: 5 }, 2)).toHaveLength(3);
    expect(hexFootprintCells({ x: 5, y: 5 }, 3)).toHaveLength(7);
    expect(hexFootprintCells({ x: 5, y: 5 }, 4)).toHaveLength(12);
    expect(hexFootprintCount(2)).toBe(3);
    expect(hexFootprintCount(3)).toBe(7);
    expect(hexFootprintCount(4)).toBe(12);

    // 7 格巨型花簇以 (5,5) 为中心，其 6 个外环邻格之外再外一圈距其边缘恰好 5 尺
    expect(footprintDistanceFeet({ x: 5, y: 5 }, 3, { x: 7, y: 5 }, 1, 'hex')).toBe(5);
    expect(footprintDistanceFeet({ x: 5, y: 5 }, 3, { x: 8, y: 5 }, 1, 'hex')).toBe(10);
    expect(formatFootprintCoord({ x: 5, y: 5 }, 3, 'huge', 'hex')).toBe('(5,5)[巨型7格]');
    expect(formatFootprintCoord({ x: 5, y: 5 }, 3, 'huge', 'square')).toBe('(5-7,5-7)[巨型]');

    const line = hexLineCells({ x: 2, y: 4 }, { x: 6, y: 4 });
    expect(line).toHaveLength(5);
    const ray = hexRayCells({ x: 2, y: 4 }, { x: 3, y: 4 }, 4, new Set(['2,4']));
    expect(ray).toEqual([{ x: 3, y: 4 }, { x: 4, y: 4 }, { x: 5, y: 4 }, { x: 6, y: 4 }]);
  });

  it('parseBattleMap 支持可选 grid=hex 并拦截与方格 art 底图混用，缺省维持方格不变', () => {
    expect(parseGridKind('hex')).toBe('hex');
    expect(parseGridKind('六边形')).toBe('hex');
    expect(parseGridKind('square')).toBe('square');

    const sq = parseBattleMap({ width: 10, height: 10, areas: [] });
    expect(sq.grid).toBeUndefined();

    const hx = parseBattleMap({ width: 12, height: 10, grid: 'hex', areas: [{ kind: 'object', name: '石柱', x: 5, y: 4 }] });
    expect(hx.grid).toBe('hex');
    // 视线直线穿过 (5,4) 石柱会被挡住
    expect(wallBetween(hx, { x: 3, y: 4 }, { x: 7, y: 4 })?.name).toBe('石柱');
    expect(wallBetween(hx, { x: 3, y: 2 }, { x: 7, y: 2 })).toBeUndefined();

    expect(() =>
      parseBattleMap({
        width: 10,
        height: 10,
        grid: 'hex',
        art: { image: 'map.png', left: 0, top: 0, cell: 48 },
        areas: [],
      }),
    ).toThrow(/art.*grid=hex|不支持 grid=hex/);
  });
});

describe('可选六边形宫格战场端到端：寻路、多体型变形、阵型、AoE 与出图', () => {
  it('六边形移动严格遵循 6 向邻接、自动阵型无重叠、变形巨型 7 格自动避墙、AoE 与渲染全链路可用', async () => {
    const t = setupHexTable(15);
    await t.call('dnd_initiative', { action: 'start', participants: ['战士', '法师', '青年绿龙', '地精弓手'] });

    const terrOut = await t.call('dnd_position', {
      action: 'terrain',
      width: 14,
      height: 12,
      grid: 'hex',
      areas: [
        { kind: 'wall', x: 0, y: 0, w: 14, h: 1 },
        { kind: 'wall', x: 0, y: 11, w: 14, h: 1 },
        { kind: 'wall', x: 0, y: 0, w: 1, h: 12 },
        { kind: 'wall', x: 13, y: 0, w: 1, h: 12 },
        { kind: 'object', name: '钟乳石柱', x: 6, y: 5 },
      ],
    });
    expect(terrOut).toContain('六边形宫格');
    expect(t.campaign().battlemaps!['cavern']!.grid).toBe('hex');

    // 自动阵型排布包含大型 3 格青年绿龙与中型 PC，不得在六边形簇上重叠
    const formOut = await t.call('dnd_position', {
      action: 'set',
      formation: {
        front: ['战士'],
        back: ['法师'],
        enemies: { front: ['青年绿龙'], back: ['地精弓手'] },
      },
    });
    expect(formOut).not.toContain('占格重叠');
    const cForm = t.campaign();
    expect(
      footprintsOverlap2D(
        cForm.initiative!.positions!['青年绿龙']!,
        2,
        cForm.initiative!.positions!['地精弓手']!,
        1,
        'hex',
      ),
    ).toBe(false);

    // 固定站位验证：1) 偶数行 (4,4) 走到 (5,3) 在六边形上是 2 步 = 10 尺（不是方格斜对角 5 尺！）
    await t.call('dnd_position', {
      action: 'set',
      placements: [
        { name: '战士', x: 4, y: 4 },
        { name: '法师', x: 1, y: 2 },
        { name: '青年绿龙', x: 9, y: 3 },
        { name: '地精弓手', x: 10, y: 7 },
      ],
    });
    await t.call('dnd_initiative', { action: 'goto', name: '战士' });
    const moveOut = await t.call('dnd_position', {
      action: 'move',
      name: '战士',
      declared_by: 'P1',
      x: 5,
      y: 3,
    });
    expect(moveOut).toContain('走 10 尺');

    // 2) 法师在贴着西墙 (1,2) 变形为巨型 7 格霸王龙：自动微调中心向右避开 x=0 的西墙
    const polyOut = await t.call('dnd_apply', {
      action: 'condition',
      target: '法师',
      add_conditions: ['变形术'],
      override_size: 'huge',
      concentration: true,
      source: '法师',
    });
    expect(polyOut).toContain('巨型7格');
    expect(polyOut).toContain('自动微调占格');
    const mageCell = t.campaign().initiative!.positions!['法师']!;
    const mageFootprint = footprintCells(mageCell, effectiveSpanOf(requireCharacter(t.campaign(), '法师')), 'hex');
    expect(mageFootprint).toHaveLength(7);
    expect(mageFootprint.every((fc) => fc.x >= 1 && fc.y >= 1)).toBe(true);

    // 3) 六边形球体范围：球心 (8,6) 半径 5 尺（7 格花簇），在 (9,5)（偶数行 (8,6) 的右上外侧，六边形距 2 格=10尺）不会被误罩！
    await t.call('dnd_position', {
      action: 'set',
      placements: [{ name: '地精弓手', x: 9, y: 5 }],
    });
    const areaMiss = await t.call('dnd_position', {
      action: 'area',
      shape: 'sphere',
      size: 5,
      x: 8,
      y: 6,
      caster: '战士',
    });
    expect(areaMiss).toContain('敌方：无');

    // 4) 放置六边形球体持续区域 + 验证错行 ASCII 图、图注与真实 sharp 出图
    await t.call('dnd_position', {
      action: 'zone',
      name: '毒雾',
      shape: 'sphere',
      radius: 10,
      x: 9,
      y: 7,
      caster: '法师',
      rounds: 4,
    });
    const gridText = battleGridLines(t.campaign()).join('\n');
    expect(gridText).toContain('六边形宫格');
    expect(gridText).toContain('[巨型7格]');
    expect(gridText).toContain('[大型3格]');

    const cNow = t.campaign();
    const map = cNow.battlemaps!['cavern']!;
    const tokens = roomTokens(cNow, 'cavern', () => true);
    const svg = buildBattleSvg(map, tokens, '回声溶洞', false, [], cNow.initiative!.zones ?? []);
    expect(svg).toContain('<polygon');
    expect(svg).toContain('六边形宫格');
    expect(svg).toContain('巨型7格');
    expect(svg).toContain('大型3格');
    expect(mapCaption(cNow, t.adv, 'battle')).toContain('[巨型7格]');

    const rendered = await renderBattleImage(
      cNow,
      t.adv,
      'cavern',
      '回声溶洞 · 六边形测试',
      join(t.root, 'hex-cavern.jpg'),
      () => true,
    );
    expect(rendered).toBeDefined();
    expect(existsSync(rendered!)).toBe(true);
    const bytes = readFileSync(rendered!);
    // JPEG 魔数 FF D8 FF
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
    expect(bytes[2]).toBe(0xff);
  });
});
