import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { dndCommand } from './dnd.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { CampaignStore, upsertCharacter } from '../dnd/campaign.ts';
import { AdventureLibrary } from '../dnd/adventure.ts';

function commandManager(dndService: DndService, dndButtons?: { openCheckIn: unknown }) {
  return createSessionManagerHarness({
    dndService, dndButtons: dndButtons && { ...dndButtons, resetSession: vi.fn() },
    sessionKey: (scope: string, id: string) => scope + ':' + id,
    sessionIdFor: () => 'test-chat', logger: { warn: vi.fn() },
  });
}

function setup(openCheckIn?: (...args: unknown[]) => Promise<boolean>) {
  const root = mkdtempSync(join(tmpdir(), 'dnd-cmd-'));
  const dndService = new DndService({ store: new CampaignStore(join(root, 'campaigns')), library: new AdventureLibrary(), mapDir: root });
  const dndButtons = openCheckIn === undefined ? undefined : { openCheckIn: vi.fn(openCheckIn) };
  const manager = commandManager(dndService, dndButtons);
  const cmd = dndCommand({ manager, config: {} } as never);
  const run = (raw: string, kind: 'group' | 'c2c' = 'group') => cmd.handler({
    message: { kind, groupOpenid: 'G1', senderId: 'U1', messageId: 'M1' },
    command: { raw },
  } as never);
  return { run, dndButtons };
}

describe('/dnd 子命令只认英文', () => {
  it('search / spells 可用，中文子命令不再认', async () => {
    const { run } = setup();
    expect(await run('search 火球术')).toContain('search=%E7%81%AB%E7%90%83%E6%9C%AF');
    expect(await run('spells 牧师')).toContain('牧师法表');
    expect(await run('查 火球术')).toContain('用法：');
    expect(await run('法表 牧师')).toContain('用法：');
    expect(await run('help')).not.toMatch(/\/dnd (查|法表|签到)/);
  });

  it('群里开团：开团文字交给签到消息一起发，命令本身不再回复', async () => {
    const { run, dndButtons } = setup(() => Promise.resolve(true));
    expect(await run('start sunken-bell')).toEqual({ kind: 'noop' });
    const [key, target, text, reset] = dndButtons!.openCheckIn.mock.calls[0]!;
    expect(key).toBe('group:G1');
    expect(target).toMatchObject({ scope: 'group', targetId: 'G1', msgId: 'M1' });
    expect(text).toContain('🎲 开团');
    expect(reset).toBe(true);
  });

  it('按钮发不出去时退回纯文字；私聊不发签到', async () => {
    const failing = setup(() => Promise.resolve(false));
    expect(await failing.run('start sunken-bell')).toContain('🎲 开团');
    const dm = setup(() => Promise.resolve(true));
    expect(await dm.run('start sunken-bell', 'c2c')).toContain('🎲 开团');
    expect(dm.dndButtons!.openCheckIn).not.toHaveBeenCalled();
  });

  it('new 用 blank 不带旧角色卡', async () => {
    const { run } = setup();
    expect(await run('new sunken-bell blank', 'c2c')).toContain('🎲 开团');
  });

  it('end 委派 SessionManager 原子停团并静默交接，不再发旧静态「已暂停」文字', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dnd-cmd-end-'));
    const dndService = new DndService({ store: new CampaignStore(join(root, 'campaigns')), library: new AdventureLibrary(), mapDir: root });
    let nextOutcome: unknown = { status: 'handed_off' };
    const endDndSession = vi.fn(async () => nextOutcome);
    const manager = Object.assign(commandManager(dndService), { endDndSession });
    const startDndSession = vi.spyOn(manager, 'startDndSession');
    const cmd = dndCommand({ manager, config: {} } as never);
    const run = (raw: string) => cmd.handler({
      message: { kind: 'group', groupOpenid: 'G1', senderId: 'U1', messageId: 'M1' },
      command: { raw },
    } as never);

    expect(await run('end 营地休整')).toEqual({ kind: 'noop' });
    expect(endDndSession).toHaveBeenCalledWith({
      scope: 'group',
      peerId: 'G1',
      senderId: 'U1',
      target: expect.objectContaining({ scope: 'group', targetId: 'G1', msgId: 'M1' }),
      summary: '营地休整',
    });

    nextOutcome = { status: 'busy' };
    expect(await run('end')).toContain('停团');
    nextOutcome = { status: 'busy', message: '⏳ 正在备团收尾，请稍候。' };
    expect(await run('end')).toBe('⏳ 正在备团收尾，请稍候。');

    nextOutcome = { status: 'inactive' };
    expect(await run('end')).toBe('现在没有进行中的团。');

    nextOutcome = { status: 'error', message: '摘要过长，未保存' };
    expect(await run('end 很长')).toBe('摘要过长，未保存');

    expect(await run('start sunken-bell')).toContain('开团');
    expect(startDndSession).toHaveBeenCalledWith(expect.objectContaining({ scope: 'group', peerId: 'G1' }));
  });

  it('重复 /dnd start 同模组已开团时幂等提示，不重发签到也不清暂离/托管', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dnd-cmd-idem-'));
    const dndService = new DndService({ store: new CampaignStore(join(root, 'campaigns')), library: new AdventureLibrary(), mapDir: root });
    const openCheckIn = vi.fn(() => Promise.resolve(true));
    const manager = commandManager(dndService, { openCheckIn });
    const cmd = dndCommand({ manager, config: {} } as never);
    const run = (raw: string) => cmd.handler({
      message: { kind: 'group', groupOpenid: 'G1', senderId: 'U1', messageId: 'M1' },
      command: { raw },
    } as never);

    expect(await run('start sunken-bell')).toEqual({ kind: 'noop' });
    expect(openCheckIn).toHaveBeenCalledTimes(1);

    const key = 'group:G1';
    dndService.store.update(key, (c) => {
      upsertCharacter(c, { name: '卡厄斯', kind: 'pc', player: '小卡', playerId: 'U1', maxHp: 30 });
      c.characters[0]!.absent = true;
      c.characters[0]!.delegated = { mode: 'dm', since: Date.now() };
    });
    const beforeStartedAt = dndService.store.load(key)!.sessionStartedAt;

    const repeated = await run('start sunken-bell');
    expect(repeated).toContain('当前团已在进行中');
    expect(repeated).toContain('/dnd checkin');
    expect(repeated).toContain('/dnd new');
    expect(openCheckIn).toHaveBeenCalledTimes(1);
    const after = dndService.store.load(key)!;
    expect(after.characters[0]!.absent).toBe(true);
    expect(after.characters[0]!.delegated?.mode).toBe('dm');
    expect(after.sessionStartedAt).toBe(beforeStartedAt);
  });

  it('start/new/switch 优先经由 SessionManager 统一编排入口执行并正确透传忙碌/错误提示', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dnd-cmd-unified-'));
    const dndService = new DndService({ store: new CampaignStore(join(root, 'campaigns')), library: new AdventureLibrary(), mapDir: root });
    const startDndSession = vi.fn(async () => ({ status: 'busy' as const, message: '⏳ 正在停团备团，请稍后再试开团。' }));
    const switchDndSession = vi.fn(async () => ({ status: 'busy' as const, message: '⏳ 正在停团备团，请稍后再试切换团档。' }));
    const manager = {
      dndService,
      sessionKey: (s: string, id: string) => `${s}:${id}`,
      startDndSession,
      switchDndSession,
    };
    const cmd = dndCommand({ manager, config: {} } as never);
    const run = (raw: string) => cmd.handler({
      message: { kind: 'group', groupOpenid: 'G1', senderId: 'U1', messageId: 'M1' },
      command: { raw },
    } as never);

    expect(await run('start sunken-bell 5r')).toBe('⏳ 正在停团备团，请稍后再试开团。');
    expect(startDndSession).toHaveBeenCalledWith({
      scope: 'group',
      peerId: 'G1',
      adventureId: 'sunken-bell',
      fresh: false,
      keepParty: true,
      ruleset: '5r',
    });

    expect(await run('new sunken-bell blank')).toBe('⏳ 正在停团备团，请稍后再试开团。');
    expect(startDndSession).toHaveBeenLastCalledWith({
      scope: 'group',
      peerId: 'G1',
      adventureId: 'sunken-bell',
      fresh: true,
      keepParty: false,
    });

    expect(await run('switch 1')).toBe('⏳ 正在停团备团，请稍后再试切换团档。');
    expect(switchDndSession).toHaveBeenCalledWith({
      scope: 'group',
      peerId: 'G1',
      target: '1',
    });
  });
});

describe('/dnd map 和 DM 发的是同一张图', () => {
  const hasSharp = async (): Promise<boolean> => import('sharp').then(() => true, () => false);

  it('能发图就发图，图下附一段说明', async () => {
    if (!(await hasSharp())) return;
    const { run, service } = setupWithService();
    await run('start sunken-bell');
    const sendImage = vi.fn(() => Promise.resolve());
    service.sendImage = sendImage;
    expect(await run('map')).toEqual({ kind: 'noop' });
    const [target, path, caption] = sendImage.mock.calls[0]! as unknown as [unknown, string, string];
    expect(target).toMatchObject({ scope: 'group', targetId: 'G1', msgId: 'M1' });
    expect(path).toMatch(/\.(png|jpg)$/);
    expect(caption).toContain('📍');
  });

  it('没接上发图时退回文字地图；没开战要战斗图就说还没有场地图', async () => {
    const { run, service } = setupWithService();
    await run('start sunken-bell');
    expect(await run('map')).toContain('🗺️');
    service.sendImage = vi.fn(() => Promise.resolve());
    if (await hasSharp()) expect(await run('map battle')).toContain('还没有场地图');
  });

  it('战斗中已有 sharp 时 /dnd map 始终走战斗图：分房间优先主战场、空地战出图、无摆位或发图失败绝不退回探索文字图', async () => {
    if (!(await hasSharp())) return;
    const warn = vi.fn();
    const { run, service } = setupWithService({ warn });
    const key = 'group:G1';
    await run('start sunken-bell');
    const main = service.active(key)!.campaign.currentRoom;
    const sendImage = vi.fn(() => Promise.resolve());
    service.sendImage = sendImage;

    // 1. 刚进先攻、既无 terrain 也无摆位：提示等待 DM 摆位，绝不退回探索文字图（🗺️）
    service.store.update(key, (c) => {
      upsertCharacter(c, { name: '奇塔露', kind: 'pc', room: 'nave', maxHp: 24 });
      upsertCharacter(c, { name: '卡厄斯', kind: 'pc', room: main, maxHp: 30 });
      upsertCharacter(c, { name: '巨鼠1', kind: 'monster', room: main, maxHp: 12 });
      c.revealed.push('nave');
      c.initiative = {
        round: 1,
        turn: 0,
        order: [{ name: '奇塔露', init: 20 }, { name: '卡厄斯', init: 15 }, { name: '巨鼠1', init: 10 }],
      };
    });
    const noCanvas = await run('map');
    expect(noCanvas).toContain('还没有场地图');
    expect(noCanvas).not.toContain('🗺️');
    expect(sendImage).not.toHaveBeenCalled();

    // 2. 空地战（只摆位未设 terrain）：有 sharp 直接出战斗图
    service.store.update(key, (c) => {
      c.initiative!.positions = {
        奇塔露: { x: 2, y: 2, room: 'nave' },
        卡厄斯: { x: 1, y: 1, room: main },
        巨鼠1: { x: 3, y: 1, room: main },
      };
    });
    expect(await run('map')).toEqual({ kind: 'noop' });
    const [, openPath, openCaption] = sendImage.mock.calls[0]! as unknown as [unknown, string, string];
    expect(openPath).toMatch(/\.jpg$/);
    expect(openCaption).toContain('🔴');
    expect(openCaption).not.toContain('📍');

    // 3. 分房间战斗（当前行动者奇塔露在无场地图旁室 nave，主战场 main 有场地图）：自动发主战场战斗图
    service.store.update(key, (c) => {
      c.battlemaps = { [main]: { width: 6, height: 6, areas: [{ kind: 'object', x: 2, y: 2, name: '石台' }] } };
    });
    expect(await run('map')).toEqual({ kind: 'noop' });
    const [, splitPath, splitCaption] = sendImage.mock.calls[1]! as unknown as [unknown, string, string];
    expect(splitPath).toMatch(/\.jpg$/);
    expect(splitCaption).toContain('石台');
    expect(splitCaption).toContain('卡厄斯');
    expect(splitCaption).not.toContain('📍');

    // 4. 指定房间可查看旁室空地战站位；指定 explore 仍可看探索图
    expect(await run('map nave')).toEqual({ kind: 'noop' });
    const [, sidePath, sideCaption] = sendImage.mock.calls[2]! as unknown as [unknown, string, string];
    expect(sidePath).toMatch(/\.jpg$/);
    expect(sideCaption).toContain('奇塔露');
    expect(sideCaption).not.toContain('石台');

    expect(await run('map explore')).toEqual({ kind: 'noop' });
    const [, , exploreCaption] = sendImage.mock.calls[3]! as unknown as [unknown, string, string];
    expect(exploreCaption).toContain('📍');

    // 5. 发图异常时记录告警并返回发图失败提示，绝不退回探索文字图或误报未摆位
    sendImage.mockRejectedValueOnce(new Error('upload timeout'));
    const failed = await run('map');
    expect(failed).toContain('战斗地图发送失败');
    expect(failed).toContain('upload timeout');
    expect(failed).not.toContain('🗺️');
    expect(failed).not.toContain('等 DM 摆好位');
    expect(warn).toHaveBeenCalled();
  });
  it('checkpoint / undo 支持命名检查点保存、列表脱敏与一键回退（停团同样可用）', async () => {
    const { run, service } = setupWithService();
    const key = 'group:G1';
    await run('start sunken-bell');
    service.store.update(key, (c) => {
      c.currentRoom = 'nave';
      c.revealed.push('nave');
    }, 'dnd_move room=nave secret_dc=18');

    const savedCp = await run('checkpoint 谈判前');
    expect(savedCp).toContain('cp-1「谈判前」');

    service.store.update(key, (c) => {
      c.currentRoom = 'ossuary';
      c.revealed.push('ossuary');
    }, 'dnd_check character=甲 dc=17 #R9');

    const listed = await run('undo list');
    expect(listed).toContain('cp-1「谈判前」');
    expect(listed).toContain('检定/掷骰 (#R9)');
    // 不向玩家群聊泄露 DC 等工具内部参数
    expect(listed).not.toContain('dc=17');
    expect(listed).not.toContain('secret_dc=18');

    // 停团状态下也能按检查点回退，且保持停团状态不变
    service.stop(key);
    const restored = await run('undo cp-1');
    expect(restored).toContain('已回退到检查点 cp-1「谈判前」');
    const after = service.store.load(key)!;
    expect(after.currentRoom).toBe('nave');
    expect(after.active).toBe(false);

    // 误回退可再 /dnd undo 1 回到回退前状态
    const reverted = await run('undo 1');
    expect(reverted).toContain('已回退最近 1 步');
    expect(service.store.load(key)!.currentRoom).toBe('ossuary');
    expect(service.store.load(key)!.active).toBe(false);
  });

  it('/dnd delegate 统一自助托管入口：查看、本人设为 DM/队友托管、同步待结算窗口、拦截陌生人并允许管理员代管', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dnd-cmd-del-'));
    const service = new DndService({ store: new CampaignStore(join(root, 'campaigns')), library: new AdventureLibrary(), mapDir: root });
    const manager = commandManager(service);
    const cmd = dndCommand({ manager, config: { ownerOpenid: 'ADMIN' } } as never);
    const runAs = (senderId: string, raw: string) => cmd.handler({
      message: { kind: 'group', groupOpenid: 'G1', senderId, messageId: 'M1' },
      command: { raw },
    } as never);
    const key = 'group:G1';

    await runAs('U1', 'start sunken-bell');
    service.store.update(key, (c) => {
      upsertCharacter(c, { name: '卡厄斯', kind: 'pc', player: '小卡', playerId: 'U1', maxHp: 30 });
      upsertCharacter(c, { name: 'Kriv', kind: 'pc', player: '小龙', playerId: 'U2', maxHp: 24 });
      c.initiative = {
        round: 1,
        turn: 0,
        order: [{ name: '卡厄斯', init: 18 }, { name: 'Kriv', init: 12 }],
        pending: {
          kind: 'attack', seq: 1, at: Date.now(), attacker: '狼', target: '卡厄斯',
          natural: 14, rollDetail: 'd20=14+4=18', total: 18, ac: 16, crit: false,
          attackMod: 0, acMod: 0, damageMod: 0,
          reactors: [{ character: '卡厄斯', reaction: '护盾术' }],
          declined: [], claimed: [], used: [],
        },
      };
    });

    // 列表查看
    const list1 = await runAs('U1', 'delegate');
    expect(list1).toContain('卡厄斯〈小卡〉：本人控制');

    // 本人不写角色名默认修改自己 PC，并立即同步打开中的反应窗口 dmManaged
    const toDm = await runAs('U1', 'delegate dm');
    expect(toDm).toContain('[DM托管]');
    expect(service.active(key)!.campaign.initiative!.pending!.reactors[0]!.dmManaged).toBe(true);

    // 支持按玩家昵称托管给队友
    const toPeer = await runAs('U1', 'delegate 小龙');
    expect(toPeer).toContain('[托管→小龙]');
    expect(service.active(key)!.campaign.initiative!.pending!.reactors[0]!.dmManaged).toBeUndefined();

    // 陌生人 U3 无权改他人托管；管理员 ADMIN 可以代改
    expect(await runAs('U3', 'delegate 卡厄斯 dm')).toContain('只有「卡厄斯」的绑定玩家本人');
    const byAdmin = await runAs('ADMIN', 'delegate 卡厄斯 dm');
    expect(byAdmin).toContain('[DM托管]');

    // 本人随时解除托管
    const released = await runAs('U1', 'delegate none');
    expect(released).toContain('已解除托管');
    expect(service.active(key)!.campaign.characters.find((x) => x.name === '卡厄斯')!.delegated).toBeUndefined();
  });

  it('/dnd switch 列出并来回切换团档，完整隔离各自的规则版本、回退栈与检查点，且拦截进行中切换', async () => {
    const { run, service } = setupWithService();
    const key = 'group:G1';

    // 1) 主团（5e）：建卡、产生一次回退快照和手动检查点
    await run('start sunken-bell 5e');
    service.store.update(key, (c) => {
      upsertCharacter(c, { name: '恩佐', kind: 'pc', player: '薯条', playerId: 'U1', maxHp: 60, ac: 16 });
    }, 'dnd_character 建卡恩佐');
    service.store.saveCheckpoint(key, '5e主线里程碑');
    expect(service.store.snapshots(key).length).toBeGreaterThan(0);
    expect(service.store.checkpoints(key).some((cp) => cp.name === '5e主线里程碑')).toBe(true);

    // 2) 新开 5R 测试团：旧团连同回退栈和检查点一并归档，新团干净不串
    await run('new sunken-bell blank 5r');
    expect(service.store.load(key)?.ruleset).toBe('5r');
    expect(service.store.snapshots(key)).toHaveLength(0);
    expect(service.store.checkpoints(key)).toHaveLength(0);
    service.store.update(key, (c) => {
      upsertCharacter(c, { name: '晓', kind: 'pc', player: 'kisoon', playerId: 'U4', maxHp: 30, ac: 15 });
    }, 'dnd_character 建卡晓');
    service.store.saveCheckpoint(key, '5r测试起点');

    // 3) 列表可见当前 5R 与归档 5e；进行中严禁直接 switch
    const listActive = await run('switch');
    expect(listActive).toContain('当前：');
    expect(listActive).toContain('5R（2024）');
    expect(listActive).toContain('晓');
    expect(listActive).toContain('1.');
    expect(listActive).toContain('5e（2014）');
    expect(listActive).toContain('恩佐');
    expect(await run('switch 1')).toContain('先发送 /dnd end 暂停');

    // 4) 停团后 /dnd switch 1 切回 5e 主团，原角色、回退栈与检查点完整恢复且处于停团待命态
    service.stop(key);
    const switchedTo5e = await run('switch 1');
    expect(switchedTo5e).toContain('原团档已归档');
    expect(switchedTo5e).toContain('已切换团档');
    expect(switchedTo5e).toContain('5e（2014）');
    expect(switchedTo5e).toContain('恩佐');
    const restored5e = service.store.load(key)!;
    expect(restored5e.active).toBe(false);
    expect(restored5e.ruleset).toBe('5e');
    expect(restored5e.characters.map((c) => c.name)).toContain('恩佐');
    expect(restored5e.characters.map((c) => c.name)).not.toContain('晓');
    expect(service.store.checkpoints(key).some((cp) => cp.name === '5e主线里程碑')).toBe(true);
    expect(service.store.checkpoints(key).some((cp) => cp.name === '5r测试起点')).toBe(false);
    expect(service.store.snapshots(key).some((s) => s.label.includes('恩佐'))).toBe(true);

    // 5) 再切回刚刚归档的 5R 测试团（编号 1），5R 检查点与角色「晓」完好回来
    const switchedBack5r = await run('switch 1');
    expect(switchedBack5r).toContain('5R（2024）');
    expect(switchedBack5r).toContain('晓');
    const restored5r = service.store.load(key)!;
    expect(restored5r.active).toBe(false);
    expect(restored5r.ruleset).toBe('5r');
    expect(service.store.checkpoints(key).some((cp) => cp.name === '5r测试起点')).toBe(true);
    expect(service.store.checkpoints(key).some((cp) => cp.name === '5e主线里程碑')).toBe(false);
  });

  it('/dnd switch 兼容无配套 history 的历史裸归档且跳过损坏归档文件不破坏主档', async () => {
    const { run, service } = setupWithService();
    const key = 'group:G1';

    await run('start sunken-bell 5r');
    service.store.update(key, (c) => {
      upsertCharacter(c, { name: '晓', kind: 'pc', player: 'kisoon', playerId: 'U4', maxHp: 30, ac: 15 });
    }, 'dnd_character 建卡晓');
    service.store.saveCheckpoint(key, '当前档检查点');
    service.stop(key);

    // 人工塞入一个历史裸归档（无配套 history/checkpoints）和一个损坏归档
    const legacy = structuredClone(service.store.load(key)!);
    legacy.ruleset = '5e';
    const oldParty = [{ name: '旧英雄', kind: 'pc', maxHp: 40, hp: 40, ac: 15, str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10, conditions: [] }];
    writeFileSync(join(service.store.root, 'group_G1.1700000000000.json'), JSON.stringify({ ...legacy, characters: oldParty }), 'utf8');
    writeFileSync(join(service.store.root, 'group_G1.1799999999999.json'), '{not-valid-json', 'utf8');

    const listed = await run('switch');
    expect(listed).toContain('旧英雄');
    expect(listed).not.toContain('1799999999999');

    const res = await run('switch 1700000000000');
    expect(res).toContain('旧英雄');
    expect(service.store.load(key)?.characters[0]?.name).toBe('旧英雄');
    // 裸归档切回后不会把上一个档的 checkpoint 误留下来
    expect(service.store.checkpoints(key)).toHaveLength(0);
    // 而原 5R 档及其检查点仍完好归档，可再次切回
    await run('switch 1');
    expect(service.store.checkpoints(key).some((cp) => cp.name === '当前档检查点')).toBe(true);
  });
});

function setupWithService(logger?: { warn: ReturnType<typeof vi.fn> }) {
  const root = mkdtempSync(join(tmpdir(), 'dnd-cmd-'));
  const service = new DndService({ store: new CampaignStore(join(root, 'campaigns')), library: new AdventureLibrary(), mapDir: root });
  const manager = commandManager(service);
  const cmd = dndCommand({ manager, config: {}, ...(logger !== undefined ? { logger } : {}) } as never);
  const run = (raw: string) => cmd.handler({
    message: { kind: 'group', groupOpenid: 'G1', senderId: 'U1', messageId: 'M1' },
    command: { raw },
  } as never);
  return { run, service };
}
