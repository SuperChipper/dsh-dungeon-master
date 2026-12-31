import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readPrepQueueFile } from './adaptation.ts';
import { AdventureLibrary } from './adventure.ts';
import { CampaignStore, playerStatus, setCharacterAbsent, upsertCharacter } from './campaign.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { registerDndTools } from '../plugins/dnd/dnd-tools.ts';
import { preparationLines } from './session-recovery.ts';
import { DndToolScope, PAUSED_DND_TOOLS } from '../plugins/dnd/tool-scope.ts';
import { CONSULT_READONLY_TOOLS, type DndToolDefinition, type DndToolView } from './tool-views.ts';
import { createConsultToolGuard } from '../plugins/dnd/index.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeJson(path: string, data: unknown): void {
  writeFileSync(path, JSON.stringify(data, null, 2), 'utf8');
}

function buildAdaptationFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dnd-adapt-tools-'));
  tempDirs.push(root);
  const advRoot = join(root, 'adventures');
  const baseDir = join(advRoot, 'base-lmop');
  const campDir = join(advRoot, 'frost-remix');

  mkdirSync(join(baseDir, 'text-zh'), { recursive: true });
  mkdirSync(join(campDir, 'adaptation'), { recursive: true });
  mkdirSync(join(campDir, 'sites'), { recursive: true });

  writeFileSync(
    join(baseDir, 'text-zh', '01-town.md'),
    '# 凡达林镇\n## 镇长哈宾\n原书设定：哈宾是个胆小怕事的普通镇长。\n## 冰龙古冢\n荒原上的古冢，原书推荐 4-5 级前往。\n',
    'utf8',
  );
  writeJson(join(baseDir, 'adventure.json'), {
    id: 'base-lmop',
    name: '底座模组',
    truth: ['原书秘密'],
    hook: '原书开场',
    start: 'town-square',
    chapters: [{ id: 'ch1', name: '第一章', mode: 'sandbox', goal: '探索边镇' }],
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
            playerView: '广场中央立着风雪侵蚀的石碑。',
            dmNotes: '起始安全区。',
            exits: [],
          },
        ],
      },
      {
        id: 'old-owl-well',
        name: '老猫头鹰井',
        chapter: 'ch1',
        entry: 'well-courtyard',
        rooms: [
          {
            id: 'well-courtyard',
            name: '井院',
            x: 0,
            y: 0,
            w: 4,
            h: 3,
            playerView: '破败哨塔院落。',
            dmNotes: '原书亡灵据点。',
            exits: [],
          },
        ],
      },
    ],
    npcs: [
      {
        id: 'harbin',
        name: '哈宾镇长',
        aliases: ['Harbin Wester'],
        role: '凡达林镇长',
        look: '裹着皮裘的胖男人',
        motive: '息事宁人',
        home: { room: 'town-square' },
        attitude: 'indifferent',
        knows: [],
      },
      {
        id: 'hamun',
        name: '哈蒙·科斯特',
        aliases: ['Hamun Kost'],
        role: '红袍探险者',
        look: '光头刺青旅者',
        motive: '挖掘废墟',
        home: { room: 'well-courtyard' },
        attitude: 'indifferent',
        knows: [],
      },
    ],
    leads: [],
    quests: [],
    flags: [{ id: 'base_flag', label: '底座标记' }],
  });

  writeFileSync(
    join(campDir, 'adaptation', '01-canon.md'),
    '# 改编核心设定\n## 哈宾镇长\n改编设定：哈宾镇长其实是竖琴手的秘密线人，表面装怂实则暗中收集白龙情报。\n## 冰龙古冢\n改编后可供 3-5 级队伍试探，入口有冻伤风雪预警。\n',
    'utf8',
  );
  writeJson(join(campDir, 'adaptation.json'), {
    id: 'frost-remix',
    name: '北境双线改编版',
    summary: '把白龙威胁与城镇暗线拧成一条主线',
    notes: ['哈宾改为竖琴手线人', '裁剪老猫头鹰井支线'],
    bases: [{ id: 'base-lmop', label: '失落矿坑底座' }],
    exclude: {
      npcs: [{ id: 'hamun', name: '哈蒙·科斯特', aliases: ['Hamun Kost'], reason: '与白龙主线无关，本战役已合并删去' }],
      sites: [{ id: 'old-owl-well', name: '老猫头鹰井', reason: '支线过多，已裁剪' }],
    },
    entities: [
      {
        canonicalId: 'harbin',
        kind: 'npc',
        name: '哈宾镇长',
        aliases: ['Harbin Wester', '老哈宾'],
        sources: [{ book: 'base-lmop', ref: 'harbin' }],
        canonNote: '实为竖琴手潜伏线人，绝非普通胆小鬼。',
        override: { motive: '暗中向小队传递白龙情报' },
      },
      {
        canonicalId: 'harpers',
        kind: 'faction',
        name: '竖琴手同盟',
        aliases: ['The Harpers', '弹琴密探'],
        sources: [{ book: 'base-lmop', ref: 'harper-net' }],
      },
    ],
    overrides: {
      npcs: {
        harbin: { motive: '暗中向小队传递白龙情报' },
      },
    },
    flags: [
      { id: 'scouts_seen', label: '白龙斥候现身' },
      { id: 'supply_raided', label: '补给线遭劫' },
      { id: 'ritual_done', label: '仪式完成' },
    ],
    clocks: [
      {
        id: 'dragon-threat',
        name: '白龙威胁',
        effect: '白龙亲自俯冲袭击城镇外围',
        mode: 'progress',
        cadence: 'manual',
        total: 6,
        milestones: [
          { at: 2, text: '商队在北路目击白龙掠影', setFlags: ['scouts_seen'] },
          { at: 4, text: '补给车队遭劫', setFlags: ['supply_raided'] },
        ],
        notes: '高调行动推进',
      },
      {
        id: 'dawn-ritual',
        name: '黎明仪式',
        effect: '邪教完成献祭',
        mode: 'countdown',
        cadence: 'long_rest',
        total: 1,
        setFlags: ['ritual_done'],
      },
    ],
    factions: [
      {
        id: 'harpers',
        name: '竖琴手同盟',
        aliases: ['The Harpers'],
        summary: '北境地下情报网',
        goal: '遏制白龙与红袍帮',
        standing: 0,
        minStanding: -10,
        maxStanding: 10,
        tiers: { '-5': '封锁情报', '5': '提供安全屋' },
        status: 'neutral',
        notes: '观望中',
      },
    ],
    sites: [
      {
        id: 'dragon-barrow',
        name: '冰龙古冢',
        status: 'outline',
        recommendedLevels: { min: 4, max: 5 },
        sourceRef: { book: 'doip', chapter: 'Dragon Barrow', notes: 'P54 屠龙剑古冢' },
        chapter: 'ch1',
        summary: '荒原上的屠龙英雄古冢。',
        entry: '',
        rooms: [],
      },
    ],
    routes: [{ from: 'phandalin', to: 'dragon-barrow', days: 2 }],
  });

  const libLogger = { info: vi.fn(), warn: (m: string) => { if (m.includes('加载失败')) throw new Error(m); }, debug: vi.fn(), error: vi.fn() };
  const service = new DndService({
    store: new CampaignStore(join(root, 'campaigns')),
    library: new AdventureLibrary({ adventures: advRoot }, libLogger),
    mapDir: root,
    cwd: root,
    roller: () => 10,
  });
  const key = 'group:G-ADAPT';
  service.start(key, 'frost-remix', false);
  service.store.update(key, (c) => {
    upsertCharacter(c, { name: '艾琳', kind: 'pc', level: 2, playerId: 'P1' });
    upsertCharacter(c, { name: '布洛克', kind: 'pc', level: 3, playerId: 'P2' });
    upsertCharacter(c, { name: '缺席法师', kind: 'pc', level: 9, playerId: 'P3' });
    setCharacterAbsent(c, '缺席法师', true);
  });

  const fullTools = new Map<string, DndToolDefinition>();
  const overlayTools = new Map<string, DndToolDefinition>();
  const denyMasks: Array<readonly string[]> = [];
  let view: DndToolView = 'full';
  let consulting = false;
  const agent = {
    id: 'main-agent',
    ctx: {
      get: (svcName: string) => (svcName === 'tools'
        ? {
          get: (name: string) => fullTools.get(name),
          register: (def: DndToolDefinition) => {
            overlayTools.set(def.name, def);
            return () => { if (overlayTools.get(def.name) === def) overlayTools.delete(def.name); };
          },
          restrict: ({ deny }: { deny: readonly string[] }) => {
            denyMasks.push(deny);
            return () => {
              const idx = denyMasks.indexOf(deny);
              if (idx >= 0) denyMasks.splice(idx, 1);
            };
          },
        }
        : undefined),
    },
  };
  const record = { sessionKey: key, sessionId: 'sess-adapt', agent, recentSenders: [{ id: 'P1', at: Date.now() }] };
  const combatChild = { agent: { id: 'combat-child' } };
  const manager = {
    findByAgent: (a: unknown) => (a === agent ? record : undefined),
    combatAgents: {
      current: (k: string) => (consulting && k === key ? combatChild : undefined),
      isConsulting: (k: string, a: unknown) => consulting && k === key && a === agent,
      isChild: () => false,
    },
  };
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  registerDndTools(
    { get: () => ({ register: (d: DndToolDefinition) => fullTools.set(d.name, d) }) } as never,
    { service, manager: manager as never, logger, sendImage: vi.fn() },
  );

  const scope = new DndToolScope(service, [...fullTools.keys()], logger, () => view);
  const visible = () => new Map(
    [...fullTools]
      .filter(([name]) => denyMasks.every((deny) => !deny.includes(name)))
      .concat([...overlayTools]),
  );
  const call = async (name: string, args: object = {}) => {
    const res = await visible().get(name)!.execute(args, { agent } as never) as { text: string };
    return res.text;
  };
  const callFull = async (name: string, args: object = {}) => {
    const res = await fullTools.get(name)!.execute(args, { agent } as never) as { text: string };
    return res.text;
  };

  return {
    root,
    advRoot,
    campDir,
    service,
    key,
    agent,
    record,
    scope,
    visible,
    call,
    callFull,
    setView: (next: DndToolView) => { view = next; },
    setConsulting: (next: boolean) => { consulting = next; },
    manager,
  };
}

describe('Slice 3 改编集成工具链路', () => {
  it('dnd_clock 支持 mode/key/milestones/负步/set/list 与温和 flag 落盘，dnd_rest 自动结算 setFlags 且支持 dnd_undo 原子回滚', async () => {
    const t = buildAdaptationFixture();

    // list 展示完整进度与里程碑
    const listed = await t.call('dnd_clock', { action: 'list' });
    expect(listed).toContain('[dragon-threat]');
    expect(listed).toContain('进度 0/6');
    expect(listed).toContain('里程碑：@2/6:商队在北路目击白龙掠影(flag:scouts_seen)；@4/6');

    // add 自定义 progress 时钟
    const added = await t.call('dnd_clock', {
      action: 'add',
      key: 'custom-probe',
      name: '秘密调查',
      effect: '暴露身份',
      mode: 'progress',
      ticks: 4,
      initial: 1,
      cadence: 'manual',
      milestones: [{ at: 2, text: '守卫起疑', setFlags: ['base_flag'] }],
      notes: '注意隐蔽',
    });
    expect(added).toContain('[custom-probe]');
    expect(added).toContain('进度 1/4');

    // steps=0 禁止
    await expect(t.call('dnd_clock', { action: 'tick', key: 'dragon-threat', steps: 0 })).rejects.toThrow(/不能为 0/);

    // 模拟时钟里程碑与休息时钟附带未声明 flag：已声明落盘写日志，未声明给温和告警不炸断
    t.service.store.update(t.key, (c) => {
      const threat = c.clocks!.find((ck) => ck.key === 'dragon-threat')!;
      threat.milestones![1]!.setFlags = ['supply_raided', 'undeclared_flag_x'];
      const ritual = c.clocks!.find((ck) => ck.key === 'dawn-ritual')!;
      ritual.setFlags = ['ritual_done', 'undeclared_rest_flag'];
    });

    // tick +4 跨过 @2(scouts_seen) 与 @4(supply_raided + undeclared_flag_x)：已声明落盘写日志，未声明给温和告警不炸断
    const tickRes = await t.call('dnd_clock', { action: 'tick', key: 'dragon-threat', steps: 4 });
    expect(tickRes).toContain('进度 0 → 4/6');
    expect(tickRes).toContain('flag +scouts_seen');
    expect(tickRes).toContain('flag +supply_raided');
    expect(tickRes).toContain('未在模组 flags 声明的「undeclared_flag_x」');
    const cAfterTick = t.service.store.load(t.key)!;
    expect(cAfterTick.flags).toContain('scouts_seen');
    expect(cAfterTick.flags).toContain('supply_raided');
    expect(cAfterTick.flags).not.toContain('undeclared_flag_x');
    expect(cAfterTick.log.some((l) => l.includes('flag +scouts_seen'))).toBe(true);

    // 负步推回 -3 再 set 到 4：不重复触发已达成的里程碑
    const rewindRes = await t.call('dnd_clock', { action: 'tick', key: 'dragon-threat', steps: -3 });
    expect(rewindRes).toContain('回退 3 格，当前进度 1/6');
    const setRes = await t.call('dnd_clock', { action: 'set', key: 'dragon-threat', value: 4 });
    expect(setRes).toContain('此前已触发过');

    // dnd_rest 长休推进倒计时时钟并自动落盘声明的 ritual_done，未声明 flag 温和告警
    const restRes = await t.call('dnd_rest', { kind: 'long' });
    expect(restRes).toContain('黎明仪式');
    expect(restRes).toContain('flag +ritual_done');
    expect(restRes).toContain('undeclared_rest_flag');
    expect(t.service.store.load(t.key)!.flags).toContain('ritual_done');

    // dnd_undo 原子回滚长休：ritual_done 与时钟状态一并撤回
    await t.call('dnd_undo', { action: 'undo', steps: 1 });
    const cAfterUndo = t.service.store.load(t.key)!;
    expect(cAfterUndo.flags).not.toContain('ritual_done');

    // playerStatus 严格不泄露时钟与势力
    const pText = playerStatus(cAfterUndo, t.service.require(t.key).adventure, 'P1');
    expect(pText).not.toContain('白龙威胁');
    expect(pText).not.toContain('竖琴手');
  });

  it('dnd_faction 支持 list/show/update/adjust/note（含停团、日志与 undo），且咨询期仅放行只读、硬拦截写操作', async () => {
    const t = buildAdaptationFixture();
    expect(PAUSED_DND_TOOLS).toContain('dnd_faction');
    expect(CONSULT_READONLY_TOOLS).toContain('dnd_faction');

    // 1) 开团读写 + 别名解析 + undo
    const listText = await t.call('dnd_faction', { action: 'list' });
    expect(listText).toContain('竖琴手同盟(harpers)');
    const showAlias = await t.call('dnd_faction', { action: 'show', id: '弹琴密探' });
    expect(showAlias).toContain('竖琴手同盟');

    const adjusted = await t.call('dnd_faction', {
      action: 'adjust',
      id: 'The Harpers',
      delta: 5,
      status: 'friendly',
      reason: '救出线人',
    });
    expect(adjusted).toContain('好感 0 → +5');
    expect(adjusted).toContain('提供安全屋');
    expect(t.service.store.load(t.key)!.log.some((l) => l.includes('竖琴手同盟'))).toBe(true);

    const noted = await t.call('dnd_faction', {
      action: 'note',
      id: 'harpers',
      notes: '同意开放密道',
      append: true,
    });
    expect(noted).toContain('观望中；同意开放密道');

    await t.call('dnd_undo', { action: 'undo', steps: 1 });
    expect(t.service.store.load(t.key)!.factions!.harpers!.notes).toBe('观望中');

    // 2) 停团期：dnd_faction 可见且允许 update/list/show
    t.service.stop(t.key);
    t.scope.sync(t.record);
    expect(t.visible().has('dnd_faction')).toBe(true);
    const pausedUpdated = await t.call('dnd_faction', {
      action: 'update',
      id: 'harpers',
      standing: 6,
      status: 'allied',
    });
    expect(pausedUpdated).toContain('同盟');

    // 3) 恢复开团进入战斗咨询期（consult）：tool-views + recordOf + createConsultToolGuard 均只放行 list/show、硬拦截写操作
    t.service.start(t.key, undefined, false);
    t.setConsulting(true);
    t.setView('consult');
    t.scope.sync(t.record);

    const guard = createConsultToolGuard({
      findByAgent: (a) => t.manager.findByAgent(a as never),
      isConsulting: (k, a) => t.manager.combatAgents.isConsulting(k, a),
    });

    expect(guard({ name: 'dnd_faction', arguments: { action: 'list' }, agent: t.agent })).toBeUndefined();
    expect(guard({ name: 'dnd_faction', arguments: { action: 'show', id: 'harpers' }, agent: t.agent })).toBeUndefined();
    expect(guard({ name: 'dnd_faction', arguments: { action: 'update', id: 'harpers', standing: 10 }, agent: t.agent })).toMatch(/严禁修改/);
    expect(guard({ name: 'dnd_faction', arguments: { action: 'adjust', id: 'harpers', delta: 1 }, agent: t.agent })).toMatch(/严禁修改/);
    expect(guard({ name: 'dnd_faction', arguments: { action: 'note', id: 'harpers', notes: 'x' }, agent: t.agent })).toMatch(/严禁修改/);

    const consultList = await t.call('dnd_faction', { action: 'list' });
    expect(consultList).toContain('竖琴手同盟');
    const consultShow = await t.call('dnd_faction', { action: 'show', id: 'harpers' });
    expect(consultShow).toContain('好感 +6');
    await expect(t.call('dnd_faction', { action: 'update', id: 'harpers', status: 'hostile' })).rejects.toThrow(/只读查询势力表/);
    await expect(t.callFull('dnd_faction', { action: 'adjust', id: 'harpers', delta: 2 })).rejects.toThrow(/战斗代理主持/);

    // 咨询期 dnd_lookup(kind="faction"|"adaptation"|"source") 也只读可用
    expect(await t.call('dnd_lookup', { kind: 'faction', id: 'harpers' })).toContain('竖琴手同盟');
    expect(await t.call('dnd_lookup', { kind: 'adaptation' })).toContain('把白龙威胁与城镇暗线拧成一条主线');
  });

  it('dnd_lookup 接入多底座 source/faction/adaptation、改编覆写提示与已裁剪实体明确提示', async () => {
    const t = buildAdaptationFixture();

    // kind="source" 传入 { dir, sourceDirs, adaptation }：优先改编层文档并置顶【改编覆写优先】
    const srcRes = await t.call('dnd_lookup', { kind: 'source', query: '哈宾镇长' });
    expect(srcRes).toContain('【改编覆写优先】');
    expect(srcRes).toContain('adaptation/01-canon.md');
    expect(srcRes).toContain('竖琴手的秘密线人');

    // kind="npc" 命中活跃改编实体显示覆写提示；命中已裁剪实体返回【本战役已裁剪/移除】及原因
    const harbinCard = await t.call('dnd_lookup', { kind: 'npc', id: 'Harbin Wester' });
    expect(harbinCard).toContain('【改编覆写/统一设定】');
    expect(harbinCard).toContain('竖琴手潜伏线人');

    const excludedNpc = await t.call('dnd_lookup', { kind: 'npc', id: 'hamun' });
    expect(excludedNpc).toContain('【本战役已裁剪/移除】');
    expect(excludedNpc).toContain('与白龙主线无关');

    // kind="site" 与 "room" 命中已裁剪场景返回裁剪说明；命中 outline 场景显示推荐等级与 sourceRef
    const excludedSite = await t.call('dnd_lookup', { kind: 'site', id: 'old-owl-well' });
    expect(excludedSite).toContain('【本战役已裁剪/移除】');
    expect(excludedSite).toContain('支线过多');

    const excludedRoom = await t.call('dnd_lookup', { kind: 'room', id: '老猫头鹰井' });
    expect(excludedRoom).toContain('【本战役已裁剪/移除】');

    const outlineSite = await t.call('dnd_lookup', { kind: 'site', id: 'dragon-barrow' });
    expect(outlineSite).toContain('大纲占位场景（outline）');
    expect(outlineSite).toContain('4-5 级');
    expect(outlineSite).toContain('doip');

    // kind="adaptation" 支持按实体 ID/别名查详情
    const adaptEntity = await t.call('dnd_lookup', { kind: 'adaptation', id: '老哈宾' });
    expect(adaptEntity).toContain('base-lmop:harbin');
    expect(adaptEntity).toContain('竖琴手潜伏线人');
  });

  it('dnd_move 抵达 outline 场景不拦截并输出含均级/推荐等级/sourceRef 的软提醒；dnd_prepare 联动 prep-queue.json 与脱敏宿主提示', async () => {
    const t = buildAdaptationFixture();

    // 1) dnd_move 进入 outline 场景：不阻断，且输出含在场均级 (2+3)/2=2.5 (2人) vs 4-5 级 + sourceRef + 指引
    const moved = await t.call('dnd_move', { room: 'dragon-barrow' });
    expect(moved).toContain('进入「冰龙古冢（入口）」');
    expect(moved).toContain('【DM · 未精拆大纲副本（outline）】');
    expect(moved).toContain('全队均级 2.5（在场 PC 2 人）vs 推荐等级 4-5 级');
    expect(moved).toContain('doip');
    expect(moved).toContain('dnd_lookup(kind="source")');
    expect(moved).toContain('unpack_targets=["dragon-barrow"]');

    // 2) dnd_prepare(show) 透出改编清单、势力表、outline 预警与 saved() 零额外写盘
    t.service.stop(t.key);
    const campFile = join(t.root, 'campaigns', 'group_G-ADAPT.json');
    const mtimeBeforeSaved = statSync(campFile).mtimeMs;
    expect(t.service.saved(t.key)).toBeDefined();
    expect(statSync(campFile).mtimeMs).toBe(mtimeBeforeSaved);

    const shown = await t.call('dnd_prepare', { action: 'show' });
    expect(shown).toContain('【改编战役底座】');
    expect(shown).toContain('【DM · 势力表（dnd_faction）】');
    expect(shown).toContain('【DM · 大纲待精拆副本预警（outline）】');
    expect(shown).toContain('冰龙古冢(dragon-barrow)');
    // stop() 会归队全部暂离 PC（含 9 级法师），此时 3 人均级为 (2+3+9)/3 = 4.7
    expect(shown).toContain('当前均级 4.7（3 人）vs 推荐 4-5 级');

    const shownBrief = await t.call('dnd_prepare', { action: 'show', brief: true });
    expect(shownBrief).toContain('【DM · 势力表（dnd_faction）】');
    expect(shownBrief).toContain('【DM · 大纲待精拆副本预警（outline）】');

    // 3) dnd_prepare(save, unpack_targets, adaptation_notes) 原子写入团档 + prep-queue.json，并返回脱敏宿主提示指令（绝不点名未揭示地名）
    const saveRes = await t.call('dnd_prepare', {
      action: 'save',
      plan: '下场若小队继续深入古冢，先按当前均级调整守卫压力。',
      unpack_targets: ['dragon-barrow'],
      adaptation_notes: '队伍 3 人均级 4.7，按推荐微调古冢遭遇。',
    });
    expect(saveRes).toContain('已同步镜像写入 prep-queue.json');
    expect(saveRes).toContain('脱敏宿主轻提示');
    expect(saveRes).toContain('📌 宿主提醒');
    expect(saveRes).not.toContain('冰龙古冢');
    expect(saveRes).not.toContain('dragon-barrow');

    const queue = readPrepQueueFile(t.campDir);
    expect(queue?.entries).toHaveLength(1);
    expect(queue!.entries[0]).toMatchObject({
      campaignKey: t.key,
      adventureId: 'frost-remix',
      unpackTargets: ['dragon-barrow'],
      adaptationNotes: '队伍 3 人均级 4.7，按推荐微调古冢遭遇。',
      partySnapshot: { averageLevel: 4.7, partySize: 3 },
      status: 'pending',
    });

    // session-recovery.ts 的 preparationLines 紧凑展示待精拆目标与改编备注
    const campAfterSave = t.service.store.load(t.key)!;
    const prepLines = preparationLines(campAfterSave).join('\n');
    expect(prepLines).toContain('待精拆目标：dragon-barrow');
    expect(prepLines).toContain('改编/调难备注：队伍 3 人均级 4.7');

    // 4) 热替换 sites/dragon-barrow.json 后重启/active()：reconcileAdventureState 自动把 dragon-barrow-entry 迁移至 barrow-gate
    writeJson(join(t.campDir, 'sites', 'dragon-barrow.json'), {
      id: 'dragon-barrow',
      name: '冰龙古冢',
      status: 'unpacked',
      chapter: 'ch1',
      entry: 'barrow-gate',
      rooms: [
        {
          id: 'barrow-gate',
          name: '古冢石门',
          x: 0,
          y: 0,
          w: 4,
          h: 3,
          playerView: '刻着古龙符文的厚重石门。',
          dmNotes: '精拆入口。',
          exits: [],
        },
      ],
    });
    const rawCampBeforeStart = JSON.parse(readFileSync(campFile, 'utf8')) as { currentRoom: string };
    expect(rawCampBeforeStart.currentRoom).toBe('dragon-barrow-entry');

    const resumed = t.service.start(t.key, undefined, false);
    expect(resumed.campaign.currentRoom).toBe('barrow-gate');
    expect(t.service.store.load(t.key)!.currentRoom).toBe('barrow-gate');

    // 5) DM_RULES / PAUSED_RULES / buildEndPreparationPrompt 守则已包含新工具与脱敏提醒约定
    const dmRules = t.service.promptSections(t.key).find((s) => s.name === 'qqbot:dnd-dm')!.text;
    expect(dmRules).toContain('dnd_faction');
    expect(dmRules).toContain('countdown/progress');
    expect(dmRules).toContain('outline');
    expect(dmRules).toContain('脱敏宿主轻提示');

    const endPrompt = t.service.buildEndPreparationPrompt(t.key);
    expect(endPrompt).toContain('unpack_targets');
    expect(endPrompt).toContain('prep-queue.json');
    expect(endPrompt).toContain('脱敏宿主轻提示');

    t.service.stop(t.key);
    const pausedRules = t.service.promptSections(t.key).find((s) => s.name === 'qqbot:dnd-paused')!.text;
    expect(pausedRules).toContain('dnd_faction');
    expect(pausedRules).toContain('prep-queue.json');
    expect(pausedRules).toContain('脱敏宿主轻提示');
  });
});
