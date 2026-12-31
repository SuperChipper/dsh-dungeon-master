/**
 * 11-08 黑蜘蛛那一仗暴露的几处：突袭要逐个点结束回合、火球凭眼睛摆、srd 怪没武器打不出「咬」、
 * 停团兜底摘要只剩一串短休日志。
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AdventureLibrary, adventureFromDungeon } from './adventure.ts';
import {
  type Campaign,
  CampaignStore,
  addSummary,
  createCampaign,
  ensureSessionSummary,
  nextTurn,
  reactionBlocked,
  resolveFightRoom,
  skipSurprised,
  startInitiative,
  summarizeCombat,
  upsertCharacter,
} from './campaign.ts';
import { areaReport, setBattleMap, setPositions, unplaced } from './battlefield.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { registerDndTools } from '../plugins/dnd/dnd-tools.ts';
import { SUNKEN_BELL } from './dungeons/sunken-bell.ts';
import { pendingTriggers, roomActiveFlags } from './story.ts';

const BELL = adventureFromDungeon(SUNKEN_BELL);
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

/** 甲 +5、狼 +4、乙 +3；骰子恒为 10，先攻顺序 甲 15 > 狼 14 > 乙 13 */
function ambush(): Campaign {
  const c = createCampaign('group:abc', BELL);
  upsertCharacter(c, { name: '甲', maxHp: 20, ac: 15, initBonus: 5 });
  upsertCharacter(c, { name: '乙', maxHp: 20, ac: 15, initBonus: 3 });
  upsertCharacter(c, { name: '狼', kind: 'monster', maxHp: 11, ac: 13, initBonus: 4, room: c.currentRoom });
  return c;
}

describe('突袭', () => {
  it('受惊的人第 1 轮由工具跳过，跳过之前不能反应；第 2 轮照常', () => {
    const c = ambush();
    startInitiative(c, () => 10, undefined, undefined, {}, ['甲', '乙']);
    expect(c.initiative!.order.map((e) => e.name)).toEqual(['甲', '狼', '乙']);

    expect(skipSurprised(c).skipped).toEqual(['甲']);
    expect(c.initiative!.order[c.initiative!.turn]!.name).toBe('狼');
    expect(reactionBlocked(c, '乙')).toMatch(/受惊/);
    expect(reactionBlocked(c, '甲')).toBeUndefined();

    const next = nextTurn(c);
    expect(next).toMatchObject({ skipped: ['乙'], newRound: true, round: 2, current: { name: '甲' } });
    expect(c.initiative!.surprised).toBeUndefined();
    expect(reactionBlocked(c, '乙')).toBeUndefined();
  });

  it('受惊名单里有不在参战者里的人：掷骰前就报错', () => {
    const c = ambush();
    expect(() => startInitiative(c, () => 10, ['甲', '狼'], undefined, {}, ['乙'])).toThrow(/不在参战者里/);
    expect(c.initiative).toBeUndefined();
  });
});

describe('范围法术', () => {
  function room(): Campaign {
    const c = ambush();
    upsertCharacter(c, { name: '奇塔露', maxHp: 30, ac: 13 });
    upsertCharacter(c, { name: '蛛2', kind: 'monster', maxHp: 26, ac: 14, room: c.currentRoom });
    startInitiative(c, () => 10);
    // 跟 20 号祭司居所一样：两只怪各贴着一个队友
    setPositions(c, [
      { name: '狼', x: 2, y: 4 }, { name: '乙', x: 2, y: 5 },
      { name: '蛛2', x: 6, y: 3 }, { name: '甲', x: 6, y: 4 },
      { name: '奇塔露', x: 7, y: 9 },
    ]);
    return c;
  }

  it('火球圈住两只怪时也圈住了贴身的队友，并提醒别说「队友进不去」', () => {
    const text = areaReport(room(), { shape: 'sphere', size: 20, x: 3, y: 1, caster: '奇塔露' });
    expect(text).toContain('敌方：狼、蛛2');
    expect(text).toContain('己方：甲、乙');
    expect(text).toContain('别说「队友一个都进不去」');
  });

  it('立方从西北角算，线从施法者往外走满长度', () => {
    const c = room();
    expect(areaReport(c, { shape: 'cube', size: 10, x: 1, y: 3, caster: '奇塔露' })).toContain('敌方：狼\n- 己方：无');
    expect(areaReport(c, { shape: 'line', size: 30, at: '蛛2', caster: '奇塔露' })).toMatch(/敌方：蛛2/);
    expect(() => areaReport(c, { shape: 'line', size: 30, x: 3, y: 3 })).toThrow(/caster/);
  });
});

describe('停团兜底摘要', () => {
  it('交接优先用账本里的剧情，旧摘要保留全文、不再层层套兜底', () => {
    const c = { summaries: [], log: [], chronicle: [], sessionStartedAt: 100 } as unknown as Campaign;
    addSummary(c, '（停团时没写进度，以下是自动整理的最近记录）\n上次停在冶炼洞窟', 50);
    c.chronicle!.push(
      { id: 1, at: 40, kind: 'event', text: '很早以前的事' },
      { id: 2, at: 120, kind: 'event', text: '内兹纳 死亡' },
      { id: 3, at: 130, kind: 'event', text: '击败：巨蛛1' },
    );
    c.log.push('短休：全员', '维斯珀 恢复 3 点 HP');
    expect(ensureSessionSummary(c, 200)).toBe(true);
    const text = `${c.summaries.at(-1)!.text}\n${c.handoff!.changes.join('\n')}`;
    expect(text).toContain('- 内兹纳 死亡');
    expect(text).toContain('上次停在冶炼洞窟');
    expect(text).not.toContain('很早以前的事');
    expect(text).not.toContain('短休');
    expect(text.match(/停团时没写进度/g)).toHaveLength(1);
  });
});

describe('工具', () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'dnd-combat-fixes-'));
    const service = new DndService({ store: new CampaignStore(join(root, 'campaigns')), library: new AdventureLibrary(), mapDir: root, roller: () => 10 });
    const key = 'group:G1';
    service.start(key, 'sunken-bell', false);
    service.store.update(key, (c) => {
      upsertCharacter(c, { name: 'Kriv', player: 'tty', playerId: 'P2', maxHp: 20, ac: 16 });
      // srd 建出来的怪就是这样：卡面有攻击加值和伤害，没有武器列表
      upsertCharacter(c, { name: '狼', kind: 'monster', maxHp: 30, ac: 13, attackBonus: 5, damage: '1d8+3', room: c.currentRoom });
    });
    const record = { sessionKey: key, scope: 'group', peerId: 'G1', replyTarget: { scope: 'group', targetId: 'G1' }, recentSenders: [{ id: 'P2', at: Date.now() }] };
    const manager = { sessionKey: (_s: string, gid: string) => `group:${gid}`, getSessionRecord: () => record, findByAgent: () => record, dndService: service };
    const tools = new Map<string, { name: string; execute(args: unknown, exec: { agent?: unknown }): Promise<{ text: string }> }>();
    const ctx = { get: () => ({ register: (d: { name: string; execute(args: unknown, exec: { agent?: unknown }): Promise<{ text: string }> }) => tools.set(d.name, d) }) };
    registerDndTools(ctx as never, { service, manager: manager as never, logger: logger as never, sendImage: vi.fn() });
    const call = async (name: string, args: Record<string, unknown>) => (await tools.get(name)!.execute(args, { agent: {} })).text;
    return { call };
  }

  it('没有武器列表的怪报武器名时用卡面数值，武器名只当描述', async () => {
    const { call } = setup();
    const text = await call('dnd_check', { type: 'attack', character: '狼', target: 'Kriv', weapon: '咬' });
    expect(text).toContain('狼（咬） 攻击 Kriv：d20[10] + 5 = 15');
  });

  it('start 传 surprised：提示里说明由工具跳过', async () => {
    const { call } = setup();
    const text = await call('dnd_initiative', { action: 'start', surprised: ['Kriv'] });
    expect(text).toContain('【突袭】');
    expect(text).toContain('轮到 狼');
  });
});

describe('2026-12-03 实战故障回归（镜子 flag / 分队交战房 / 瞬移 / 脱战 / 账本查进度 / 非参战探索门控）', () => {
  function setupTomb(options: { asCombatChild?: boolean } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'dnd-tomb-fixes-'));
    const modDir = join(root, 'adventures', 'tomb-demo');
    mkdirSync(modDir, { recursive: true });
    writeFileSync(join(modDir, 'adventure.json'), JSON.stringify({
      id: 'tomb-demo',
      name: '九神墓测试',
      truth: ['测试真相'],
      hook: '测试开场',
      start: 'r45',
      chapters: [{ id: 'ch5', name: '第五章', mode: 'dungeon', goal: '探索' }],
      flags: [
        { id: 'mirror-off', label: '生命禁锢之镜已被「科玛拉」关掉' },
        { id: 'tithe-paid', label: '已付 13 gp 买通石像鬼' },
      ],
      sites: [{
        id: 'tomb',
        name: '九神之墓',
        chapter: 'ch5',
        entry: 'r45',
        rooms: [
          {
            id: 'r45',
            name: '45. 石像鬼守卫',
            x: 0, y: 0, w: 3, h: 3,
            playerView: '四臂石像鬼守在路口。',
            dmNotes: '45 号房 DM 笔记：未交过路费时石像鬼拦路。',
            exits: [{ to: 'r48', label: '北门' }, { to: 'r54', label: '东走廊' }],
            triggers: [
              { id: 'gargoyle-toll', when: '未交过路费试图通过', requires: { not: 'tithe-paid' }, then: '石像鬼伸手要钱', once: false },
            ],
          },
          {
            id: 'r48',
            name: '48. 莎根比之墓',
            x: 0, y: 4, w: 4, h: 4,
            playerView: '陶俑武士列阵于棺椁四周。',
            dmNotes: '48 号房 DM 笔记：东墙符文传送至 50 号房。',
            exits: [{ to: 'r45', label: '南门' }, { to: 'r50', label: '东侧符文' }],
          },
          {
            id: 'r50',
            name: '50. 生命禁锢之镜',
            x: 6, y: 4, w: 3, h: 3,
            playerView: '积满灰的屋子西墙挂着华丽长方形镜子。',
            dmNotes: '50 号房 DM 笔记：看到倒影需过 DC 15 魅力豁免。',
            exits: [{ to: 'r48', label: '返回' }],
            triggers: [
              { id: 'mirror-trap', when: '在镜子 30 尺内看到倒影', requires: { not: 'mirror-off' }, then: '魅力豁免 DC 15 失败入镜', once: false },
              { id: 'mirror-toggle', when: '说科玛拉', then: '开关镜子', set: ['mirror-off'], once: false },
            ],
          },
          {
            id: 'r54',
            name: '54. 走廊',
            x: 4, y: 0, w: 3, h: 2,
            playerView: '一条昏暗走廊。',
            dmNotes: '54 号房笔记。',
            exits: [{ to: 'r45', label: '西回石像鬼室' }],
          },
        ],
      }],
      npcs: [], leads: [], quests: [],
    }));
    const service = new DndService({
      store: new CampaignStore(join(root, 'campaigns')),
      library: new AdventureLibrary({ adventures: join(root, 'adventures') }),
      mapDir: root,
      roller: () => 10,
    });
    const key = 'group:TOMB';
    service.start(key, 'tomb-demo', false);
    service.store.update(key, (c) => {
      c.begun = true;
      c.currentRoom = 'r45';
      c.revealed = ['r45', 'r48', 'r50'];
      c.flags = ['mirror-off'];
      addSummary(c, '【进展】六名 PC 已各交 13 gp 买通 45 号房石像鬼；50 号房镜子已被科玛拉关掉。', Date.now(), 'r50');
      upsertCharacter(c, { name: '卡厄斯', player: 'P1', playerId: 'U1', maxHp: 60, ac: 18, initBonus: 5, room: 'r48' });
      upsertCharacter(c, { name: '丛云', player: 'P2', playerId: 'U2', maxHp: 70, ac: 17, initBonus: 4, room: 'r48' });
      upsertCharacter(c, { name: '恩佐', player: 'P3', playerId: 'U3', maxHp: 50, ac: 16, initBonus: 2, room: 'r45' });
      upsertCharacter(c, { name: '陶俑武士1', kind: 'monster', maxHp: 50, ac: 17, initBonus: 1, room: 'r48' });
      upsertCharacter(c, { name: '陶俑武士2', kind: 'monster', maxHp: 50, ac: 17, initBonus: 0, room: 'r48' });
    });
    const fakeAgent = { id: 'combat-child' };
    const record = {
      sessionKey: key, scope: 'group', peerId: 'TOMB',
      agent: fakeAgent,
      replyTarget: { scope: 'group', targetId: 'TOMB' },
      recentSenders: [{ id: 'U1', at: Date.now() }, { id: 'U2', at: Date.now() }, { id: 'U3', at: Date.now() }],
    };
    const manager = {
      sessionKey: (_s: string, gid: string) => `group:${gid}`,
      getSessionRecord: () => record,
      findByAgent: () => record,
      dndService: service,
      ...(options.asCombatChild ? { combatAgents: { isChild: (a: unknown) => a === fakeAgent, current: () => record } } : {}),
    };
    const tools = new Map<string, { execute(args: unknown, exec: { agent?: unknown }): Promise<{ text: string }> }>();
    const ctx = { get: () => ({ register: (d: { name: string; execute(args: unknown, exec: { agent?: unknown }): Promise<{ text: string }> }) => tools.set(d.name, d) }) };
    registerDndTools(ctx as never, { service, manager: manager as never, logger: logger as never, sendImage: vi.fn() });
    const call = async (name: string, args: Record<string, unknown>) => (await tools.get(name)!.execute(args, { agent: fakeAgent })).text;
    return { service, key, call };
  }

  it('BUG-2: pendingTriggers 过滤 requires 未满足的事件，dnd_move 重访 50 号房不报 mirror-trap 且显式提示已关镜', async () => {
    const { service, key, call } = setupTomb();
    const { campaign, adventure } = service.require(key);
    expect(pendingTriggers(campaign, adventure, 'r50').map((t) => t.id)).toEqual(['mirror-toggle']);
    expect(roomActiveFlags(campaign, adventure, 'r50')).toEqual(['生命禁锢之镜已被「科玛拉」关掉']);

    const moved = await call('dnd_move', { room: 'r50', who: ['丛云'], dm_override: true });
    expect(moved).toContain('【本房已生效状态（务必优先于首次进房剧本）】生命禁锢之镜已被「科玛拉」关掉');
    expect(moved).not.toContain('mirror-trap');
  });

  it('BUG-3 & BUG-1b: 分队在 48 号房开战锁定 initiative.room=r48，且 dnd_chronicle search 联合命中进度存档', async () => {
    const { service, key, call } = setupTomb();
    await call('dnd_initiative', { action: 'start', participants: ['卡厄斯', '丛云', '陶俑武士1'] });
    const { campaign, adventure } = service.require(key);
    expect(campaign.currentRoom).toBe('r45');
    expect(campaign.initiative?.room).toBe('r48');
    expect(resolveFightRoom(campaign)).toBe('r48');
    expect(summarizeCombat(campaign, adventure)).toContain('当前战场：48. 莎根比之墓（r48）');
    expect(service.roomCombatNotes(key)).toContain('48 号房 DM 笔记');
    expect(service.roomCombatNotes(key)).not.toContain('45 号房 DM 笔记');
    expect(service.roomCombatNotes(key)).toContain('生命禁锢之镜已被「科玛拉」关掉');

    const roomLookup = await call('dnd_lookup', { kind: 'room' });
    expect(roomLookup).toContain('48. 莎根比之墓');

    const searched = await call('dnd_chronicle', { action: 'search', query: '石像鬼 13 gp' });
    expect(searched).toContain('[进度存档');
    expect(searched).toContain('13 gp');
  });

  it('BUG-4: dnd_position move teleport=true 在八方受围/擒抱下无借机零耗步速瞬移，支持射程校验、高空与地标 to', async () => {
    const { service, key, call } = setupTomb();
    service.store.update(key, (c) => {
      // 在 48 号房把卡厄斯周围 8 格全部用敌人+墙堵死
      for (let i = 3; i <= 8; i++) {
        upsertCharacter(c, { name: `陶俑武士${i}`, kind: 'monster', maxHp: 40, ac: 17, room: 'r48' });
      }
      setBattleMap(c, 'r48', {
        width: 12,
        height: 10,
        areas: [
          { kind: 'object', x: 5, y: 4, w: 1, h: 1, name: '棺椁' },
          { kind: 'door', x: 10, y: 5, w: 1, h: 1, name: '东侧符文', to: 'r50' },
        ],
      });
      startInitiative(c, () => 10, ['卡厄斯', '陶俑武士1', '陶俑武士2', '陶俑武士3', '陶俑武士4', '陶俑武士5', '陶俑武士6', '陶俑武士7', '陶俑武士8']);
      setPositions(c, [
        { name: '卡厄斯', x: 5, y: 5 },
        { name: '陶俑武士1', x: 4, y: 4 },
        { name: '陶俑武士2', x: 6, y: 4 },
        { name: '陶俑武士3', x: 4, y: 5 },
        { name: '陶俑武士4', x: 6, y: 5 },
        { name: '陶俑武士5', x: 4, y: 6 },
        { name: '陶俑武士6', x: 5, y: 6 },
        { name: '陶俑武士7', x: 6, y: 6 },
        { name: '陶俑武士8', x: 2, y: 2 },
      ]);
      // 模拟被擒抱（速度为 0）仍应允许迷踪步脱困
      c.characters.find((x) => x.name === '卡厄斯')!.conditions.push('擒抱');
    });

    // 普通步行被堵死
    await expect(call('dnd_position', { action: 'move', name: '卡厄斯', x: 10, y: 5, declared_by: 'U1', ignore_state_mods: true }))
      .rejects.toThrow(/被墙或敌人堵死了/);

    // 超过 30 尺射程报错
    await expect(call('dnd_position', { action: 'move', name: '卡厄斯', teleport: true, feet: 20, x: 10, y: 5, declared_by: 'U1' }))
      .rejects.toThrow(/超过上限 20 尺/);

    // 30 尺迷踪步直达东侧符文（25 尺），0 借机、0 步行消耗
    const tp = await call('dnd_position', { action: 'move', name: '卡厄斯', teleport: true, feet: 30, to: '东侧符文', declared_by: 'U1' });
    expect(tp).toContain('瞬移 (5,5)→(10,5)');
    expect(tp).toContain('不触发借机、不消耗步行移动力');
    expect(tp).toContain('本回合已走 0/30 尺');
    const st = service.require(key).campaign.initiative!;
    expect(st.movement).toBeUndefined();
    expect(st.moved?.['卡厄斯'] ?? 0).toBe(0);

    // 瞬移到高空 z=10 不强制要求 fly_speed，给出落脚提醒
    const tpUp = await call('dnd_position', { action: 'move', name: '卡厄斯', teleport: true, feet: 30, x: 9, y: 5, z: 10, declared_by: 'U1' });
    expect(tpUp).toContain('z=10');
    expect(tpUp).toContain('无飞行速度');
  });

  it('BUG-5: dnd_initiative leave 可移出离场 PC 并清理站位；移出当前行动者自动推进不悬空指针', async () => {
    const { service, key, call } = setupTomb();
    await call('dnd_initiative', { action: 'start', participants: ['卡厄斯', '丛云', '陶俑武士1'] });
    service.store.update(key, (c) => {
      setPositions(c, [
        { name: '卡厄斯', x: 2, y: 2 },
        { name: '丛云', x: 3, y: 2 },
        { name: '陶俑武士1', x: 5, y: 2 },
      ]);
      // 模拟丛云传送离房后旧坐标失效
      c.characters.find((x) => x.name === '丛云')!.room = 'r50';
    });
    expect(unplaced(service.require(key).campaign)).toEqual(['丛云']);

    // 移出非当前行动者丛云：清理未摆位告警且保持当前仍轮到卡厄斯
    const leaveOther = await call('dnd_initiative', { action: 'leave', name: '丛云' });
    expect(leaveOther).toContain('已移出先攻（不计击败，已清理站位）：丛云');
    expect(leaveOther).toContain('仍是 卡厄斯 的回合');
    expect(unplaced(service.require(key).campaign)).toEqual([]);

    // 移出当前行动者卡厄斯：指针干净推进到陶俑武士1，不能落到 -1
    const leaveCurrent = await call('dnd_initiative', { action: 'leave', name: '卡厄斯' });
    expect(leaveCurrent).toContain('已移出先攻（不计击败，已清理站位）：卡厄斯');
    expect(leaveCurrent).toContain('轮到 陶俑武士1');
    expect(service.require(key).campaign.initiative!.turn).toBe(0);

    // 不能移出最后一名参战者
    await expect(call('dnd_initiative', { action: 'leave', name: '陶俑武士1' })).rejects.toThrow(/action="end"/);
  });

  it('BUG-7b: 战斗子代理拦截非参战 PC 跨房探索，仍允许参战者离房或非参战者赶往战场', async () => {
    const { service, key, call } = setupTomb({ asCombatChild: true });
    await call('dnd_initiative', { action: 'start', participants: ['卡厄斯', '丛云', '陶俑武士1'] });
    service.store.update(key, (c) => {
      setBattleMap(c, 'r48', { width: 12, height: 10, areas: [{ kind: 'door', x: 10, y: 5, w: 1, h: 1, name: '东侧符文', to: 'r50' }] });
      setPositions(c, [{ name: '卡厄斯', x: 10, y: 5 }, { name: '丛云', x: 5, y: 5 }, { name: '陶俑武士1', x: 6, y: 5 }]);
    });

    // 恩佐不在先攻里，试图跑去非交战房 54 号走廊 -> 拦截
    await expect(call('dnd_move', { room: 'r54', who: ['恩佐'] })).rejects.toThrow(/战斗代理接管期/);

    // 恩佐赶往当前交战房 48 号房 -> 允许
    const rushIn = await call('dnd_move', { room: 'r48', who: ['恩佐'] });
    expect(rushIn).toContain('恩佐进入「48. 莎根比之墓」');

    // 当前回合参战者卡厄斯站上东侧符文离房前往 50 号房 -> 允许
    const leaveFight = await call('dnd_move', { room: 'r50', who: ['卡厄斯'] });
    expect(leaveFight).toContain('卡厄斯进入「50. 生命禁锢之镜」');
  });

  it('MOUNT-1: 受控坐骑可在骑手回合由骑手指挥移动、携骑手同步，且触发借机时敌方可改打骑手', async () => {
    const { service, key, call } = setupTomb();
    service.store.update(key, (c) => {
      upsertCharacter(c, { name: '战马', kind: 'npc', maxHp: 30, ac: 12, speed: 60, size: 'large', room: 'r48' });
    });
    // 经典 5e 受控坐骑：战马不在先攻表里，与骑手卡厄斯共享回合
    await call('dnd_initiative', { action: 'start', participants: ['卡厄斯', '陶俑武士1'] });

    // 开战摆位直接用 mount 绑定
    const placed = await call('dnd_position', {
      action: 'set',
      placements: [
        { name: '战马', x: 2, y: 2 },
        { name: '卡厄斯', mount: '战马' },
        { name: '陶俑武士1', x: 4, y: 3 }, // 紧贴大型战马东侧 (3,3)
      ],
    });
    expect(placed).toContain('卡厄斯(2,2)[骑乘:战马]');
    expect(placed).not.toContain('占格重叠');

    // 其他玩家（U2）无权指挥卡厄斯（U1）的受控坐骑移动
    await expect(call('dnd_position', {
      action: 'move', name: '战马', x: 0, y: 2, declared_by: 'U2',
    })).rejects.toThrow(/指挥坐骑移动/);

    // 卡厄斯本人（U1）在其回合内直接指挥未进先攻表的战马远离陶俑武士1 -> 触发借机暂停
    const ride = await call('dnd_position', {
      action: 'move', name: '战马', x: 0, y: 2, declared_by: 'U1',
    });
    expect(ride).toContain('【移动待结算】');
    expect(ride).toContain('陶俑武士1·借机攻击');
    expect(ride).toContain('可选择以坐骑或骑手（卡厄斯）为目标');

    // 5e 规则：借机攻击者可以选择改打坐骑背上的骑手卡厄斯，即使卡厄斯锚点在 (2,2) 而武士在 (4,3) 也共享 5 尺贴身
    const oa = await call('dnd_check', {
      type: 'attack', character: '陶俑武士1', target: '卡厄斯', reaction: true,
    });
    expect(oa).toContain('陶俑武士1');
    // 借机落账后继续完成坐骑与骑手的剩余移动
    const st = service.require(key).campaign.initiative!;
    if (st.pending !== undefined) {
      await call('dnd_apply', {
        target: st.pending.target,
        decline: st.pending.reactors.map((r) => r.character),
        settle: true,
        dm_override: true,
      });
    }
    const resumed = await call('dnd_apply', { target: '战马', settle: true });
    expect(resumed).toContain('战马 (2-3,2-3)[大型]→(0-1,2-3)[大型]');
    expect(resumed).toContain('携骑手 卡厄斯→(0,2)');

    // 骑手可调用 action=dismount 下马，再 action=mount 上马
    const dis = await call('dnd_position', { action: 'dismount', name: '卡厄斯', declared_by: 'U1' });
    expect(dis).toContain('从 战马 下马');
    const remount = await call('dnd_position', { action: 'mount', name: '卡厄斯', mount: '战马', declared_by: 'U1' });
    expect(remount).toContain('骑上 战马');
  });
});
