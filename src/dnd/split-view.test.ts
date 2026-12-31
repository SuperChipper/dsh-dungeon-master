import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { dndCommand } from '../commands/dnd.ts';
import { validateAdventure } from './adventure.ts';
import { planFog } from './book-map.ts';
import { createCampaign, moveParty, upsertCharacter } from './campaign.ts';
import { publicScene, sceneHint, sceneView } from './scene.ts';
import { atRoom, sharedCampaign, viewerRoom } from './split-view.ts';
import { updateScene } from '../plugins/dnd/tools/scene.ts';

const room = (id: string, name: string, x: number) => ({
  id, name, x, y: 0, w: 2, h: 2, playerView: '', dmNotes: '', exits: [],
});

function setup() {
  const adv = validateAdventure({
    id: 'split', name: '分队', start: '60',
    sites: [{ id: 'site', name: '遗迹', entry: '60',
      maps: [{ image: 'floor.png', rooms: { '60': [0, 0, 100, 120], '68': [100, 0, 160, 120] } }],
      rooms: [
        { ...room('60', '长廊', 0), exits: [{ to: '68', label: '北门' }, { to: '70', label: '南门' }] },
        { ...room('68', '密室', 2), points: [{ id: 'box', label: '石匣', x: 180, y: 60 }],
          board: { title: '机关', objects: [{ point: 'box' }] }, mechanism: {
            remoteFrom: ['60'], indicators: [{ text: '蓝色微光' }],
            actions: [{ id: 'push', label: '推门', outcomes: [{ feedback: '门微动' }] }],
          } },
        room('70', '未见的塔', 4),
      ] }],
  });
  const c = createCampaign('group:test', adv);
  c.begun = true;
  upsertCharacter(c, { name: '卡厄斯', playerId: 'p1' });
  upsertCharacter(c, { name: '队长', playerId: 'p2' });
  upsertCharacter(c, { name: '队友', playerId: 'p3' });
  const act = (args: Record<string, unknown>) => updateScene(c, adv, args, {});
  const run = (raw: string, senderId = 'p1', sendImage?: (target: unknown, path: string, caption: string) => Promise<void>) => {
    const dndService = {
      active: () => ({ campaign: c, adventure: adv }), switchArchive: () => ({ switchedTo: c, adventure: adv }),
      mapDir: adv.dir, sendImage, globalEffects: () => ({}),
    };
    const manager = createSessionManagerHarness({
      dndService: { ...dndService, store: { load: () => undefined } },
      sessionKey: () => c.key, sessionIdFor: () => 'split-view',
    });
    const cmd = dndCommand({ manager, config: {} as never });
    return cmd.handler({ message: { kind: 'group', groupOpenid: 'G', senderId, messageId: 'M' }, command: { raw } } as never);
  };
  return { c, adv, act, run };
}

const record = { action: 'record', actor: '卡厄斯', text: '石板颤动' };

describe('分队场景', () => {
  it('主队 60，卡厄斯 68：明示房间和省略房间均按本人位置记录，不要求 label', () => {
    const { c, adv, act } = setup();
    moveParty(c, adv, '68', false, ['卡厄斯']);
    act({ ...record, room: '68' });
    act({ ...record, text: '停下了' });
    expect(c.currentRoom).toBe('60');
    expect(c.exploration?.trials).toEqual([
      { room: '68', actor: '卡厄斯', action: '尝试', feedback: '石板颤动' },
      { room: '68', actor: '卡厄斯', action: '尝试', feedback: '停下了' },
    ]);
  });

  it('拒绝错误房间、玩家名、离队、死亡、怪物、同名及未探索房间，远程魔宠仍按配置操作', () => {
    const { c, adv, act } = setup();
    const remote = { action: 'operate', room: '68', actor: '魔宠', control: 'push' };
    expect(() => act(remote)).toThrow(/已探索/);
    moveParty(c, adv, '68', false, ['卡厄斯']);
    c.characters[0]!.player = '玩家名';
    upsertCharacter(c, { name: '离队' }).character.absent = true;
    upsertCharacter(c, { name: '死者' }).character.conditions.push('死亡');
    upsertCharacter(c, { name: '敌人', kind: 'monster', room: '68' });
    upsertCharacter(c, { name: '缺图者', room: '70' });
    c.characters.push({ ...c.characters[1]! });
    for (const actor of ['离队', '死者', '敌人', '缺图者', '玩家名', 'p1', '队长', '魔宠']) {
      expect(() => act({ ...record, actor }), actor).toThrow();
    }
    expect(() => act({ ...record, room: '60' })).toThrow(/一致/);
    expect(() => act({ action: 'operate', room: '70', actor: '队友', control: 'push' })).toThrow(/远程操作/);
    expect(() => act({ action: 'operate', room: '60', actor: '卡厄斯', control: 'push' })).toThrow(/远程操作/);
    expect(c.exploration?.trials).toBeUndefined();
    act(remote);
    act({ ...remote, actor: '队友' });
    act({ action: 'operate', actor: '卡厄斯', control: 'push' });
    expect(c.exploration?.trials?.map(t => [t.room, t.actor])).toEqual([['68', '魔宠'], ['68', '队友'], ['68', '卡厄斯']]);
  });

  it('私有分队不漏给本人、主队、远程机关或文字地图，确认共享后才显示当前房设备和笔记', async () => {
    const { c, adv, act, run } = setup();
    moveParty(c, adv, '68', false, ['卡厄斯']);
    act(record);
    act({ action: 'note', actor: '卡厄斯', label: '笔记', text: '危险地板' });
    act({ action: 'mark', actor: '卡厄斯', point: 'box', text: '小心' });
    const before = structuredClone(c);
    for (const result of [await run('scene'), await run('scene party'), await run('scene', 'p2'), await run('map')]) {
      expect(result).not.toMatch(/密室|石板颤动|蓝色微光|石匣|危险地板|小心/);
    }
    const view = sharedCampaign(c);
    expect(view.revealed).toEqual(['60']);
    expect(view.exploration?.notes).toEqual({});
    expect(view.exploration?.markers).toEqual({});
    expect(view.exploration?.trials).toEqual([]);
    expect(sharedCampaign(view)).toEqual(view);
    expect(c).toEqual(before);
    expect(sceneHint(atRoom(c, '68'), adv)).toContain('石匣');
    expect(() => act({ action: 'share' })).toThrow();
    expect(() => act({ action: 'share', room: '70' })).toThrow();
    const event = {};
    updateScene(c, adv, { action: 'share', room: '68' }, event);
    expect(event).toEqual({ room: '68', shared: true });
    const own = await run('scene');
    for (const text of ['📍 密室', '蓝色微光', '石匣', '危险地板', '石板颤动']) expect(own).toContain(text);
    expect(await run('scene party')).toContain('📍 长廊');
    expect(await run('scene', 'p2')).not.toMatch(/蓝色微光|石匣/);
    expect(c.currentRoom).toBe('60');
  });

  it('首访成为主房仍不公开，分队转移后旧房可补共享，归队后全队开放', () => {
    const { c, adv, act } = setup();
    moveParty(c, adv, '68', false, ['卡厄斯', '队友']);
    expect(c.currentRoom).toBe('68');
    expect(sharedCampaign(c).currentRoom).toBe('60');
    expect(publicScene(c, adv, 'p1')).not.toContain('密室');
    moveParty(c, adv, '70', false, ['队长']);
    moveParty(c, adv, '60', false, ['卡厄斯', '队友']);
    expect(sharedCampaign(c).revealed).toEqual(['60']);
    act({ action: 'share', room: '68' });
    expect(sharedCampaign(c).revealed).toEqual(['60', '68']);
    moveParty(c, adv, '60', false, ['队长']);
    expect(sharedCampaign(c).revealed).toEqual(['60', '68', '70']);
    moveParty(c, adv, '70', false, ['队友']);
    expect(sharedCampaign(c).revealed).toContain('70');
  });

  it('旧档分队保守隐藏非主房，单独 NPC 不算；多绑定不乱猜，自有优先于受托', () => {
    const { c, adv, act } = setup();
    c.revealed.push('68');
    upsertCharacter(c, { name: '随从', kind: 'npc', room: '68' });
    expect(sharedCampaign(c)).toBe(c);
    const scout = c.characters[0]!;
    scout.room = '68';
    expect(sharedCampaign(c).revealed).not.toContain('68');
    act({ action: 'share', room: '68' });
    expect(sharedCampaign(c).revealed).toContain('68');
    scout.delegated = { mode: 'player', playerId: 'p2' };
    expect(viewerRoom(c, 'p2')).toBe('60');
    scout.delegated.playerId = 'p4';
    expect(viewerRoom(c, 'p4')).toBe('68');
    scout.delegated = { mode: 'dm' };
    expect(viewerRoom(c, 'p1')).toBe('68');
    expect(viewerRoom(c, 'p4')).toBe('60');
    expect(publicScene(c, adv, 'p1')).toContain('长廊：队长、队友');
    upsertCharacter(c, { name: '分身', playerId: 'p1', room: '60' });
    expect(publicScene(c, adv, 'p1')).toContain('不同房间');
    expect(c.currentRoom).toBe('60');
  });

  it('P0 旧档在分队移动前锁定未共享房间，战斗地图与切档回执不能绕过', async () => {
    const { c, adv, act, run } = setup();
    c.revealed.push('68');
    c.characters[0]!.room = '68';
    expect(await run('map battle 68')).toContain('找不到已知房间');
    moveParty(c, adv, '70', false, ['队长']);
    expect(c.currentRoom).toBe('70');
    const reply = await run('switch 1');
    expect(reply).toContain('分队尚未共享');
    expect(reply).not.toContain('未见的塔');
    moveParty(c, adv, '60', false, ['卡厄斯']);
    expect(sharedCampaign(c).revealed).toEqual(['60']);
    act({ action: 'share', room: '68' });
    expect(sharedCampaign(c).revealed).toEqual(['60', '68']);
  });

  it('map room [房名或编号] [grid] 核对真实裁剪尺寸，未共享、未探索或同名不发图', async () => {
    const { c, adv, act, run } = setup();
    const dir = mkdtempSync(join(tmpdir(), 'split-view-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    adv.dir = dir;
    await sharp({ create: { width: 260, height: 120, channels: 3, background: 'red' } }).png().toFile(join(dir, 'floor.png'));
    const send = vi.fn(async (_target: unknown, _path: string, _caption: string) => {});
    moveParty(c, adv, '68', false, ['卡厄斯']);
    expect(planFog(c, adv)?.shown).toEqual([[0, 0, 100, 120]]);
    expect(planFog(c, adv)?.pins).toBeUndefined();
    for (const cmd of ['map room', 'map room grid', 'map room 68', 'map room 密室 grid', 'map room 70']) {
      expect(await run(cmd, 'p1', send)).toContain('未探索或尚未共享');
    }
    expect(send).not.toHaveBeenCalled();
    act({ action: 'share', room: '68' });
    expect(planFog(c, adv)?.shown).toHaveLength(2);
    // 带对象面板会附加图框；单独验证普通房间图的真实裁剪宽度。
    delete adv.sites[0]!.rooms[1]!.board;
    for (const [cmd, sender, width] of [['map room grid', 'p1', 160], ['map room', 'p2', 100], ['map room 68 grid', 'p2', 160], ['map room 密室', 'p2', 160]] as const) {
      expect(await run(cmd, sender, send)).toEqual({ kind: 'noop' });
      const [, path, caption] = send.mock.calls.at(-1)!;
      expect((await sharp(path).metadata()).width).toBe(width);
      expect(caption.includes('网格')).toBe(cmd.endsWith('grid'));
    }
    adv.sites[0]!.rooms[0]!.name = '密室';
    expect(sceneView(c, adv, 'p2', '密室')).toContain('多个');
    expect(await run('map room 密室', 'p2', send)).toContain('多个');
    expect(send).toHaveBeenCalledTimes(4);
    expect(c.currentRoom).toBe('60');
  });

  it('分队斥候在私有房间倒地或暂离时，主队去别的房间不会清空未共享列表，进入该房才解除遮蔽', () => {
    const { c, adv } = setup();
    moveParty(c, adv, '68', false, ['卡厄斯']);
    expect(c.exploration?.privateRooms).toEqual(['68']);
    // 斥候在 68 阵亡（isOut），主队从 60 去了 70，68 仍应保持未共享。
    const scout = c.characters.find(ch => ch.name === '卡厄斯')!;
    scout.hp = 0;
    scout.conditions.push('死亡');
    moveParty(c, adv, '70', false, ['队长', '队友']);
    expect(c.exploration?.privateRooms).toEqual(['68']);
    expect(sharedCampaign(c).revealed).not.toContain('68');
    // 改为暂离（isAbsent）同样保持未共享，直到主队真正进入 68。
    scout.conditions = [];
    scout.hp = 10;
    scout.absent = true;
    moveParty(c, adv, '60', false, ['队长', '队友']);
    expect(c.exploration?.privateRooms).toEqual(['68']);
    moveParty(c, adv, '68', false, ['队长', '队友']);
    expect(c.exploration?.privateRooms).toEqual([]);
  });
});
