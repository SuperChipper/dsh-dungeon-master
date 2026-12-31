import { validateFixture } from '../../tests/adventure-cli.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CANON_CARD_CHARS,
  type AdaptationManifest,
  adaptationSummaryLines,
  buildAdaptationAdventure,
  entityCanonNotesForText,
  findExcludedEntity,
  readPrepQueueFile,
  resolveAdventureImagePath,
  resolveEntityAlias,
  upsertPrepQueueEntry,
} from './adaptation.ts';
import {
  AdventureLibrary,
  FACTION_STATUSES,
  adventureImageWarnings,
  adventureWarnings,
  findNpc,
  findSite,
  loadAdventureFromDir,
  validateAdventure,
} from './adventure.ts';
import { planFog } from './book-map.ts';
import type { Campaign } from './campaign.ts';
import { MAX_SOURCE_CHARS, lookupModuleSource } from './source-lookup.ts';

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(resolve(filePath, '..'), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function writeText(filePath: string, text: string): void {
  mkdirSync(resolve(filePath, '..'), { recursive: true });
  writeFileSync(filePath, text, 'utf8');
}

/**
 * 构建临时合成的多底座测试夹具（不触碰仓库或本机真实商业模组目录）：
 * - base-a: 已拆 adventure.json 底座（主线详尽设定 + 玩家版地图 + 中文原书）
 * - base-b: 已拆 adventure.json 底座（含重名过场短条目 + 额外场景/任务 + 中英文原书）
 * - raw-lore: 纯原书资料底座（无 adventure.json，仅含 text-zh 与玩家版底图）
 */
function buildTempMultiBaseFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dnd-adapt-test-'));
  const advRoot = join(root, 'adventures');
  const baseA = join(advRoot, 'base-a');
  const baseB = join(advRoot, 'base-b');
  const rawLore = join(advRoot, 'raw-lore');
  const campaignDir = join(advRoot, 'remix-campaign');

  // ── base-a（已拆 adventure.json）──
  writeJson(join(baseA, 'adventure.json'), {
    id: 'base-a',
    name: '底座甲：矿镇迷案',
    truth: ['原书甲真相：黑鸦控制了北山矿洞。'],
    hook: '商队护送前往灰石镇。',
    start: 'town-square',
    chapters: [
      { id: 'ch-town', name: '灰石镇', mode: 'hub', goal: '打听失踪线索', dmGuide: '城镇引导' },
    ],
    flags: [
      { id: 'found-cave', label: '找到矿洞' },
    ],
    sites: [
      {
        id: 'greystone',
        name: '灰石镇',
        kind: 'hub',
        chapter: 'ch-town',
        summary: '原书甲详尽城镇设定：矿工聚集的边陲小镇。',
        entry: 'town-square',
        rooms: [
          { id: 'town-square', name: '镇广场', playerView: '繁忙的矿镇广场。', dmNotes: '甲版广场笔记。' },
          { id: 'stone-inn', name: '石炉旅店', playerView: '温暖的旅店。', dmNotes: '甲版旅店笔记。', npcs: ['mayor-a'] },
        ],
        maps: [
          { image: 'img/town-player.png', reveal: 'full', rooms: { 'town-square': [10, 10, 40, 40] } },
        ],
      },
    ],
    npcs: [
      {
        id: 'mayor-a',
        name: '镇长哈宾',
        aliases: ['Harbin Wester', '老哈宾'],
        role: '灰石镇详尽版镇长，掌管矿业账本并暗中害怕红帮。',
        look: '圆脸秃顶、满头大汗的中年商人，总攥着账本。',
        voice: '语速快，总爱反复清嗓子。',
        motive: '息事宁人保住镇子与自己的金库。',
        faction: 'town-guild',
        home: { room: 'stone-inn' },
        attitude: 'indifferent',
        knows: [
          { id: 'fact-a1', text: '北山矿洞藏着失踪的护卫队。', via: 'ask', set: ['found-cave'] },
          { id: 'fact-a2', text: '矿脉契约锁在镇长办公室铁箱里。', via: 'persuade', dc: 12 },
        ],
      },
      {
        id: 'cut-bandit',
        name: '过场强盗头子',
        aliases: ['Redcoat Boss', '红衣喽啰'],
        role: '将被改编层裁剪的支线反派。',
        look: '披着旧红披风。',
        motive: '收保护费。',
        home: { room: 'town-square' },
        attitude: 'hostile',
        knows: [],
      },
    ],
    factions: [
      {
        id: 'town-guild',
        name: '矿工行会',
        aliases: ['Miners Exchange'],
        summary: '原书甲详尽版行会，掌控矿石收购与本地情报。',
        standing: 0,
        minStanding: -10,
        maxStanding: 10,
        status: 'neutral',
      },
    ],
    leads: [],
    quests: [],
  });
  writeText(join(baseA, 'img', 'town-player.png'), 'png-stub');
  writeText(join(baseA, 'text-zh', '01-城镇.md'), [
    '# 灰石镇原书资料',
    '## 镇长哈宾 Harbin Wester',
    '原书甲中，镇长哈宾只是个胆小怕事的银行家，对白龙毫无准备。',
    '## 过场强盗头子',
    '原书甲里的普通街头恶霸。',
  ].join('\n'));

  // ── base-b（已拆 adventure.json，含重名/短过场条目）──
  writeJson(join(baseB, 'adventure.json'), {
    id: 'base-b',
    name: '底座乙：冰峰白龙',
    truth: ['原书乙真相：白龙盘踞冰峰堡。'],
    hook: '布告栏贴满悬赏。',
    start: 'hall-b',
    chapters: [
      { id: 'ch-dragon', name: '白龙阴影', mode: 'sandbox', goal: '应对白龙袭击', dmGuide: '沙盒委托' },
    ],
    flags: [
      { id: 'board-checked', label: '看过布告栏' },
    ],
    sites: [
      {
        id: 'greystone-b',
        name: '灰石镇',
        kind: 'hub',
        chapter: 'ch-dragon',
        summary: '短过场城镇描述',
        entry: 'hall-b',
        rooms: [
          { id: 'hall-b', name: '镇长门厅', playerView: '紧闭的木门。', dmNotes: '乙版门厅。', npcs: ['harbin-b'] },
        ],
      },
      {
        id: 'ice-peak',
        name: '冰峰前哨',
        chapter: 'ch-dragon',
        entry: 'ice-gate',
        rooms: [
          { id: 'ice-gate', name: '雪山口', x: 0, y: 0, w: 3, h: 3, playerView: '风雪呼啸。', dmNotes: '白龙爪印。', exits: [] },
        ],
      },
      {
        id: 'cut-ruin',
        name: '废弃小塔',
        chapter: 'ch-dragon',
        entry: 'cut-ruin-1',
        rooms: [
          { id: 'cut-ruin-1', name: '塔底', x: 0, y: 0, w: 2, h: 2, playerView: '空塔。', dmNotes: '', exits: [] },
        ],
      },
    ],
    npcs: [
      {
        id: 'harbin-b',
        name: '镇长哈宾',
        aliases: ['Townmaster Harbin'],
        // 刻意写极短的 3 行过场条目，用来验证绝不能覆盖主底座 base-a 的详尽描述
        role: '躲门后的过场镇长',
        look: '看不见脸',
        motive: '发悬赏',
        faction: 'guild-b',
        home: { room: 'hall-b' },
        attitude: 'friendly',
        knows: [
          { id: 'fact-a1', text: '重复 fact-id，绝不应覆盖主底座文本。', via: 'ask' },
          { id: 'fact-b1', text: '白龙最近袭击了北边农场。', via: 'ask', set: ['board-checked'] },
        ],
        offers: ['quest-dragon'],
      },
    ],
    factions: [
      {
        id: 'guild-b',
        name: '矿工行会',
        aliases: ['Guild B'],
        summary: '简短过场行会说明',
        status: 'wary',
      },
    ],
    leads: [],
    quests: [
      {
        id: 'quest-dragon',
        name: '调查冰峰前哨',
        giver: 'harbin-b',
        brief: '前往冰峰前哨侦察白龙行踪。',
        target: { site: 'ice-peak' },
        completeWhen: { visited: 'ice-peak' },
        reward: { gp: 100 },
      },
    ],
  });
  writeText(join(baseB, 'text-zh', '02-冰峰.md'), [
    '# 冰峰白龙原书中文',
    '## 冰峰白龙冰霜吐息',
    '白龙幼龙在冰峰山脊盘旋，吐息为锥形寒冰伤害。',
  ].join('\n'));
  writeText(join(baseB, 'text-en', '03-appendix.md'), [
    '# English Appendix',
    '## Secret Dragon Lair',
    'Only in English fallback text: Cryovain sleeps on the rooftop.',
  ].join('\n'));

  // ── raw-lore（纯原书资料底座，无 adventure.json）──
  writeText(join(rawLore, 'text-zh', '01-世界观补充.md'), [
    '# 剑湾补充志',
    '## 碎冰古碑',
    '纯原书资料底座独有设定：古碑刻着古代矮人盟誓。',
  ].join('\n'));
  writeText(join(rawLore, 'img', 'overworld-player.png'), 'png-stub');

  return { root, advRoot, baseA, baseB, rawLore, campaignDir };
}

describe('模组改编层（多只读底座、跨本去重、冲突拦截与热加载）', () => {
  it('显式保留已裁章节下的场景，清理失效关联，并保持底座、清单、覆写、本地文件的优先顺序', () => {
    const { campaignDir, advRoot, baseA } = buildTempMultiBaseFixture();
    const base = JSON.parse(readFileSync(join(baseA, 'adventure.json'), 'utf8'));
    base.quests = [{ id: 'q', name: '委托', giver: 'mayor-a' }];
    base.leads = [{ id: 'l', points: { quest: 'q' } }];
    writeJson(join(baseA, 'adventure.json'), base);
    const manifest = {
      bases: [{ id: 'base-a' }], include: { sites: ['base-a:greystone'] },
      exclude: { chapters: ['ch-town'], npcs: ['mayor-a'] },
      clocks: [{ id: 'c', name: '清单时钟' }],
      overrides: { clocks: { c: { id: '替换无效', name: '覆写时钟' } } },
    };
    writeJson(join(campaignDir, 'adaptation.json'), manifest);
    const read = () => buildAdaptationAdventure(campaignDir, { adventuresRoot: advRoot });
    const { rawAdventure: adv, adaptation } = read();
    expect(adv.sites?.[0]?.rooms.find(r => r.id === 'stone-inn')?.npcs).toEqual([]);
    expect(adv.quests).toEqual([]);
    expect(adv.leads).toEqual([]);
    expect(adv.clocks).toEqual([{ id: 'c', name: '覆写时钟' }]);
    expect(adaptation.manifest).toEqual(manifest);
    expect(adaptation.excluded.map(x => x.id)).toEqual(['ch-town', 'mayor-a']);
    writeJson(join(campaignDir, 'adventure.json'), { clocks: [{ id: 'c', name: '本地时钟' }] });
    expect(read().rawAdventure.clocks).toEqual([{ id: 'c', name: '本地时钟' }]);
  });

  it('未声明跨本同 ID 或同名 NPC/场景/势力时，加载直接硬报错拦截', () => {
    const { advRoot, campaignDir } = buildTempMultiBaseFixture();
    const conflictManifest: AdaptationManifest = {
      id: 'remix-campaign',
      name: '未去重冲突测试',
      bases: [{ id: 'base-a' }, { id: 'base-b' }],
    };
    writeJson(join(campaignDir, 'adaptation.json'), conflictManifest);
    expect(() => loadAdventureFromDir(campaignDir, { adventuresRoot: advRoot })).toThrow(/改编冲突.*灰石镇/);

    // 只归并场景但漏归并同名 NPC 哈宾：同样硬拦截
    conflictManifest.entities = [
      {
        canonicalId: 'greystone',
        kind: 'site',
        name: '灰石镇',
        sources: [{ book: 'base-a', ref: 'greystone' }, { book: 'base-b', ref: 'greystone-b' }],
      },
    ];
    writeJson(join(campaignDir, 'adaptation.json'), conflictManifest);
    expect(() => loadAdventureFromDir(campaignDir, { adventuresRoot: advRoot })).toThrow(/改编冲突.*镇长哈宾/);
  });

  it('显式 entities 归并严格遵守「primaryBook 主条目 → 其余底座仅补 aliases/knows/缺失字段 → override 最高优先」，后底座短条目不得覆盖详尽主条目', () => {
    const { advRoot, baseA, campaignDir } = buildTempMultiBaseFixture();
    const baseABefore = readFileSync(join(baseA, 'adventure.json'), 'utf8');

    const manifest: AdaptationManifest = {
      id: 'remix-campaign',
      name: '矿镇与白龙改编版',
      summary: '融合矿镇与白龙双线，镇长哈宾实为黑鸦线人。',
      notes: ['原书甲为主线，原书乙提供沙盒委托。'],
      bases: [
        { id: 'base-a', label: '矿镇原书' },
        { id: 'base-b', label: '白龙原书' },
        { id: 'raw-lore', label: '剑湾补充志' },
      ],
      exclude: {
        npcs: [{ id: 'cut-bandit', reason: '本桌砍掉街头收保护费支线' }],
        sites: ['cut-ruin'],
      },
      excludeReasons: {
        'cut-ruin': '节奏精简，合并进冰峰前哨',
      },
      entities: [
        {
          canonicalId: 'greystone',
          kind: 'site',
          name: '灰石镇',
          aliases: ['Phandalin', '灰石矿镇'],
          primaryBook: 'base-a',
          sources: [
            { book: 'base-a', ref: 'greystone' },
            { book: 'base-b', ref: 'greystone-b' },
          ],
          canonNote: '灰石镇已整合双线：镇广场与镇长门厅同属本镇，居民同时担忧矿洞失踪与白龙袭扰。',
        },
        {
          canonicalId: 'harbin-wester',
          kind: 'npc',
          name: '镇长哈宾·韦斯特',
          aliases: ['Harbin', '哈宾镇长', 'Wester'],
          primaryBook: 'base-a',
          sources: [
            { book: 'base-a', ref: 'mayor-a' },
            { book: 'base-b', ref: 'harbin-b' },
          ],
          canonNote: '改编设定：哈宾并非单纯胆小鬼，他已被黑鸦挟持家眷，刻意借白龙悬赏把冒险者支开。',
          override: {
            motive: '暗中拖延冒险者调查矿洞，同时设法救回被黑鸦扣押的家人。',
          },
        },
        {
          canonicalId: 'miners-guild',
          kind: 'faction',
          name: '灰石矿工行会',
          aliases: ['Miners Exchange'],
          primaryBook: 'base-a',
          sources: [
            { book: 'base-a', ref: 'town-guild' },
            { book: 'base-b', ref: 'guild-b' },
          ],
          canonNote: '行会会长哈莉亚与白龙猎人有秘密交易。',
        },
      ],
      overrides: {
        appendTruth: ['改编真相：黑鸦与冰峰白龙达成了互不侵犯默契。'],
        sites: {
          'ice-peak': {
            maps: [{ image: 'raw-lore:img/overworld-player.png', reveal: 'full', rooms: { 'ice-gate': [0, 0, 20, 20] } }],
          },
        },
      },
      flags: [{ id: 'dragon-awakened', label: '白龙苏醒' }],
      clocks: [
        {
          id: 'dragon-threat',
          name: '白龙逼近',
          effect: '白龙直接袭击灰石镇广场。',
          mode: 'progress',
          cadence: 'long_rest',
          total: 6,
          milestones: [
            { at: 3, text: '白龙掠过矿镇上空，牲畜惊逃。', setFlags: ['dragon-awakened'] },
          ],
        },
      ],
      sites: [
        {
          id: 'wave-cave',
          name: '海浪回音洞',
          status: 'outline',
          chapter: 'ch-town',
          summary: '终局古代矿脉副本（尚未精拆）。',
          recommendedLevels: { min: 4, max: 5 },
          sourceRef: { book: 'base-a', chapter: '第4章', notes: '含铸造法术熔炉' },
          knownWhen: { clock: 'dragon-threat', min: 2 },
        } as never,
      ],
    };

    writeJson(join(campaignDir, 'adaptation.json'), manifest);
    const adv = loadAdventureFromDir(campaignDir, { adventuresRoot: advRoot });

    // 底座原文件零写入
    expect(readFileSync(join(baseA, 'adventure.json'), 'utf8')).toBe(baseABefore);

    // 合并后的 NPC 保留主底座 base-a 的详尽设定，不被 base-b 的 3 行过场条目覆盖；override 最高优先
    const harbin = findNpc(adv, 'harbin-wester')!;
    expect(harbin).toBeDefined();
    expect(harbin.role).toContain('详尽版镇长');
    expect(harbin.role).not.toContain('过场镇长');
    expect(harbin.look).toContain('圆脸秃顶');
    expect(harbin.voice).toContain('清嗓子');
    expect(harbin.motive).toContain('被黑鸦扣押的家人'); // override 生效
    // knows 保留主底座 fact-a1 原文（不覆盖），同时补充 base-b 的新 fact-b1
    expect(harbin.knows.find((f) => f.id === 'fact-a1')?.text).toContain('北山矿洞');
    expect(harbin.knows.find((f) => f.id === 'fact-b1')?.text).toContain('白龙最近袭击');
    // 合并了 base-b 的 offers，且 base-b 任务 giver 已自动改写为 canonicalId
    expect(harbin.offers).toContain('quest-dragon');
    expect(adv.quests.find((q) => q.id === 'quest-dragon')?.giver).toBe('harbin-wester');

    // 旧 ID / 中英文别名（含大小写不敏感）均解析到唯一 canonicalId
    expect(findNpc(adv, 'mayor-a')?.id).toBe('harbin-wester');
    expect(findNpc(adv, 'harbin-b')?.id).toBe('harbin-wester');
    expect(findNpc(adv, 'Harbin')?.id).toBe('harbin-wester');
    expect(findNpc(adv, 'townmaster harbin')?.id).toBe('harbin-wester');
    expect(findSite(adv, 'greystone-b')?.id).toBe('greystone');
    expect(findSite(adv, 'Phandalin')?.id).toBe('greystone');
    expect(resolveEntityAlias(adv, 'guild-b')?.canonicalId).toBe('miners-guild');

    // 合并后的站点既包含 base-a 的房间也补入了 base-b 的镇长门厅，且保留主底座 summary
    const town = findSite(adv, 'greystone')!;
    expect(town.summary).toContain('原书甲详尽城镇设定');
    expect(town.rooms.map((r) => r.id)).toEqual(['town-square', 'stone-inn', 'hall-b']);

    // 合并后的势力保留主底座 summary
    const fac = adv.factions?.find((f) => f.id === 'miners-guild');
    expect(fac?.summary).toContain('原书甲详尽版行会');

    // 已裁剪的实体不再出现在正式列表中，但可在 adaptation.excluded / findExcludedEntity 中明示查到原因
    expect(adv.npcs.some((n) => n.id === 'cut-bandit')).toBe(false);
    expect(adv.sites.some((s) => s.id === 'cut-ruin')).toBe(false);
    expect(findExcludedEntity(adv, 'npc', 'Redcoat Boss')).toMatchObject({
      id: 'cut-bandit',
      kind: 'npc',
      reason: '本桌砍掉街头收保护费支线',
    });
    expect(findExcludedEntity(adv, 'site', '废弃小塔')).toMatchObject({
      id: 'cut-ruin',
      kind: 'site',
      reason: '节奏精简，合并进冰峰前哨',
    });

    // outline 场景自动补齐稳定入口房 <siteId>-entry 且免报误警
    const outline = findSite(adv, 'wave-cave')!;
    expect(outline.status).toBe('outline');
    expect(outline.entry).toBe('wave-cave-entry');
    expect(outline.rooms).toHaveLength(1);
    expect(outline.rooms[0]!.id).toBe('wave-cave-entry');
    expect(adventureWarnings(adv)).toEqual([]);

    // 跨本地图自动前缀化与纯原书底座底图均通过安全校验
    expect(adventureImageWarnings(adv, true)).toEqual([]);
    const townMapPath = resolveAdventureImagePath(adv, town.maps![0]!.image);
    expect(townMapPath).toBe(join(advRoot, 'base-a', 'img', 'town-player.png'));
    const rawMapPath = resolveAdventureImagePath(adv, 'raw-lore:img/overworld-player.png');
    expect(rawMapPath).toBe(join(advRoot, 'raw-lore', 'img', 'overworld-player.png'));

    // book-map.ts 的 planFog 直接支持跨本 baseId:img/... 路径
    const fakeCampaign = { currentRoom: 'town-square', revealed: ['town-square'], characters: [] } as unknown as Campaign;
    expect(planFog(fakeCampaign, adv)?.image).toBe(join(advRoot, 'base-a', 'img', 'town-player.png'));

    // adaptationSummaryLines 包含底座、总纲、覆写实体、裁剪与大纲场景信息
    const summary = adaptationSummaryLines(adv).join('\n');
    expect(summary).toContain('矿镇原书(base-a)');
    expect(summary).toContain('剑湾补充志(raw-lore·纯原书)');
    expect(summary).toContain('镇长哈宾·韦斯特');
    expect(summary).toContain('过场强盗头子');
    expect(summary).toContain('海浪回音洞(wave-cave)');
  });

  it('AdventureLibrary 监听战役目录与挂载底座 mtime，修改底座或新增精拆 sites/<id>.json 立即热加载', () => {
    const { advRoot, baseA, campaignDir } = buildTempMultiBaseFixture();
    writeJson(join(campaignDir, 'adaptation.json'), {
      id: 'hot-remix',
      name: '热加载测试',
      bases: [{ id: 'base-a' }],
      sites: [
        {
          id: 'side-lair',
          name: '待精拆洞穴',
          status: 'outline',
          chapter: 'ch-town',
        },
      ],
    });
    const lib = new AdventureLibrary({ adventures: advRoot });
    const first = lib.get('hot-remix')!;
    expect(first.sites.find((s) => s.id === 'side-lair')?.status).toBe('outline');
    expect(first.sites.find((s) => s.id === 'side-lair')?.entry).toBe('side-lair-entry');

    // 1) 修改只读底座（模拟外部更新底座），下一次 get 立即热重载
    const baseMain = join(baseA, 'adventure.json');
    const updatedBase = JSON.parse(readFileSync(baseMain, 'utf8')) as { hook: string };
    updatedBase.hook = '底座热更新后的新开场';
    writeJson(baseMain, updatedBase);
    const future = new Date(Date.now() + 5000);
    utimesSync(baseMain, future, future);
    expect(lib.get('hot-remix')?.hook).toBe('底座热更新后的新开场');

    // 2) Phase B2 落盘精拆 sites/side-lair.json（复用同 entry），零破坏热替换 outline 场景
    writeJson(join(campaignDir, 'sites', 'side-lair.json'), {
      id: 'side-lair',
      name: '已精拆洞穴',
      status: 'unpacked',
      chapter: 'ch-town',
      entry: 'side-lair-entry',
      rooms: [
        { id: 'side-lair-entry', name: '洞口', x: 0, y: 0, w: 3, h: 3, playerView: '潮湿石阶', dmNotes: '精拆入口', exits: [{ to: 'side-lair-boss', label: '深处' }] },
        { id: 'side-lair-boss', name: '祭坛室', x: 4, y: 0, w: 3, h: 3, playerView: '古老祭坛', dmNotes: 'Boss 房', exits: [] },
      ],
    });
    const reloaded = lib.get('hot-remix')!;
    const unpacked = reloaded.sites.find((s) => s.id === 'side-lair')!;
    expect(unpacked.status).toBe('unpacked');
    expect(unpacked.entry).toBe('side-lair-entry');
    expect(unpacked.rooms.map((r) => r.id)).toEqual(['side-lair-entry', 'side-lair-boss']);
  });
});

describe('战略时钟/势力条件校验、跨本地图路径安全与 prep-queue 原子写', () => {
  it('校验 Condition 的 clock / faction 引用以及 FACTION_STATUSES 合法性', () => {
    const base = {
      id: 'cond-test',
      name: '条件校验测试',
      truth: [],
      hook: '',
      start: 'r1',
      chapters: [{ id: 'c1', name: '一章', mode: 'hub', goal: '测试', dmGuide: '' }],
      flags: [{ id: 'f-ms' }],
      clocks: [
        {
          id: 'ritual',
          name: '邪教仪式',
          effect: '仪式完成',
          mode: 'progress',
          cadence: 'manual',
          total: 4,
          milestones: [{ at: 2, text: '过半', setFlags: ['f-ms'] }],
        },
      ],
      factions: [
        { id: 'harpers', name: '竖琴手', standing: 2, minStanding: -10, maxStanding: 10, status: 'friendly' },
      ],
      sites: [
        {
          id: 's1',
          name: '营地',
          kind: 'hub',
          chapter: 'c1',
          entry: 'r1',
          rooms: [
            {
              id: 'r1',
              name: '广场',
              playerView: '',
              dmNotes: '',
              variants: [
                { when: { clock: 'ritual', min: 2, triggered: false }, playerView: '天空发红' },
                { when: { faction: 'harpers', minStanding: 1, status: ['friendly', 'allied'] }, playerView: '竖琴手现身相助' },
              ],
            },
          ],
        },
      ],
      npcs: [],
      leads: [],
      quests: [],
    };
    expect(FACTION_STATUSES).toContain('subdued');
    expect(FACTION_STATUSES).toContain('recruited');
    const valid = validateAdventure(base);
    expect(adventureWarnings(valid)).toEqual([]);

    const badClock = structuredClone(base);
    badClock.sites[0]!.rooms[0]!.variants![0]!.when = { clock: 'missing-clock', min: 1 } as never;
    expect(() => validateAdventure(badClock)).toThrow(/不存在的时钟/);

    const badFaction = structuredClone(base);
    badFaction.sites[0]!.rooms[0]!.variants![1]!.when = { faction: 'missing-fac', status: 'allied' } as never;
    expect(() => validateAdventure(badFaction)).toThrow(/不存在的势力/);

    const badStatus = structuredClone(base);
    badStatus.sites[0]!.rooms[0]!.variants![1]!.when = { faction: 'harpers', status: 'besties' as never } as never;
    expect(() => validateAdventure(badStatus)).toThrow(/faction\.status 无效/);
  });

  it('resolveAdventureImagePath 严禁 .. 越界、绝对路径、Windows 盘符与未挂载底座前缀', () => {
    const { advRoot, baseA, campaignDir } = buildTempMultiBaseFixture();
    mkdirSync(join(campaignDir, 'img'), { recursive: true });
    writeText(join(campaignDir, 'img', 'local-player.png'), 'png');
    const stub = { dir: campaignDir, baseDirs: { 'base-a': baseA } };

    expect(resolveAdventureImagePath(stub, 'img/local-player.png')).toBe(join(campaignDir, 'img', 'local-player.png'));
    expect(resolveAdventureImagePath(stub, 'base-a:img/town-player.png')).toBe(join(baseA, 'img', 'town-player.png'));

    // 越界与非法路径一律拦截
    expect(resolveAdventureImagePath(stub, '../base-a/img/town-player.png')).toBeUndefined();
    expect(resolveAdventureImagePath(stub, 'base-a:../base-b/img/x.png')).toBeUndefined();
    expect(resolveAdventureImagePath(stub, 'base-a:/etc/passwd')).toBeUndefined();
    expect(resolveAdventureImagePath(stub, 'unknown-base:img/a.png')).toBeUndefined();
    expect(resolveAdventureImagePath(stub, 'C:\\Windows\\win.ini')).toBeUndefined();
    expect(resolveAdventureImagePath(stub, '/etc/passwd')).toBeUndefined();
    expect(resolveAdventureImagePath({ dir: undefined, baseDirs: { 'base-a': baseA } }, 'img/local.png')).toBeUndefined();

    // adventureImageWarnings 对未挂载底座与越界分别给出清晰警告
    const warnAdv = validateAdventure({
      id: 'img-check',
      name: '图片校验',
      truth: [],
      hook: '',
      start: 'r1',
      chapters: [],
      flags: [],
      sites: [{
        id: 's1',
        name: '场景',
        entry: 'r1',
        rooms: [{ id: 'r1', name: '入口', x: 0, y: 0, w: 2, h: 2, playerView: '', dmNotes: '', exits: [] }],
        maps: [
          { image: 'unmounted:img/map.png', rooms: { r1: [0, 0, 10, 10] } },
          { image: 'base-a:../escape.png', rooms: { r1: [0, 0, 10, 10] } },
        ],
      }],
      npcs: [],
      leads: [],
      quests: [],
    });
    warnAdv.dir = campaignDir;
    warnAdv.baseDirs = { 'base-a': baseA };
    const warnings = adventureImageWarnings(warnAdv, true);
    expect(warnings.some((w) => w.includes('未挂载底座「unmounted」'))).toBe(true);
    expect(warnings.some((w) => w.includes('越出模组目录'))).toBe(true);
    expect(advRoot.length).toBeGreaterThan(0);
  });

  it('upsertPrepQueueEntry 原子写入 prep-queue.json 并支持多团按 campaignKey 更新去重', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dnd-prep-queue-'));
    const f1 = upsertPrepQueueEntry(dir, {
      campaignKey: 'group:1001',
      adventureId: 'remix-campaign',
      unpackTargets: ['wave-cave', 'ice-peak', 'wave-cave'],
      adaptationNotes: '玩家 4 人 4 级，海浪洞调强 15%',
      partySnapshot: { averageLevel: 4, partySize: 4, chapter: 'ch-town', currentRoom: 'town-square' },
      updatedAt: 1000,
    });
    expect(existsSync(join(dir, 'prep-queue.json'))).toBe(true);
    expect(f1.entries).toHaveLength(1);
    expect(f1.entries[0]!.unpackTargets).toEqual(['wave-cave', 'ice-peak']);

    upsertPrepQueueEntry(dir, {
      campaignKey: 'group:2002',
      adventureId: 'remix-campaign',
      unpackTargets: ['cragmaw'],
      updatedAt: 2000,
    });
    const f3 = upsertPrepQueueEntry(dir, {
      campaignKey: 'group:1001',
      adventureId: 'remix-campaign',
      unpackTargets: ['wave-cave'],
      status: 'done',
      updatedAt: 3000,
    });
    expect(f3.entries).toHaveLength(2);
    expect(f3.entries.find((e) => e.campaignKey === 'group:1001')?.status).toBe('done');
    expect(readPrepQueueFile(dir)?.entries).toHaveLength(2);
  });
});

describe('source-lookup 改编层优先回落、防串味卡片预算与 validate-adventures CLI', () => {
  it('优先检索 adaptation/*.md 与顶层文档再回落挂载底座，忽略 adaptation.json/prep-queue.json，大小写/中英文别名命中防串味卡片且 ≤ 600 字，总输出 ≤ 3000 字', () => {
    const { advRoot, campaignDir } = buildTempMultiBaseFixture();

    // 构造多条带长 canonNote 的去重实体，测试 600 字硬预算截断与「…另命中 N 项已略」
    const extraEntities = Array.from({ length: 12 }, (_, i) => ({
      canonicalId: `extra-npc-${i + 1}`,
      kind: 'lore' as const,
      name: `秘社成员${i + 1}`,
      aliases: ['Harbin', `MemberAlias${i + 1}`],
      sources: [{ book: 'base-a', ref: `ref-${i + 1}` }],
      canonNote: `第 ${i + 1} 条极长的改编覆写核心设定，用来验证多实体同时命中时顶部卡片严格不超过 600 字符上限，不会挤爆 3000 字查询空间。`,
    }));

    writeJson(join(campaignDir, 'adaptation.json'), {
      id: 'source-remix',
      name: '检索测试改编版',
      bases: [
        { id: 'base-a', label: '矿镇原书' },
        { id: 'base-b', label: '白龙原书' },
        { id: 'raw-lore', label: '剑湾补充志' },
      ],
      exclude: {
        npcs: [{ id: 'cut-bandit', reason: '本战役删除该反派' }],
        sites: ['cut-ruin'],
      },
      entities: [
        {
          canonicalId: 'greystone',
          kind: 'site',
          name: '灰石镇',
          sources: [{ book: 'base-a', ref: 'greystone' }, { book: 'base-b', ref: 'greystone-b' }],
        },
        {
          canonicalId: 'harbin-wester',
          kind: 'npc',
          name: '镇长哈宾',
          aliases: ['Harbin Wester', '老哈宾'],
          sources: [{ book: 'base-a', ref: 'mayor-a' }, { book: 'base-b', ref: 'harbin-b' }],
          canonNote: '核心覆写：哈宾已被黑鸦胁迫，绝不是原书里的胆小鬼。',
        },
        {
          canonicalId: 'miners-guild',
          kind: 'faction',
          name: '矿工行会',
          sources: [{ book: 'base-a', ref: 'town-guild' }, { book: 'base-b', ref: 'guild-b' }],
        },
        ...extraEntities,
      ],
    });
    writeText(join(campaignDir, 'adaptation', '01-人物改写.md'), [
      '# 改编人物笔记',
      '## 镇长哈宾（改编版）',
      '改编版正文：哈宾暗中在密室藏着黑鸦的勒索信。',
    ].join('\n'));
    writeText(join(campaignDir, 'PLAN.md'), '# 改编规划\n核心主题：双线合流。\n');
    upsertPrepQueueEntry(campaignDir, {
      campaignKey: 'group:1',
      adventureId: 'source-remix',
      unpackTargets: [],
      updatedAt: 1000,
    });

    const adv = loadAdventureFromDir(campaignDir, { adventuresRoot: advRoot });

    // 1) 目录清单：包含 adaptation/*.md、顶层 PLAN.md、挂载底座原书，且严格忽略 adaptation.json / prep-queue.json
    const listing = lookupModuleSource(adv);
    expect(listing).toContain('adaptation/01-人物改写.md');
    expect(listing).toContain('PLAN.md');
    expect(listing).toContain('base-a:text-zh/01-城镇.md');
    expect(listing).toContain('raw-lore:text-zh/01-世界观补充.md');
    expect(listing).not.toContain('adaptation.json');
    expect(listing).not.toContain('prep-queue.json');
    expect(listing.length).toBeLessThanOrEqual(MAX_SOURCE_CHARS);

    // 2) 大小写不敏感英文别名命中防串味卡片且严格 ≤ 600 字，带省略余项计数
    const notes = entityCanonNotesForText(adv, 'harbin wester', DEFAULT_CANON_CARD_CHARS);
    expect(notes.join('\n').length).toBeLessThanOrEqual(DEFAULT_CANON_CARD_CHARS);
    expect(notes.join('\n')).toContain('镇长哈宾');
    expect(notes.join('\n')).toContain('…另命中');

    // 3) 搜「镇长哈宾」：adaptation/*.md 排在原书前面，顶部置顶【改编覆写优先】，总长 ≤ 3000
    const hitAdapt = lookupModuleSource(adv, { query: '镇长哈宾' });
    expect(hitAdapt.startsWith('【改编覆写优先】')).toBe(true);
    const adaptIdx = hitAdapt.indexOf('adaptation/01-人物改写.md');
    const baseIdx = hitAdapt.indexOf('base-a:text-zh/01-城镇.md');
    expect(adaptIdx).toBeGreaterThan(-1);
    if (baseIdx >= 0) expect(adaptIdx).toBeLessThan(baseIdx);
    const cardSection = hitAdapt.split('\n\n')[0]!;
    expect(cardSection.length).toBeLessThanOrEqual(DEFAULT_CANON_CARD_CHARS);
    expect(hitAdapt.length).toBeLessThanOrEqual(MAX_SOURCE_CHARS);

    // 4) 搜仅存在于纯原书资料底座与英文回退的内容
    const rawHit = lookupModuleSource(adv, { query: '碎冰古碑' });
    expect(rawHit).toContain('古代矮人盟誓');
    const enFallback = lookupModuleSource(adv, { query: 'Cryovain' });
    expect(enFallback).toContain('Cryovain sleeps on the rooftop');

    // 5) 搜已 exclude 裁剪的原书 NPC：明确置顶【本战役已裁剪/移除】并附原因
    const cutHit = lookupModuleSource(adv, { query: '过场强盗头子' });
    expect(cutHit).toContain('【本战役已裁剪/移除】');
    expect(cutHit).toContain('本战役删除该反派');
    expect(cutHit.length).toBeLessThanOrEqual(MAX_SOURCE_CHARS);
  });

  it('validate-adventures.mjs CLI 支持改编战役 --strict 验收并拦截未声明冲突', () => {
    const { advRoot, campaignDir } = buildTempMultiBaseFixture();

    // 1) 未声明冲突 → CLI 非零退出并报「改编冲突」
    writeJson(join(campaignDir, 'adaptation.json'), {
      id: 'cli-remix',
      name: 'CLI 冲突测试',
      bases: [{ id: 'base-a' }, { id: 'base-b' }],
    });
    const conflict = validateFixture(advRoot, 'cli-remix');
    expect(conflict.status).toBe(1);
    expect(conflict.output).toContain('改编冲突');

    // 2) 修正为完整合法改编清单（含 outline 场景 + 跨本地图）→ CLI 0 退出
    writeJson(join(campaignDir, 'adaptation.json'), {
      id: 'cli-remix',
      name: 'CLI 合法测试',
      bases: [{ id: 'base-a' }, { id: 'raw-lore' }],
      sites: [
        { id: 'future-dungeon', name: '远期副本', status: 'outline', chapter: 'ch-town' },
      ],
    });
    const { status, output: out } = validateFixture(advRoot, 'cli-remix');
    expect(status, out).toBe(0);
    expect(out).toContain('[OK] cli-remix');
    expect(out).toContain('outline=1');
    expect(out).toContain('bases=2');
  });

  it('adaptation.json 缺省 id 默认取战役目录名绝不继承底座 id，且显式同底座 id 硬报错拦截', () => {
    const { advRoot, campaignDir } = buildTempMultiBaseFixture();

    // 1) adaptation.json 省略 id → 默认使用目录名 remix-campaign，绝不覆盖原底座 base-a
    writeJson(join(campaignDir, 'adaptation.json'), {
      bases: [{ id: 'base-a' }],
      overrides: { truth: ['ADAPTED_ONLY'] },
    });
    const lib = new AdventureLibrary({ adventures: advRoot });
    const ids = lib.list().map((a) => a.id);
    expect(ids).toContain('base-a');
    expect(ids).toContain('remix-campaign');
    expect(lib.get('base-a')?.truth).toEqual(['原书甲真相：黑鸦控制了北山矿洞。']);
    expect(lib.get('remix-campaign')?.truth).toEqual(['ADAPTED_ONLY']);

    // 2) adaptation.json 显式与挂载底座同 id → loadAdventureFromDir 与 validate-adventures.mjs 均硬拦截
    writeJson(join(campaignDir, 'adaptation.json'), {
      id: 'base-a',
      bases: [{ id: 'base-a' }],
    });
    expect(() => loadAdventureFromDir(campaignDir, { adventuresRoot: advRoot })).toThrow(/不能与挂载底座「base-a」同名/);

    const result = validateFixture(advRoot, 'remix-campaign');
    expect(result.status).toBe(1);
    expect(result.output).toContain('不能与挂载底座「base-a」同名');
  });
});
