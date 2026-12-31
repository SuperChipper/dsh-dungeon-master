import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import sharp from 'sharp';
import { dndCommand } from '../commands/dnd.ts';
import { AdventureLibrary, validateAdventure } from './adventure.ts';
import { CampaignStore, createCampaign, upsertCharacter } from './campaign.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { registerDndTools } from '../plugins/dnd/dnd-tools.ts';
import { planFog } from './book-map.ts';

const book = () => ({
  id: 'demo', name: '探索测试', start: 'hall', flags: [{ id: 'sealed' }, { id: 'lamp' }],
  handouts: [
    { id: 'panel', title: '面板', room: 'inside', auto: true, image: 'a.png', variants: [{ flag: 'lamp', image: 'b.png' }] },
    { id: 'later', title: '未公开信件', trigger: 'read', auto: true, image: 'b.png' },
    { id: 'guide', title: '向导画像', npc: 'guide', auto: true, image: 'b.png' },
  ],
  npcs: [{ id: 'guide', name: '导游', role: '领路人', home: { room: 'hall' }, knows: [], attitude: 'friendly' }],
  sites: [{ id: 'castle', name: '城堡', entry: 'hall', maps: [{ image: 'a.png', rooms: { hall: [[0,0,100,80],[0,80,100,80]], inside: [100,0,100,100] } }], rooms: [
    { id: 'hall', name: '廊', x: 0, y: 0, w: 3, h: 2, playerView: '', dmNotes: '暗号',
      points: [{ id: 'east', label: '东帷幕', x: 45, y: 148 }, { id: 'gate', label: '闸门落下', x: 75, y: 32, markerFlag: 'sealed' }],
      exits: [{ to: 'inside', label: '向前', requires: { not: 'sealed' } }, { to: 'secret', label: '暗门', hidden: true }],
      triggers: [{ id: 'read', when: '读信', then: '读完' }] },
    { id: 'secret', name: '隐秘房间', x: 5, y: 0, w: 1, h: 1, playerView: '', dmNotes: '', exits: [] },
    { id: 'inside', name: '机房', x: 3, y: 0, w: 2, h: 2, playerView: '', dmNotes: '暗号', exits: [],
      triggers: [{ id: 'close', when: '关闭', then: '不可复述的裁定', set: ['sealed'] }],
      mechanism: { remoteFrom: ['hall'], indicators: [{ when: 'lamp', text: '灯亮' }], actions: [
        { id: 'press', label: '按键', outcomes: [{ requires: 'sealed', feedback: '无变化' }, { trigger: 'close', feedback: '锁住了' }] },
        { id: 'turn', label: '转动', outcomes: [{ set: ['lamp'], feedback: '灯亮' }] },
      ] } },
  ] }],
});

async function setup(data = book()) {
  const root = mkdtempSync(join(tmpdir(), 'scene-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const dir = join(root, 'books', 'demo');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'adventure.json'), JSON.stringify(data));
  for (const [name, background] of [['a', 'red'], ['b', 'blue']]) {
    await sharp({ create: { width: 200, height: 160, channels: 3, background } }).png().toFile(join(dir, name + '.png'));
  }
  const library = new AdventureLibrary({ adventures: join(root, 'books') });
  const store = new CampaignStore(join(root, 'store'));
  const service = new DndService({ store, library, mapDir: join(root, 'maps') });
  const key = 'group:G';
  const adv = library.get('demo')!;
  const c = createCampaign(key, adv);
  c.begun = true;
  upsertCharacter(c, { name: '法师', playerId: 'U1', ac: 12, maxHp: 14 });
  store.save(c);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const manager = { dndService: service, sessionKey: () => key, findByAgent: () => ({ sessionKey: key }) };
  const sender = vi.fn(async (_record: unknown, _path: string, _caption?: string) => {});
  service.sendImage = sender;
  type Tool = { name: string; execute(input: unknown, exec: { agent: object }): Promise<{ text: string }> };
  const defs = new Map<string, Tool>();
  registerDndTools({ get: () => ({ register: (t: Tool) => defs.set(t.name, t) }) } as never,
    { service, manager: manager as never, logger: logger as never, sendImage: sender });
  const cmd = dndCommand({ manager, config: {} } as never);
  const run = (raw: string) => cmd.handler({ message: { kind: 'group', groupOpenid: 'G', senderId: 'U1', messageId: 'M' }, command: { raw } } as never);
  const call = async (name: string, args: object) => (await defs.get(name)!.execute(args, { agent: {} })).text;
  const scene = (control: string) => call('dnd_scene', { action: 'operate', actor: '猫头鹰', room: 'inside', control });
  const move = (room: string) => call('dnd_move', { room });
  return { call, scene, move, run, sender, adv, service, key, state: () => store.load(key)!, undo: () => store.undo(key, 1) };
}

describe('探索工具和玩家命令共用真实临时团档', () => {
  it('封门前后：反向连通、远程操作、公开实验和一步回退', async () => {
    const t = await setup();
    expect(await t.run('scene')).not.toMatch(/隐秘|机房|暗号|sealed|未公开|锁住/);
    await expect(t.scene('press')).rejects.toThrow(/已探索/);
    await t.move('inside');
    await t.move('hall');
    await t.scene('press');
    expect(t.state().flags).toContain('sealed');
    const text = await t.run('scene');
    expect(text).toContain('猫头鹰 · 按键 → 锁住了');
    expect(text).toContain('过不去');
    expect(text).not.toMatch(/不可复述|sealed|暗门|未公开/);
    expect(planFog(t.state(), t.adv)?.labels[0]?.label).toBe('闸门落下');
    await expect(t.move('inside')).rejects.toThrow(/过不去/);
    await t.scene('press');
    expect(await t.run('scene')).toContain('无变化');
    t.undo(); t.undo();
    expect(t.state().flags).not.toContain('sealed');
    expect(await t.run('scene')).not.toContain('无变化');
    await t.move('inside');
    expect(t.sender).toHaveBeenCalledTimes(1);
  });

  it('自动出示只有投递成功才记账；新版本失败不泄漏给重发指令', async () => {
    const t = await setup();
    await expect(t.call('dnd_handout', { action: 'show', id: 'panel' })).rejects.toThrow();
    t.sender.mockRejectedValueOnce(new Error('offline'));
    expect(await t.move('inside')).toContain('勿重跑');
    expect(t.state().currentRoom).toBe('inside');
    expect(await t.run('handouts')).toContain('暂无');
    expect(await t.run('handout panel')).toContain('没有对应');
    await t.call('dnd_handout', { action: 'show', id: 'panel' });
    expect(await t.run('handouts')).toBe('已出示讲义（/dnd handout 序号）\n1. 面板');
    t.sender.mockRejectedValueOnce(new Error('offline'));
    await t.scene('turn');
    expect(t.state().flags).toContain('lamp');
    await t.run('map puzzle');
    const pixel = async () => [...(await sharp(t.sender.mock.calls.at(-1)![1]).raw().toBuffer()).subarray(0, 3)];
    expect(await pixel()).toEqual([255, 0, 0]);
    await t.call('dnd_handout', { action: 'show', id: 'panel' });
    await t.run('handout 1');
    expect(await pixel()).toEqual([0, 0, 255]);
    t.undo();
    expect(t.state().flags).not.toContain('lamp');
    expect(t.state().shownHandouts).toEqual([{ id: 'panel' }]);
  });

  it('查询 NPC 只提示 DM，见面或事件触发后才自动发放', async () => {
    const t = await setup();
    expect(await t.call('dnd_lookup', { kind: 'npc', id: 'guide' })).toContain('关联玩家讲义');
    expect(t.sender).not.toHaveBeenCalled();
    await t.call('dnd_story', { action: 'npc', id: 'guide', met: true });
    await t.call('dnd_story', { action: 'trigger', id: 'read' });
    expect(t.sender).toHaveBeenCalledTimes(2);
    expect(t.state().shownHandouts?.map(x => x.id)).toEqual(['guide', 'later']);
  });

  it('分队进房和触发事件只提醒 DM，不公开发图；归队旧档可补发', async () => {
    const t = await setup();
    t.service.store.update(t.key, c => upsertCharacter(c, { name: '斥候', playerId: 'U2', maxHp: 14, ac: 15 }));
    expect(await t.call('dnd_move', { room: 'inside', who: ['斥候'], dm_override: true })).toContain('分队时不自动发群');
    expect(await t.call('dnd_story', { action: 'trigger', id: 'read' })).toContain('分队时不自动发群');
    expect(t.sender).not.toHaveBeenCalled();
    expect(await t.run('handouts')).toContain('暂无');
    await t.call('dnd_move', { room: 'inside', who: ['法师'], dm_override: true });
    expect(t.sender).toHaveBeenCalledTimes(1);
  });

  it('多矩形定位，地标标记与实验，玩家房间网格图，换房清焦点', async () => {
    const t = await setup();
    await t.call('dnd_scene', { action: 'focus', point: 'east' });
    await t.call('dnd_scene', { action: 'mark', point: 'east', text: '已检查' });
    await t.call('dnd_scene', { action: 'note', label: '魔宠', text: '在门边' });
    await t.call('dnd_scene', { action: 'record', label: '放金币', actor: '法师', text: '没动静' });
    expect(await t.run('scene')).toMatch(/东帷幕[\s\S]*魔宠：在门边[\s\S]*放金币 → 没动静/);
    expect(planFog(t.state(), t.adv)?.markers[0]).toMatchObject({ x: 45, y: 148 });
    expect(await t.run('map room grid')).toEqual({ kind: 'noop' });
    expect(t.sender.mock.calls[0]?.[2]).toContain('东帷幕');
    await t.move('inside');
    expect(t.state().exploration?.focus).toBeUndefined();
  });

  it('dnd_map view=room/puzzle 支持可选 caption，省略时回退默认说明', async () => {
    const t = await setup();
    await t.move('inside');
    t.sender.mockClear();
    await t.call('dnd_map', { view: 'room', caption: '自定义房间图说明' });
    expect(t.sender.mock.calls.at(-1)?.[2]).toBe('自定义房间图说明');
    await t.call('dnd_map', { view: 'puzzle', caption: '自定义谜题图说明' });
    expect(t.sender.mock.calls.at(-1)?.[2]).toBe('自定义谜题图说明');
    await t.call('dnd_map', { view: 'room' });
    expect(t.sender.mock.calls.at(-1)?.[2]).toContain('机房');
  });

  it('拒绝悬空控制和隐藏标记引用', () => {
    const bad = book();
    bad.sites[0]!.rooms[2]!.mechanism!.actions[0]!.outcomes[1]!.trigger = 'wrong';
    expect(() => validateAdventure(bad)).toThrow(/触发器/);
    const other = book();
    other.sites[0]!.rooms[0]!.points![1]!.markerFlag = 'unknown';
    expect(() => validateAdventure(other)).toThrow(/unknown/);
  });
});

function devices() {
  const data = book();
  data.handouts = [];
  const inside = data.sites[0]!.rooms[2]!;
  const guard = { name: '守卫', count: 2, hp: 3, ac: 10, initBonus: 0, attackBonus: 1, damage: '1d4' };
  Object.assign(inside, {
    mechanism: undefined,
    points: [{ id: 'left', x: 123, y: 34, label: '左柜' }, { id: 'right', x: 160, y: 67, label: '右柜' }],
    triggers: [
      { id: 'one', when: '打开左柜', then: '私密原文', spawn: [guard] },
      { id: 'two', when: '打开右柜', then: '私密原文', spawn: [{ ...guard, count: 1 }] },
      { id: 'finish', when: '全灭', then: '完成', set: ['lamp'] },
    ],
    board: {
      auto: true, title: '大厅', objects: [{ point: 'left', encounter: 'one' }, { point: 'right', encounter: 'two' }],
      counter: { label: '水晶', finish: 'finish', flag: 'lamp', opened: '通行', closed: '未通' },
    },
  });
  return data;
}

describe('场景事件：实际工具、真实地图文件、假 QQ 发送器', () => {
  it('首次进房发一张；重访、开柜、部分击杀、撤退不刷图，战后推进与完成可整体回退', async () => {
    const t = await setup(devices());
    const trigger = (id: string) => t.call('dnd_story', { action: 'trigger', id });
    const fight = (action: string) => t.call('dnd_initiative', { action });
    await t.move('inside');
    expect(t.sender).toHaveBeenCalledTimes(1);
    expect(await t.run('scene')).toContain('水晶 0/2');
    await t.move('hall'); await t.move('inside');
    await trigger('one');
    expect(await t.run('scene')).toContain('处理中');
    expect(await t.run('scene')).not.toMatch(/私密原文|守卫/);
    await expect(trigger('two')).rejects.toThrow(/尚未解决/);
    await expect(trigger('finish')).rejects.toThrow(/自动结算/);
    await fight('start');
    const down = (who: string) => t.service.store.update(t.key, c => {
      const m = c.characters.find(ch => ch.name === who)!;
      m.hp = 0; m.conditions.push('死亡');
    });
    down('守卫1');
    await fight('end');
    expect(t.sender).toHaveBeenCalledTimes(1);
    expect(await t.run('scene')).toContain('水晶 0/2');
    await fight('start'); down('守卫2'); await fight('end');
    expect(await t.run('scene')).toContain('水晶 1/2');
    expect(t.sender).toHaveBeenCalledTimes(2);
    await trigger('two');
    await expect(t.call('dnd_story', { action: 'resolve', id: 'two' })).rejects.toThrow(/defeated/);
    await t.call('dnd_story', { action: 'resolve', id: 'two', defeated: true });
    expect(await t.run('scene')).toContain('水晶 2/2 · 通行');
    expect(t.state().flags).toContain('lamp');
    expect(t.sender).toHaveBeenCalledTimes(3);
    t.undo();
    expect(await t.run('scene')).toContain('水晶 1/2 · 未通');
    expect(t.state().flags).not.toContain('lamp');
    expect(t.state().characters.find(ch => ch.name === '守卫')?.hp).toBe(3);
  });

  it('已开柜的旧档不推定击杀；已有最终标志则恢复终态，不重复刷怪', async () => {
    const t = await setup(devices());
    await t.move('inside');
    t.service.store.update(t.key, c => { c.firedTriggers.push('one'); });
    expect(await t.run('scene')).toContain('待核对');
    t.service.store.update(t.key, c => { c.flags.push('lamp'); });
    expect(await t.run('scene')).toContain('水晶 2/2');
    await expect(t.call('dnd_story', { action: 'trigger', id: 'two' })).rejects.toThrow(/已完成/);
    await t.call('dnd_story', { action: 'flag', id: 'lamp', on: false });
    expect(await t.run('scene')).toContain('水晶 0/2');
    await t.call('dnd_story', { action: 'trigger', id: 'one' });
    expect(t.state().deviceEncounters?.[0]?.pending).toEqual([0, 1]);
  });

  it('演练战斗不推进机关；拒绝直接开闸，恢复后可正常继续', async () => {
    const t = await setup(devices());
    await t.move('inside');
    await expect(t.call('dnd_story', { action: 'flag', id: 'lamp' })).rejects.toThrow(/自动设置/);
    await t.call('dnd_story', { action: 'trigger', id: 'one' });
    await t.call('dnd_initiative', { action: 'start', rehearsal: true });
    await t.call('dnd_apply', { targets: [{ name: '守卫1', damage: 40 }, { name: '守卫2', damage: 40 }], dm_override: true });
    await t.call('dnd_initiative', { action: 'end' });
    expect(t.state().deviceEncounters?.[0]?.pending).toEqual([0, 1]);
    expect(t.sender).toHaveBeenCalledTimes(1);
    await t.call('dnd_story', { action: 'resolve', id: 'one', defeated: true });
    expect(await t.run('scene')).toContain('水晶 1/2');
  });

  it('失踪及在别处死亡不计数；失败不反复重发或重跑结算', async () => {
    const t = await setup(devices());
    t.sender.mockRejectedValueOnce(new Error('offline'));
    expect(await t.move('inside')).toContain('未确认送达');
    expect(t.state().shownBoards).toBeUndefined();
    await t.call('dnd_story', { action: 'trigger', id: 'one' });
    expect(t.sender).toHaveBeenCalledTimes(1);
    t.service.store.update(t.key, c => {
      c.characters = c.characters.filter(ch => ch.name !== '守卫1');
      const m = c.characters.find(ch => ch.name === '守卫2')!;
      m.room = 'hall'; m.conditions.push('死亡');
    });
    await t.call('dnd_scene', { action: 'note', label: '队伍', text: '原地待命' });
    expect(await t.run('scene')).toContain('水晶 0/2');
    await expect(t.call('dnd_story', { action: 'resolve', id: 'one', defeated: true })).rejects.toThrow(/不全/);
  });

  it('绑定非法事件或越出玩家地图的对象无法载入', () => {
    const bad = devices();
    bad.sites[0]!.rooms[2]!.points![0]!.x = 5;
    expect(() => validateAdventure(bad)).toThrow(/地标/);
    const missing = devices();
    missing.sites[0]!.rooms[2]!.triggers = [];
    expect(() => validateAdventure(missing)).toThrow(/遭遇/);
  });
});
