import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Adventure, FACTION_STATUSES, validateAdventure } from './adventure.ts';
import {
  CampaignStore,
  createCampaign,
  partyAverageLevel,
  playerStatus,
  reconcileAdventureState,
  setCharacterAbsent,
  summarize,
  upsertCharacter,
} from './campaign.ts';
import {
  CLOCK_MODES,
  addClock,
  advanceClocksOnRest,
  findClock,
  formatClock,
  removeClock,
  setClockValue,
  syncAdventureClocks,
  tickClock,
} from './clocks.ts';
import {
  FACTION_STATUS_NAMES,
  factionSummaryLines,
  factionTierLabel,
  findFaction,
  formatFaction,
  syncAdventureFactions,
  updateFaction,
} from './factions.ts';
import { describeCondition, evalCondition } from './story.ts';

function buildStrategicAdventure(options: { unpackedBarrow?: boolean } = {}): Adventure {
  const barrowSite = options.unpackedBarrow === true
    ? {
      id: 'dragon-barrow',
      name: '冰龙古冢',
      status: 'unpacked' as const,
      entry: 'barrow-gate',
      rooms: [
        {
          id: 'barrow-gate',
          name: '古冢石门',
          x: 0,
          y: 0,
          w: 4,
          h: 3,
          playerView: '厚重的符文石门半掩着。',
          dmNotes: '精拆后的新入口。',
          exits: [{ to: 'barrow-crypt', label: '通往墓室的石阶' }],
        },
        {
          id: 'barrow-crypt',
          name: '主墓室',
          x: 5,
          y: 0,
          w: 4,
          h: 3,
          playerView: '冰霜覆盖的石棺静静伫立。',
          dmNotes: '精拆墓室。',
          exits: [{ to: 'barrow-gate', label: '返回石门' }],
        },
      ],
    }
    : {
      id: 'dragon-barrow',
      name: '冰龙古冢',
      status: 'outline' as const,
      recommendedLevels: { min: 4, max: 5 },
      sourceRef: { book: 'doip', chapter: 'Dragon Barrow' },
      summary: '埋葬屠龙英雄的荒原古冢。',
      entry: '',
      rooms: [],
    };

  const adv = validateAdventure({
    id: 'ice-frontier',
    name: '北境改编战役',
    truth: ['白龙在冰峰筑巢，红袍帮暗中倒卖补给。'],
    hook: '北风卷雪，边境小镇急需援手。',
    start: 'town-square',
    chapters: [{ id: 'ch1', name: '北境序幕', mode: 'sandbox', goal: '稳住边镇', dmGuide: '留意战略时钟与势力动向。' }],
    sites: [
      {
        id: 'phandalin',
        name: '凡达林',
        kind: 'hub',
        chapter: 'ch1',
        entry: 'town-square',
        rooms: [
          {
            id: 'town-square',
            name: '镇广场',
            x: 0,
            y: 0,
            w: 4,
            h: 3,
            playerView: '镇广场上商旅稀疏。',
            dmNotes: '起始点。',
            exits: [],
          },
        ],
      },
      barrowSite,
    ],
    npcs: [
      {
        id: 'harbin',
        name: '哈宾镇长',
        role: '胆小的镇长',
        look: '裹着厚皮裘的胖中年人',
        motive: '息事宁人',
        home: { room: 'town-square' },
        attitude: 'indifferent',
        knows: [],
      },
    ],
    leads: [],
    quests: [],
    flags: [
      { id: 'scouts_seen', label: '白龙斥候现身' },
      { id: 'supply_raided', label: '补给线遭劫' },
      { id: 'town_attacked', label: '白龙突袭边镇' },
      { id: 'dragon_awoken', label: '冰峰巨龙全面苏醒' },
      { id: 'ritual_done', label: '黑蜘蛛仪式完成' },
    ],
    clocks: [
      {
        id: 'dragon-threat',
        name: '白龙威胁',
        effect: '白龙亲自俯冲袭击凡达林外围',
        mode: 'progress',
        cadence: 'manual',
        total: 6,
        milestones: [
          { at: 2, text: '商队在北路目击白龙掠影', setFlags: ['scouts_seen'] },
          { at: 4, text: '边镇补给车队遭冻伤劫掠', setFlags: ['supply_raided'] },
          { at: 6, text: '白龙直扑镇广场', setFlags: ['town_attacked'] },
        ],
        setFlags: ['dragon_awoken'],
        notes: '每次拖延或大张旗鼓行动 +1~2',
      },
      {
        id: 'spider-ritual',
        name: '黑蜘蛛献祭倒计时',
        effect: '法术熔炉被彻底污染',
        mode: 'countdown',
        cadence: 'long_rest',
        total: 3,
        setFlags: ['ritual_done'],
      },
    ],
    factions: [
      {
        id: 'harpers',
        name: '竖琴手同盟',
        aliases: ['Harpers', '竖琴手'],
        summary: '暗中维护北境平衡的情报组织',
        goal: '阻止红袍帮与邪教勾结',
        standing: 0,
        minStanding: -10,
        maxStanding: 10,
        tiers: {
          '-5': '视为威胁并封锁情报',
          '5': '提供安全屋与密探补给',
          '10': '全力调遣高阶特工驰援',
        },
        status: 'neutral',
        notes: '暂在暗处观察小队',
      },
      {
        id: 'redbrands',
        name: '红袍帮',
        aliases: ['Redbrands'],
        standing: -2,
        minStanding: -6,
        maxStanding: 6,
        status: 'wary',
      },
    ],
  });

  // 附带改编层跨本实体别名，测试 findFaction 联动 resolveEntityAlias
  adv.adaptation = {
    manifest: { bases: [{ id: 'lmop' }, { id: 'doip' }] },
    bases: [],
    entities: [
      {
        canonicalId: 'harpers',
        kind: 'faction',
        name: '竖琴手同盟',
        aliases: ['那些弹琴的密探', 'The Harpers'],
        sources: [{ book: 'lmop', ref: 'harper-network' }],
      },
    ],
    excluded: [],
  };

  return adv;
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('战略时钟（clocks.ts）', () => {
  it('progress 模式多格推进按区间跨越触发全部里程碑，负步回退后再跨过不重复触发，dnd_undo 可原子回滚', () => {
    expect(CLOCK_MODES).toEqual(['countdown', 'progress']);
    const adv = buildStrategicAdventure();
    const dir = mkdtempSync(join(tmpdir(), 'dnd-strategic-'));
    tempDirs.push(dir);
    const store = new CampaignStore(dir);
    const c = createCampaign('group:1001', adv, 1000);
    store.save(c);

    // 1) 单次 +4 从 0 跳到 4：必须按区间 prev < at <= next 同时命中 at=2 与 at=4（绝不漏过中间里程碑）
    const tick1 = store.update('group:1001', (camp) => tickClock(camp, 'dragon-threat', 4, 2000), 'dnd_clock tick +4');
    expect(tick1.triggers).toBe(0);
    expect(tick1.milestones.map((m) => m.at)).toEqual([2, 4]);
    expect(tick1.setFlags).toEqual(['scouts_seen', 'supply_raided']);
    expect(tick1.clock.current).toBe(4);
    expect(tick1.clock.remaining).toBe(2);
    expect(tick1.clock.reachedMilestones).toEqual([2, 4]);

    // 2) 负 steps 回退 -3（4 → 1）：夹紧在 [0, total]，且持久化保留 reachedMilestones
    const back = store.update('group:1001', (camp) => tickClock(camp, 'dragon-threat', -3, 3000), 'dnd_clock tick -3');
    expect(back.triggers).toBe(0);
    expect(back.milestones).toEqual([]);
    expect(back.setFlags).toEqual([]);
    expect(back.clock.current).toBe(1);
    expect(back.clock.remaining).toBe(5);
    expect(back.clock.reachedMilestones).toEqual([2, 4]);

    // 3) 再向前 +4（1 → 5）重新跨过 2 和 4：绝不重复触发，也不重复吐出 setFlags，但给出温和提示
    const forwardAgain = store.update('group:1001', (camp) => tickClock(camp, 'dragon-threat', 4, 4000), 'dnd_clock tick +4 again');
    expect(forwardAgain.milestones).toEqual([]);
    expect(forwardAgain.setFlags).toEqual([]);
    expect(forwardAgain.clock.current).toBe(5);
    expect(forwardAgain.lines.join('\n')).toContain('此前已触发过');

    // 4) 推进 +3 越过满格 6（5 → 6 夹紧关闭）：命中新里程碑 @6 + 满格效果 + 合并全部 setFlags
    const finish = store.update('group:1001', (camp) => tickClock(camp, 'dragon-threat', 3, 5000), 'dnd_clock tick +3');
    expect(finish.triggers).toBe(1);
    expect(finish.clock.closed).toBe(true);
    expect(finish.clock.current).toBe(6);
    expect(finish.clock.remaining).toBe(0);
    expect(finish.milestones.map((m) => m.at)).toEqual([6]);
    expect(finish.setFlags).toEqual(['town_attacked', 'dragon_awoken']);
    expect(finish.clock.reachedMilestones).toEqual([2, 4, 6]);

    // 5) 撤销全部 4 步回最初快照（tick1 之前）：reachedMilestones 随团档原子回滚，再推进可重新触发
    const undoneLabels = store.undo('group:1001', 4);
    expect(undoneLabels).toHaveLength(4);
    const undone = store.load('group:1001')!;
    const restoredClock = findClock(undone, 'dragon-threat')!;
    expect(restoredClock.current).toBe(0);
    expect(restoredClock.reachedMilestones).toBeUndefined();
    const reTick = tickClock(undone, 'dragon-threat', 2, 6000);
    expect(reTick.milestones.map((m) => m.at)).toEqual([2]);
    expect(reTick.setFlags).toEqual(['scouts_seen']);
  });

  it('兼容旧倒计时存档、支持负步推回夹紧、setClockValue、advanceClocksOnRest(progress) 与幂等 syncAdventureClocks', () => {
    const adv = buildStrategicAdventure();
    const c = createCampaign('group:1002', adv, 1000);

    // 模拟旧存档无 mode / current / reachedMilestones 的倒计时时钟
    c.clocks = [
      {
        id: 1,
        name: '黑蜘蛛献祭倒计时',
        effect: '旧存档描述',
        cadence: 'long_rest',
        remaining: 1,
        total: 3,
        at: 900,
      },
    ];

    // 幂等同步：已存在同名时钟绝不覆盖 remaining=1 进度，只补 key 与 setFlags，同时新增白龙威胁时钟
    const synced1 = syncAdventureClocks(c, adv, 1100);
    expect(synced1.map((ck) => ck.key)).toEqual(['dragon-threat']);
    const legacy = findClock(c, 'spider-ritual')!;
    expect(legacy.id).toBe(1);
    expect(legacy.remaining).toBe(1);
    expect(legacy.setFlags).toEqual(['ritual_done']);
    // 二次同步严格幂等
    expect(syncAdventureClocks(c, adv, 1200)).toEqual([]);

    // 倒计时负步推回：1 → 3（夹紧在 total=3）
    const pushedBack = tickClock(c, 'spider-ritual', -5, 1300);
    expect(pushedBack.clock.remaining).toBe(3);
    expect(() => tickClock(c, 'spider-ritual', 0)).toThrow(/非零整数/);

    // setClockValue：progress 设到 3 跨越里程碑 @2，再设到 1 回退保留记录
    const setRes = setClockValue(c, '白龙威胁', 3, 1400);
    expect(setRes.clock.current).toBe(3);
    expect(setRes.milestones.map((m) => m.at)).toEqual([2]);
    expect(setRes.setFlags).toEqual(['scouts_seen']);
    const setBack = setClockValue(c, 'dragon-threat', 1, 1500);
    expect(setBack.clock.current).toBe(1);
    expect(setBack.clock.reachedMilestones).toEqual([2]);

    // advanceClocksOnRest 对 progress 时钟同样按休息 +1 并检查里程碑与到顶循环重置
    addClock(c, {
      key: 'blizzard',
      name: '暴风雪逼近',
      effect: '全镇陷入极寒',
      mode: 'progress',
      ticks: 2,
      cadence: 'long_rest',
      repeat: true,
      milestones: [{ at: 1, text: '寒风呼啸', setFlags: ['scouts_seen'] }],
      setFlags: ['dragon_awoken'],
    }, 1600);

    const rest1 = advanceClocksOnRest(c, 'long', 1700);
    expect(rest1.milestones.map((m) => `${m.clock.key}@${m.milestone.at}`)).toEqual(['blizzard@1']);
    expect(rest1.setFlags).toEqual(['scouts_seen']);
    expect(rest1.lines.join('\n')).toContain('里程碑触发');

    const rest2 = advanceClocksOnRest(c, 'long', 1800);
    expect(rest2.triggered.map((t) => t.clock.key)).toEqual(['blizzard']);
    expect(rest2.setFlags).toEqual(['dragon_awoken']);
    const blizzard = findClock(c, 'blizzard')!;
    expect(blizzard.current).toBe(0);
    expect(blizzard.remaining).toBe(2);
    expect(blizzard.reachedMilestones).toBeUndefined();
    expect(formatClock(blizzard)).toContain('进度 0/2');
  });

  it('模组时钟被 removeClock 移除后保留墓碑，后续 syncAdventureClocks / reconcileAdventureState 不复活，undo 可回滚，手动 addClock 可显式重建', () => {
    const adv = buildStrategicAdventure();
    const dir = mkdtempSync(join(tmpdir(), 'dnd-clock-tombstone-'));
    tempDirs.push(dir);
    const store = new CampaignStore(dir);
    const c = createCampaign('group:1003', adv, 1000);
    store.save(c);

    // 1) 推进白龙威胁跨越 @2 触发 scouts_seen
    const t1 = store.update('group:1003', (camp) => tickClock(camp, 'dragon-threat', 2, 2000), 'tick +2');
    expect(t1.setFlags).toEqual(['scouts_seen']);

    // 2) DM 手动移除白龙威胁时钟
    store.update('group:1003', (camp) => removeClock(camp, 'dragon-threat'), 'remove dragon-threat');
    const afterRemove = store.load('group:1003')!;
    expect(findClock(afterRemove, 'dragon-threat')).toBeUndefined();
    expect(afterRemove.removedClockKeys).toEqual(['dragon-threat']);

    // 3) 再次 syncAdventureClocks 与 reconcileAdventureState：绝不复活，也不重置里程碑/setFlags
    expect(syncAdventureClocks(afterRemove, adv, 3000)).toEqual([]);
    expect(reconcileAdventureState(afterRemove, adv)).toEqual([]);
    expect(findClock(afterRemove, 'dragon-threat')).toBeUndefined();
    // 条件求值对已移除时钟返回 false（不回落读取模组初始值）
    expect(evalCondition(afterRemove, adv, { clock: 'dragon-threat', max: 0 })).toBe(false);

    // 4) dnd_undo 回滚移除操作：时钟与 reachedMilestones 原样恢复，墓碑一并撤销
    store.undo('group:1003', 1);
    const restored = store.load('group:1003')!;
    expect(restored.removedClockKeys).toBeUndefined();
    expect(findClock(restored, 'dragon-threat')?.current).toBe(2);
    expect(findClock(restored, 'dragon-threat')?.reachedMilestones).toEqual([2]);

    // 5) 再次移除后，DM 若显式 addClock 同 key 可正常重建并清除墓碑
    removeClock(restored, 'dragon-threat');
    expect(restored.removedClockKeys).toEqual(['dragon-threat']);
    const recreated = addClock(restored, {
      key: 'dragon-threat',
      name: '白龙威胁（重建）',
      effect: '新威胁',
      mode: 'progress',
      ticks: 4,
    }, 4000);
    expect(recreated.key).toBe('dragon-threat');
    expect(restored.removedClockKeys).toBeUndefined();
  });
});

describe('独立势力表（factions.ts）', () => {
  it('支持 standing 夹紧、delta 增减、分档标签、8 档离散态势、备注追加与跨本别名查询', () => {
    for (const status of FACTION_STATUSES) {
      expect(FACTION_STATUS_NAMES[status]).toBeTruthy();
    }
    const adv = buildStrategicAdventure();
    const c = createCampaign('group:2001', adv, 1000);

    // 初始 standing=0 在仅有 -5/+5/+10 分档时不应误命中 -5 敌对分档
    const harpers = findFaction(c, adv, 'THE HARPERS')!;
    expect(harpers.id).toBe('harpers');
    expect(factionTierLabel(harpers)).toBeUndefined();

    // 通过改编层 entities.sources[].ref（harper-network）与中文别名都能解析到同一规范势力
    expect(findFaction(c, adv, 'harper-network')?.id).toBe('harpers');
    expect(findFaction(c, adv, '那些弹琴的密探')?.id).toBe('harpers');

    // delta 增减 + 夹紧 + 分档命中 + 态势切换 + 追加备注
    const r1 = updateFaction(c, adv, {
      id: '竖琴手',
      delta: 6,
      status: 'friendly',
      notes: '小队救出了线人',
      appendNotes: true,
      reason: '营救密探',
    }, 2000);
    expect(r1.faction.standing).toBe(6);
    expect(r1.faction.status).toBe('friendly');
    expect(factionTierLabel(r1.faction)).toBe('提供安全屋与密探补给');
    expect(r1.faction.notes).toContain('暂在暗处观察小队');
    expect(r1.faction.notes).toContain('小队救出了线人');
    expect(r1.faction.log?.length).toBeGreaterThan(0);

    // 超过上限夹紧至 maxStanding=10
    const r2 = updateFaction(c, adv, { id: 'harpers', delta: 99, status: 'allied' }, 2100);
    expect(r2.faction.standing).toBe(10);
    expect(factionTierLabel(r2.faction)).toBe('全力调遣高阶特工驰援');
    expect(r2.lines[0]).toContain('已夹紧');

    // 负向超过下限夹紧至 minStanding=-10 并命中负档
    const r3 = updateFaction(c, adv, { id: 'harpers', standing: -20, status: 'hostile' }, 2200);
    expect(r3.faction.standing).toBe(-10);
    expect(factionTierLabel(r3.faction)).toBe('视为威胁并封锁情报');

    // 同时传 standing 与 delta 拒绝
    expect(() => updateFaction(c, adv, { id: 'harpers', standing: 0, delta: 1 })).toThrow(/二选一/);
    // 找不到且非显式创建时拒绝
    expect(() => updateFaction(c, adv, { id: 'ghost-guild', delta: 1 })).toThrow(/找不到势力/);

    // 幂等 syncAdventureFactions 绝不覆盖已有进度
    expect(syncAdventureFactions(c, adv, 2300)).toEqual([]);
    expect(c.factions!.harpers!.standing).toBe(-10);
    expect(c.factions!.harpers!.status).toBe('hostile');

    // 格式化输出与摘要
    expect(formatFaction(r3.faction, true)).toContain('近期变动');
    expect(factionSummaryLines(c, true)[0]).toContain('势力表');
  });
});

describe('团档对账、隐私边界与 outline 热替换房间坐标兜底（campaign.ts）', () => {
  it('partyAverageLevel 正确计算在场 PC 均级；summarize 含时钟与势力而 playerStatus 严格零泄露', () => {
    const adv = buildStrategicAdventure();
    const c = createCampaign('group:3001', adv, 1000);
    upsertCharacter(c, { name: '艾琳', kind: 'pc', level: 3, playerId: 'P1' });
    upsertCharacter(c, { name: '布洛克', kind: 'pc', level: 4, playerId: 'P2' });
    upsertCharacter(c, { name: '缺席法师', kind: 'pc', level: 10 });
    setCharacterAbsent(c, '缺席法师', true);
    upsertCharacter(c, { name: '护卫NPC', kind: 'npc', level: 9 });
    expect(partyAverageLevel(c)).toBe(3.5);

    c.preparation = {
      at: 1000,
      state: 's1',
      text: '下场准备冰龙古冢',
      unpackTargets: ['dragon-barrow'],
      adaptationNotes: '按 3.5 级微调古冢守卫',
    };

    const dmText = summarize(c, adv);
    expect(dmText).toContain('白龙威胁');
    expect(dmText).toContain('竖琴手同盟');
    expect(dmText).toContain('红袍帮');

    const pText = playerStatus(c, adv, 'P1');
    expect(pText).not.toContain('白龙威胁');
    expect(pText).not.toContain('黑蜘蛛献祭');
    expect(pText).not.toContain('竖琴手');
    expect(pText).not.toContain('红袍帮');
    expect(pText).not.toContain('势力态势');
    expect(pText).not.toContain('世界时钟');
  });

  it('reconcileAdventureState 自动同步时钟/势力，精准迁移 outline 入口（含自定义入口）且不误迁已删场景的前缀撞名旧房', () => {
    const outlineAdv = buildStrategicAdventure({ unpackedBarrow: false });
    const c = createCampaign('group:3002', outlineAdv, 1000);
    // 额外模拟一个曾记录过的自定义大纲入口房，以及另一个与有效场景 phandalin 前缀撞名的无关旧房
    c.outlineEntries = {
      ...(c.outlineEntries ?? {}),
      'barrow-custom-outline-mouth': 'dragon-barrow',
    };
    upsertCharacter(c, { name: '艾琳', kind: 'pc', level: 4, room: 'dragon-barrow-entry' });
    upsertCharacter(c, { name: '布洛克', kind: 'pc', level: 4, room: 'barrow-custom-outline-mouth' });
    upsertCharacter(c, { name: '异地探子', kind: 'pc', level: 4, room: 'phandalin-2-old-room' });

    // 玩家在 outline 阶段已进入自动合成的入口房 dragon-barrow-entry
    c.currentRoom = 'dragon-barrow-entry';
    c.revealed = ['town-square', 'dragon-barrow-entry', 'barrow-custom-outline-mouth', 'phandalin-2-old-room'];
    c.enteredFrom = { 'dragon-barrow-entry': 'town-square' };
    c.npcs.harbin = { room: 'dragon-barrow-entry', met: true };
    // 模拟旧档缺失 clocks 与 factions
    delete c.clocks;
    delete c.factions;

    // 事后精拆落盘 sites/dragon-barrow.json，正式入口更名为 barrow-gate
    const unpackedAdv = buildStrategicAdventure({ unpackedBarrow: true });
    const notes = reconcileAdventureState(c, unpackedAdv);

    expect(c.currentRoom).toBe('barrow-gate');
    expect(c.characters.find((ch) => ch.name === '艾琳')?.room).toBe('barrow-gate');
    expect(c.characters.find((ch) => ch.name === '布洛克')?.room).toBe('barrow-gate');
    // 与有效场景 phandalin 前缀撞名的无关旧房 phandalin-2-old-room 绝不误迁到 town-square
    expect(c.characters.find((ch) => ch.name === '异地探子')?.room).toBe('phandalin-2-old-room');
    expect(c.revealed).toEqual(['town-square', 'barrow-gate', 'phandalin-2-old-room']);
    expect(c.enteredFrom).toEqual({ 'barrow-gate': 'town-square' });
    expect(c.npcs.harbin?.room).toBe('barrow-gate');
    expect(c.clocks?.length).toBe(2);
    expect(Object.keys(c.factions ?? {})).toEqual(['harpers', 'redbrands']);
    expect(notes.some((n) => n.includes('dragon-barrow-entry') && n.includes('barrow-gate'))).toBe(true);
    expect(notes.some((n) => n.includes('barrow-custom-outline-mouth') && n.includes('barrow-gate'))).toBe(true);
    expect(c.log.some((l) => l.includes('dragon-barrow-entry') && l.includes('barrow-gate'))).toBe(true);

    // 再次对账严格幂等
    expect(reconcileAdventureState(c, unpackedAdv)).toEqual([]);
  });
});

describe('条件求值与说明扩展（story.ts）', () => {
  it('evalCondition 与 describeCondition 支持 clock（progress/countdown/triggered）与 faction（standing/status）', () => {
    const adv = buildStrategicAdventure();
    const c = createCampaign('group:4001', adv, 1000);

    // 1) progress 时钟条件（按 current）
    expect(evalCondition(c, adv, { clock: 'dragon-threat', min: 2 })).toBe(false);
    expect(evalCondition(c, adv, { clock: 'dragon-threat', max: 0, triggered: false })).toBe(true);
    tickClock(c, 'dragon-threat', 3, 2000);
    expect(evalCondition(c, adv, { clock: 'dragon-threat', min: 2, max: 4 })).toBe(true);
    expect(evalCondition(c, adv, { clock: 'dragon-threat', triggered: true })).toBe(false);
    tickClock(c, 'dragon-threat', 3, 3000);
    expect(evalCondition(c, adv, { clock: 'dragon-threat', triggered: true })).toBe(true);

    // 2) countdown 时钟条件（按 remaining）
    expect(evalCondition(c, adv, { clock: 'spider-ritual', min: 3 })).toBe(true);
    tickClock(c, 'spider-ritual', 2, 4000);
    expect(evalCondition(c, adv, { clock: 'spider-ritual', max: 1 })).toBe(true);
    expect(evalCondition(c, adv, { clock: 'spider-ritual', min: 2 })).toBe(false);

    // 3) faction 条件（好感区间、单态势与多态势数组）
    expect(evalCondition(c, adv, { faction: 'harpers', minStanding: 0, status: 'neutral' })).toBe(true);
    expect(evalCondition(c, adv, { faction: 'harpers', minStanding: 3 })).toBe(false);
    updateFaction(c, adv, { id: 'harpers', delta: 5, status: 'allied' }, 5000);
    expect(evalCondition(c, adv, {
      all: [
        { faction: 'harpers', minStanding: 5, status: ['friendly', 'allied'] },
        { clock: 'dragon-threat', triggered: true },
      ],
    })).toBe(true);
    expect(evalCondition(c, adv, { faction: 'harpers', maxStanding: 4 })).toBe(false);

    // 4) describeCondition 可读中文说明
    expect(describeCondition(adv, { clock: 'dragon-threat', min: 4, triggered: false })).toBe('时钟 白龙威胁(≥4、未触发)');
    expect(describeCondition(adv, { faction: 'harpers', minStanding: 5, status: ['friendly', 'allied'] }))
      .toBe('势力 竖琴手同盟(好感≥5、态势为友善/同盟)');
  });
});
