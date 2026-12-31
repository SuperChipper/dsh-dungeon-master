import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type Adventure, AdventureLibrary } from './adventure.ts';
import {
  CampaignStore,
  armorClass,
  changeCondition,
  playerStatus,
  requireCharacter,
  summarize,
  summarizeCombat,
  upsertCharacter,
} from './campaign.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { registerDndTools } from '../plugins/dnd/dnd-tools.ts';
import { type DndToolDefinition } from './tool-views.ts';
import { PAUSED_DND_TOOLS } from '../plugins/dnd/tool-scope.ts';
import { COMBAT_TOOLS } from '../plugins/dnd/combat-agent.ts';
import { ACK, DndTurnButtons } from '../plugins/dnd/turn-buttons.ts';
import { encodeButtonData } from '../features/button-utils.ts';

function buildTestAdventure(): Adventure {
  return {
    id: 'test-keep',
    name: '测试堡垒',
    truth: ['地精占据了堡垒大厅与侧厅。'],
    hook: '你们抵达堡垒门外。',
    start: 'hall',
    chapters: [{ id: 'ch1', name: '堡垒', mode: 'dungeon', goal: '清剿堡垒', dmGuide: '注意邻室守卫联动。' }],
    flags: [{ id: 'alarm_rung', label: '警报已响' }],
    leads: [],
    quests: [],
    npcs: [
      {
        id: 'envoy',
        name: '变形怪信使',
        role: '在密室谈价钱的信使',
        look: '披着斗篷的身影',
        motive: '见势不妙就撤',
        home: { room: 'sanctum' },
        attitude: 'hostile',
        knows: [],
      },
    ],
    sites: [
      {
        id: 'keep',
        name: '废堡',
        entry: 'hall',
        rooms: [
          {
            id: 'hall',
            name: '主厅',
            x: 0,
            y: 0,
            w: 4,
            h: 4,
            playerView: '宽敞的石厅。',
            dmNotes: '打斗超过 2 轮会惊动东侧营房。',
            exits: [
              { to: 'barracks', label: '东门' },
              { to: 'sanctum', label: '北侧暗门', hidden: true },
            ],
            encounter: [
              { name: '地精哨兵', count: 1, hp: 12, ac: 13, initBonus: 2, attackBonus: 4, damage: '1d6+2' },
            ],
            triggers: [
              {
                id: 'horn_call',
                when: '守卫吹响号角求助',
                then: '两只恶狼破门冲入大厅！',
                set: ['alarm_rung'],
                spawn: [
                  { name: '恶狼', count: 2, hp: 11, ac: 13, initBonus: 2, attackBonus: 4, damage: '2d4+2' },
                ],
              },
            ],
          },
          {
            id: 'barracks',
            name: '东侧营房',
            x: 5,
            y: 0,
            w: 4,
            h: 4,
            playerView: '摆着草铺的营房。',
            dmNotes: '三只熊地精在此待命。',
            exits: [{ to: 'hall', label: '西门' }],
            encounter: [
              { name: '熊地精', count: 3, hp: 27, ac: 16, initBonus: 2, attackBonus: 4, damage: '2d8+2' },
            ],
          },
          {
            id: 'sanctum',
            name: '王之居所',
            x: 0,
            y: -5,
            w: 4,
            h: 4,
            playerView: '阴暗的石室。',
            dmNotes: '首领与信使在此。',
            exits: [{ to: 'hall', label: '南门' }],
          },
        ],
      },
    ],
  };
}

function setupTable(rollValue = 10) {
  const root = mkdtempSync(join(tmpdir(), 'dnd-dynamic-'));
  const advDir = join(root, 'adventures');
  mkdirSync(advDir, { recursive: true });
  const adv = buildTestAdventure();
  writeFileSync(join(advDir, `${adv.id}.json`), JSON.stringify(adv));
  const library = new AdventureLibrary({ adventures: advDir });
  const service = new DndService({
    store: new CampaignStore(root),
    library,
    mapDir: root,
    roller: () => rollValue,
  });
  const key = 'group:G1';
  service.start(key, adv.id, false);
  service.store.update(key, (c) => {
    upsertCharacter(c, {
      name: '战士',
      kind: 'pc',
      player: '阿强',
      playerId: 'P1',
      maxHp: 40,
      hp: 40,
      ac: 16,
      level: 5,
      abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 10, cha: 12 },
      skills: ['intimidation', 'persuasion'],
      weapons: [{ name: '长剑', damage: '1d8', ability: 'str' }],
    });
    upsertCharacter(c, {
      name: '法师',
      kind: 'pc',
      player: '小美',
      playerId: 'P2',
      maxHp: 28,
      hp: 28,
      ac: 13,
      level: 5,
      abilities: { str: 8, dex: 14, con: 12, int: 16, wis: 12, cha: 14 },
      skills: ['persuasion', 'insight'],
    });
    upsertCharacter(c, {
      name: '地精哨兵',
      kind: 'monster',
      room: 'hall',
      maxHp: 12,
      hp: 12,
      ac: 13,
      attackBonus: 4,
      damage: '1d6+2',
      initBonus: 0,
    });
    c.begun = true;
    c.spawned.push('hall');
  });

  const tools = new Map<string, DndToolDefinition>();
  const record = {
    sessionKey: key,
    scope: 'group' as const,
    peerId: 'G1',
    replyTarget: { scope: 'group' as const, targetId: 'G1' },
    agent: { whenIdle: () => Promise.resolve(), followup: vi.fn() },
    recentSenders: [{ id: 'P1', at: Date.now() }, { id: 'P2', at: Date.now() }],
  };
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const onTurnChange = vi.fn();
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
      onTurnChange,
    },
  );
  const call = async (name: string, args: object): Promise<string> => {
    const tool = tools.get(name);
    if (tool === undefined) throw new Error(`missing tool ${name}`);
    const res = await tool.execute(args, { agent: record.agent } as never) as { text?: string } | string;
    return typeof res === 'string' ? res : (res.text ?? '');
  };
  const load = () => service.store.load(key)!;
  return { service, adv, key, record, tools, call, load, onTurnChange, logger };
}

describe('世界/派系时钟（dnd_clock + dnd_rest 联动）', () => {
  it('停团期与开团期均可用，短休/长休按 cadence 自动结算，支持循环重置、undo 回滚且不泄露给玩家状态', async () => {
    expect(PAUSED_DND_TOOLS).toContain('dnd_clock');
    expect(COMBAT_TOOLS).toContain('dnd_clock');
    const t = setupTable();

    // 停团期备团登记时钟
    t.service.stop(t.key);
    const addedDaily = await t.call('dnd_clock', {
      action: 'add',
      name: '风道机关修复',
      effect: '已破坏的机关在次日黎明恢复运转',
      ticks: 1,
      cadence: 'long_rest',
      repeat: true,
    });
    expect(addedDaily).toContain('风道机关修复');
    expect(t.service.preparationContext(t.key, { brief: true })).toContain('风道机关修复');

    // 重新开团再挂一个短/长休两格时钟和一个仅短休时钟
    t.service.start(t.key, t.adv.id, false);
    await t.call('dnd_clock', {
      action: 'add',
      name: '堡垒巡逻换防',
      effect: '东侧营房派出巡逻队检查大厅',
      ticks: 2,
      cadence: 'any_rest',
    });
    await t.call('dnd_clock', {
      action: 'add',
      name: '短时毒雾消散',
      effect: '走廊残余毒雾散尽',
      ticks: 1,
      cadence: 'short_rest',
    });

    // DM 摘要可见，玩家状态绝不泄露
    const dmSum = summarize(t.load(), t.adv);
    expect(dmSum).toContain('世界时钟');
    expect(dmSum).toContain('风道机关修复');
    const pStatus = playerStatus(t.load(), t.adv, 'P1');
    expect(pStatus).not.toContain('世界时钟');
    expect(pStatus).not.toContain('风道机关修复');
    expect(pStatus).not.toContain('堡垒巡逻换防');

    // 一次短休：短时毒雾触发关闭；巡逻换防 2→1；长休机关不动
    const shortRes = await t.call('dnd_rest', { kind: 'short' });
    expect(shortRes).toContain('世界时钟到期');
    expect(shortRes).toContain('短时毒雾消散');
    expect(shortRes).toContain('堡垒巡逻换防');
    expect(shortRes).toContain('剩 1/2');
    expect(shortRes).not.toContain('已破坏的机关');

    // 一次长休：巡逻换防 1→0 触发并关闭；风道机关 1→0 触发并循环重置 1/1
    const longRes = await t.call('dnd_rest', { kind: 'long' });
    expect(longRes).toContain('风道机关修复');
    expect(longRes).toContain('循环重置 1/1');
    expect(longRes).toContain('堡垒巡逻换防');
    expect(longRes).toContain('一次性已结');

    // dnd_undo 回滚长休时时钟状态一并恢复
    await t.call('dnd_undo', { action: 'undo', steps: 1 });
    const afterUndo = await t.call('dnd_clock', { action: 'list' });
    expect(afterUndo).toContain('堡垒巡逻换防');
    expect(afterUndo).toContain('剩 1/2');
  });
});

describe('跨房间守卫上下文、轮次提醒与一键增援（alert / reinforce）', () => {
  it('开战与战斗代理交接展示本房触发器与邻室未探索守卫（无数值泄露），到轮次自动提醒并支持一键拉邻室怪防重刷', async () => {
    const t = setupTable(10);
    // 开战时直接登记第 2 轮增援提醒
    const started = await t.call('dnd_initiative', {
      action: 'start',
      alerts: [{ at_round: 2, text: '东侧营房的熊地精听到打斗声赶来增援', from_room: 'barracks' }],
    });
    expect(started).toContain('本房待触发事件与邻室守卫');
    expect(started).toContain('horn_call');
    expect(started).toContain('东侧营房');
    expect(started).toContain('熊地精×3');
    expect(started).toContain('变形怪信使');
    // 信息隔离：不出现邻室怪物 熊地精 的 AC 16 / HP 27 数值
    expect(started).not.toContain('HP 27');
    expect(started).not.toContain('27/27');
    expect(started).not.toContain('AC 16');

    // 战斗代理固定前缀同样拿到邻室守卫上下文
    const combatNotes = t.service.roomCombatNotes(t.key);
    expect(combatNotes).toContain('东侧营房');
    expect(combatNotes).toContain('horn_call');

    // 玩家视角不泄露轮次提醒
    expect(playerStatus(t.load(), t.adv, 'P1')).not.toContain('东侧营房的熊地精');
    const campaign = t.load();
    const reminder = (summary: string) => summary.split('\n').find(line => line.startsWith('待触发轮次提醒'));
    const dmReminder = reminder(summarize(campaign, t.adv));
    expect(dmReminder).toContain('东侧营房的熊地精');
    expect(reminder(summarizeCombat(campaign, t.adv))).toBe(dmReminder);
    expect(reminder(playerStatus(campaign, t.adv, 'P1'))).toBeUndefined();

    // 推进完第 1 轮（3 个参战者：法师/战士/地精哨兵，推进 3 次进入第 2 轮）
    let round2Out = '';
    for (let i = 0; i < 3; i++) {
      round2Out = await t.call('dnd_initiative', { action: 'next', dm_override: true });
    }
    expect(round2Out).toContain('第 2 轮战场提醒');
    expect(round2Out).toContain('东侧营房的熊地精听到打斗声赶来增援');

    // 一键从尚未探索的东侧营房拉 2 只熊地精增援（自动标记 barracks 已刷出，避免回头重刷）
    const reinforced = await t.call('dnd_initiative', {
      action: 'reinforce',
      from_room: 'barracks',
      participants: ['熊地精1', '熊地精2'],
    });
    expect(reinforced).toContain('跨房间增援（东侧营房 → 主厅）');
    expect(reinforced).toContain('熊地精1');
    expect(reinforced).toContain('熊地精2');
    const c = t.load();
    expect(c.spawned).toContain('barracks');
    expect(requireCharacter(c, '熊地精1').room).toBe('hall');
    expect(requireCharacter(c, '熊地精2').room).toBe('hall');
    expect(requireCharacter(c, '熊地精3').room).toBe('barracks');

    // 通过 trigger 一键触发号角招来恶狼入战
    const hornRes = await t.call('dnd_initiative', {
      action: 'reinforce',
      trigger: 'horn_call',
    });
    expect(hornRes).toContain('恶狼1');
    expect(hornRes).toContain('恶狼2');
    expect(t.load().flags).toContain('alarm_rung');
    expect(t.load().firedTriggers).toContain('horn_call');
  });
});

describe('战中交涉暂停（pause / resume）与 5e 预备动作（ready）', () => {
  it('pause 保留站位与顺位、放行非当前回合玩家交涉检定、阻止攻击/移动与回合按钮推进，resume 恢复且 ready 在本人下回合到期', async () => {
    const t = setupTable(12);
    await t.call('dnd_initiative', { action: 'start' });
    // 摆好站位以便验证 pause 不丢站位
    await t.call('dnd_position', {
      action: 'set',
      placements: [
        { name: '战士', x: 1, y: 1 },
        { name: '法师', x: 1, y: 2 },
        { name: '地精哨兵', x: 3, y: 1 },
      ],
    });
    // 地精登记预备动作（人质挟持）
    const readyRes = await t.call('dnd_initiative', {
      action: 'ready',
      name: '地精哨兵',
      trigger: '任何人靠近 10 尺内',
      ready_action: '用匕首威胁俘虏',
    });
    expect(readyRes).toContain('已登记预备动作');
    expect(summarizeCombat(t.load(), t.adv)).toContain('预备动作（DM）');
    expect(playerStatus(t.load(), t.adv, 'P1')).not.toContain('用匕首威胁俘虏');

    // 进入交涉暂停态
    const paused = await t.call('dnd_initiative', {
      action: 'pause',
      reason: '地精哨兵举起武器喊话谈判',
    });
    expect(paused).toContain('战斗已暂歇');
    expect(playerStatus(t.load(), t.adv, 'P1')).toContain('交涉暂歇');

    // 暂停期间：两位玩家都可以不受回合顺位限制做游说/洞悉检定
    const persuade = await t.call('dnd_check', {
      character: '法师',
      type: 'skill',
      skill: '游说',
      dc: 12,
      declared_by: 'P2',
    });
    expect(persuade).toContain('法师');
    const intimidate = await t.call('dnd_check', {
      character: '战士',
      type: 'skill',
      skill: '威吓',
      dc: 12,
      declared_by: 'P1',
    });
    expect(intimidate).toContain('战士');

    // 暂停期间：禁止攻击、战术移动、推进回合，且回合结束按钮拒点
    await expect(t.call('dnd_check', {
      character: '战士',
      type: 'attack',
      target: '地精哨兵',
      weapon: '长剑',
      declared_by: 'P1',
    })).rejects.toThrow(/暂停交涉状态/);
    await expect(t.call('dnd_position', {
      action: 'move',
      name: '战士',
      to: '地精哨兵',
      declared_by: 'P1',
    })).rejects.toThrow(/暂停交涉状态/);
    await expect(t.call('dnd_initiative', { action: 'next', dm_override: true })).rejects.toThrow(/暂停交涉状态/);

    const buttons = new DndTurnButtons(
      t.service,
      {
        sessionKey: (_s: string, id: string) => `group:${id}`,
        getSessionRecord: () => t.record,
      } as never,
      { sendMarkdown: vi.fn().mockResolvedValue(undefined) },
      t.logger as never,
    );
    const currentActor = t.load().initiative!.order[t.load().initiative!.turn]!.name;
    const clickAck = buttons.handleInteraction({
      id: 'int-1',
      group_openid: 'G1',
      group_member_openid: 'P2',
      data: { resolved: { button_data: encodeButtonData({ t: 'dnd', a: 'end', n: currentActor, r: 1 }) } },
    } as never);
    expect(clickAck).toBe(ACK.duplicate);

    // 恢复战斗：原有站位与先攻表完好
    const resumed = await t.call('dnd_initiative', { action: 'resume' });
    expect(resumed).toContain('战斗恢复');
    expect(t.load().initiative?.positions?.['战士']).toEqual({ x: 1, y: 1, room: 'hall' });
    expect(t.load().initiative?.paused).toBeUndefined();

    // 推进到地精哨兵的回合时，其预备动作自动过期
    let sawExpired = false;
    for (let i = 0; i < 4; i++) {
      const out = await t.call('dnd_initiative', { action: 'next', dm_override: true });
      if (out.includes('地精哨兵 的预备动作已到期')) sawExpired = true;
    }
    expect(sawExpired).toBe(true);
    expect(t.load().initiative?.readied).toBeUndefined();
  });
});

describe('Boss 场景护盾节点（defense_mod.while_alive）与神话/半血转阶段（phase_shift）', () => {
  it('节点存活时 Boss 获得 AC 加值与伤害抗性，节点全毁后自动解除；神话特性在归零时清负面换二阶段血条且不吞半血爆发', async () => {
    const t = setupTable(15);

    // 注册场景护盾节点规则 + Boss 神话二阶段规则 + 半血触发规则
    const shieldRule = await t.call('dnd_rule', {
      action: 'define',
      scope: 'campaign',
      name: '符石护盾',
      passive: true,
      description: '场上存在存活的护盾符石时，AC+2 且全伤害抗性。',
      defense_mod: {
        ac_bonus: 2,
        resistant: ['*'],
        while_alive: ['护盾符石'],
      },
    });
    expect(shieldRule).toContain('绑节点:[护盾符石]');

    const mythicRule = await t.call('dnd_rule', {
      action: 'define',
      scope: 'campaign',
      name: '不灭魔核',
      passive: true,
      description: '归零时不死，清除负面状态并以满血进入二阶段，挂载炽炎姿态。',
      phase_shift: {
        trigger: 'zero_hp',
        restore_hp_formula: 'max_hp',
        temp_hp_formula: '10',
        clear_conditions: true,
        add_states: ['炽炎姿态'],
        note: '魔核碎裂，熔岩外壳剥落',
      },
    });
    expect(mythicRule).toContain('归零神话转阶段');

    await t.call('dnd_rule', {
      action: 'define',
      scope: 'campaign',
      name: '血怒狂躁',
      passive: true,
      phase_shift: {
        trigger: 'half_hp',
        temp_hp_formula: '8',
        add_states: ['狂躁'],
      },
    });

    // 建 Boss 卡与两块护盾符石节点卡
    t.service.store.update(t.key, (c) => {
      upsertCharacter(c, {
        name: '黑曜魔像',
        kind: 'monster',
        room: 'hall',
        maxHp: 30,
        hp: 30,
        ac: 15,
        traits: ['符石护盾', '不灭魔核'],
      });
      changeCondition(c, '黑曜魔像', '中毒', true);
      changeCondition(c, '黑曜魔像', '束缚', true);
      upsertCharacter(c, { name: '护盾符石1', kind: 'monster', room: 'hall', maxHp: 10, hp: 10, ac: 10 });
      upsertCharacter(c, { name: '护盾符石2', kind: 'monster', room: 'hall', maxHp: 10, hp: 10, ac: 10 });
      upsertCharacter(c, {
        name: '狂暴兽王',
        kind: 'monster',
        room: 'hall',
        maxHp: 40,
        hp: 40,
        ac: 14,
        traits: ['血怒狂躁'],
      });
    });

    // 1. 节点存活期间：Boss AC = 15 + 2 = 17，且全伤害抗性生效（10 伤害减半为 5）
    expect(armorClass(t.load(), requireCharacter(t.load(), '黑曜魔像'))).toBe(17);
    const dmgShielded = await t.call('dnd_apply', { target: '黑曜魔像', damage: 10, damage_type: '光耀' });
    expect(dmgShielded).toContain('符石护盾');
    expect(requireCharacter(t.load(), '黑曜魔像').hp).toBe(25);

    // 2. 摧毁一块符石后，另一块仍在，护盾保持
    await t.call('dnd_apply', { target: '护盾符石1', damage: 10 });
    expect(armorClass(t.load(), requireCharacter(t.load(), '黑曜魔像'))).toBe(17);

    // 3. 摧毁最后一块符石后，护盾自动失效：AC 回落 15，不再减伤
    await t.call('dnd_apply', { target: '护盾符石2', damage: 10 });
    expect(armorClass(t.load(), requireCharacter(t.load(), '黑曜魔像'))).toBe(15);

    // 4. 一记 43 点超高爆发直接打穿剩余 25 HP：触发神话二阶段（不死、清中毒/束缚、满血 30 + 10 临时 HP、挂炽炎姿态）
    expect(requireCharacter(t.load(), '黑曜魔像').conditions).toEqual(expect.arrayContaining(['中毒', '束缚']));
    const phaseOut = await t.call('dnd_apply', { target: '黑曜魔像', damage: 43, damage_type: '光耀' });
    expect(phaseOut).toContain('神话转阶段「不灭魔核」');
    expect(phaseOut).toContain('魔核碎裂，熔岩外壳剥落');
    const bossP2 = requireCharacter(t.load(), '黑曜魔像');
    expect(bossP2.conditions).not.toContain('死亡');
    expect(bossP2.conditions).not.toContain('中毒');
    expect(bossP2.conditions).not.toContain('束缚');
    expect(bossP2.conditions).toContain('炽炎姿态');
    expect(bossP2.hp).toBe(30);
    expect(bossP2.tempHp).toBe(10);

    // 5. 二阶段再次打穿（uses=1 已用尽）：正常死亡，不再无限锁血
    await t.call('dnd_apply', { target: '黑曜魔像', damage: 50, damage_type: '光耀' });
    expect(requireCharacter(t.load(), '黑曜魔像').conditions).toContain('死亡');

    // 6. 半血转阶段（half_hp）：不吞玩家爆发伤害（40 - 25 = 15），同时获得临时护盾与狂躁状态
    const halfOut = await t.call('dnd_apply', { target: '狂暴兽王', damage: 25, damage_type: '挥砍' });
    expect(halfOut).toContain('半血转阶段「血怒狂躁」');
    const warlord = requireCharacter(t.load(), '狂暴兽王');
    expect(warlord.hp).toBe(15);
    expect(warlord.tempHp).toBe(8);
    expect(warlord.conditions).toContain('狂躁');
  });
});
