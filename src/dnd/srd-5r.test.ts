import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AdventureLibrary } from './adventure.ts';
import { CampaignStore, startInitiative, upsertCharacter } from './campaign.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import type { Roller } from './dice.ts';
import {
  formatSrdForRuleset,
  lookupSrdForRuleset,
  srdMonsterInputFromResult,
  type SrdFetcher,
  type SrdFetchResponse,
} from './srd-lookup.ts';
import { requireSrdMonsterInput } from '../plugins/dnd/tools/srd-data.ts';
import { registerSrdTools } from '../plugins/dnd/tools/srd.ts';
import { createToolKit, type DndToolDeps } from '../plugins/dnd/tools/shared.ts';
import { dndCommand } from '../commands/dnd.ts';
import type { Logger } from '../types.ts';

function jsonResponse(body: unknown, status = 200): SrdFetchResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

const tempRoots: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dnd-5r-srd-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

const constTenRoller: Roller = () => 10;

function makeDndSetup(defaultRuleset?: '5e' | '5r') {
  const root = makeTempDir();
  const store = new CampaignStore(join(root, 'campaigns'));
  const service = new DndService({
    store,
    library: new AdventureLibrary(),
    mapDir: root,
    roller: constTenRoller,
    ...(defaultRuleset !== undefined ? { defaultRuleset } : {}),
  });
  const key = 'group:G5R';
  const manager = createSessionManagerHarness({
    dndService: service, sessionIdFor: () => 'test-5r', logger: silentLogger,
    sessionKey: (s: string, id: string) => `${s}:${id}`,
    findByAgent: () => ({ sessionKey: key, agent: {} }),
  });
  const cmd = dndCommand({ manager, config: {} as never });
  const runCmd = (raw: string) => cmd.handler({
    message: { kind: 'group', groupOpenid: 'G5R', senderId: 'U1', messageId: 'M1' },
    command: { raw },
  } as never);
  return { root, store, service, key, manager, runCmd };
}

describe('5R SRD 5.2 查询与 2014 回退', () => {
  it('2014 建卡只选有明确攻击加值的动作，不把前一段动作说明当成攻击数据', async () => {
    const monster = {
      index: 'wolf', armor_class: [{ value: 13 }], speed: { walk: '40 ft.' },
      actions: [
        { name: '示例', desc: '+9 to hit, reach 10 ft. (4d6)' },
        { name: '啃咬', attack_bonus: 4, damage: [{ from: { options: [{ damage_dice: '2d4 + 2' }] } }] },
      ],
    };
    const { input, fallbackFrom5r } = await requireSrdMonsterInput('wolf', '5e', {
      list: [{ index: 'wolf', name: 'Wolf' }],
      fetcher: async (url) => {
        expect(url).toContain('/api/2014/monsters/wolf');
        return jsonResponse(monster);
      },
    });
    expect(fallbackFrom5r).toBe(false);
    expect(input).toMatchObject({ srd: 'wolf', ac: 13, speed: 40, reach: 10, attackBonus: 4, damage: '2d4+2', notes: '攻击：啃咬' });
    const modern = srdMonsterInputFromResult({ kind: 'monsters', ruleset: '5r', source: '2024-open5e', fallbackFrom5r: false, data: monster });
    expect(modern).toMatchObject({ attackBonus: 9, damage: '4d6', notes: '攻击：示例' });
  });

  it('5e 团直连 2014 SRD 5.1，不请求 Open5e 或 /api/2024', async () => {
    const urls: string[] = [];
    const fetcher: SrdFetcher = async (url) => {
      urls.push(url);
      if (url.endsWith('/api/2014/spells')) {
        return jsonResponse({ results: [{ index: 'fireball', name: 'Fireball' }] });
      }
      if (url.endsWith('/api/2014/spells/fireball')) {
        return jsonResponse({
          index: 'fireball',
          name: 'Fireball',
          level: 3,
          school: { name: 'Evocation' },
          casting_time: '1 action',
          range: '150 feet',
          duration: 'Instantaneous',
          concentration: false,
          desc: ['A bright streak flashes...'],
        });
      }
      return jsonResponse({}, 404);
    };

    const res = await lookupSrdForRuleset('spells', '火球术', '5e', { fetcher });
    expect(res.source).toBe('2014');
    expect(res.fallbackFrom5r).toBe(false);
    expect(urls.every((u) => u.includes('/api/2014/'))).toBe(true);
    const text = formatSrdForRuleset('spells', res);
    expect(text).toContain('Fireball｜3 环 Evocation');
    expect(text).not.toContain('[回退 2014 SRD 5.1]');
    expect(text).not.toContain('[5R SRD 5.2]');
  });

  it('5r 团优先请求 Open5e v2 srd-2024 并支持中文名映射与格式化', async () => {
    const urls: string[] = [];
    const fetcher: SrdFetcher = async (url) => {
      urls.push(url);
      if (url.includes('api.open5e.com/v2/spells/?document__key__in=srd-2024')) {
        return jsonResponse({
          results: [
            {
              key: 'srd-2024_fireball',
              name: 'Fireball',
              level: 3,
              school: { name: 'Evocation' },
              casting_time: 'Action',
              range_text: '150 feet',
              duration: 'Instantaneous',
              concentration: false,
              desc: 'Each creature in a 20-foot-radius Sphere makes a Dexterity saving throw.',
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const res = await lookupSrdForRuleset('spells', '火球术', '5r', { fetcher });
    expect(res.source).toBe('2024-open5e');
    expect(res.fallbackFrom5r).toBe(false);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('api.open5e.com/v2/spells/?document__key__in=srd-2024');
    const formatted = formatSrdForRuleset('spells', res);
    expect(formatted.startsWith('[5R SRD 5.2]')).toBe(true);
    expect(formatted).toContain('Fireball｜3 环 Evocation');
    expect(formatted).toContain('150 feet');
  });

  it('5r Open5e 2024 重命名词条（如地精 → goblin-warrior）不因二次匹配 zh 而误回退 2014', async () => {
    const fetcher: SrdFetcher = async (url) => {
      if (url.includes('api.open5e.com/v2/creatures/?document__key__in=srd-2024')) {
        return jsonResponse({
          results: [
            {
              key: 'srd-2024_goblin-warrior',
              name: 'Goblin Warrior',
              size: { key: 'small', name: 'Small' },
              type: { name: 'Fey' },
              armor_class: 15,
              hit_points: 10,
              hit_dice: '3d6',
              ability_scores: { str: 8, dex: 15, con: 10, int: 10, wis: 8, cha: 8 },
              speed: { walk: 30 },
              actions: [{ name: 'Scimitar', attack_bonus: 4, damage_dice: '1d6+2' }],
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const res = await lookupSrdForRuleset('monsters', '地精', '5r', { fetcher });
    expect(res.source).toBe('2024-open5e');
    expect(res.fallbackFrom5r).toBe(false);
    const formatted = formatSrdForRuleset('monsters', res);
    expect(formatted).toContain('[5R SRD 5.2]');
    expect(formatted).toContain('按 goblin-warrior 查到');
    expect(formatted).toContain('Goblin Warrior');
    expect(formatted).not.toContain('[回退 2014 SRD 5.1]');
    expect(srdMonsterInputFromResult(res)).toMatchObject({
      kind: 'monster',
      srd: 'goblin-warrior',
      ac: 15,
      maxHp: 10,
      size: 'small',
    });
  });

  it('5r Open5e 404/无结果时尝试 dnd5eapi.co/api/2024，支持模糊纠错', async () => {
    const urls: string[] = [];
    const fetcher: SrdFetcher = async (url) => {
      urls.push(url);
      if (url.includes('api.open5e.com')) return jsonResponse({ results: [] }, 200);
      if (url.endsWith('/api/2024/spells')) {
        return jsonResponse({ results: [{ index: 'fireball', name: 'Fireball' }] });
      }
      if (url.endsWith('/api/2024/spells/fireball')) {
        return jsonResponse({
          index: 'fireball',
          name: 'Fireball',
          level: 3,
          school: { name: 'Evocation' },
          casting_time: '1 action',
          range: '150 feet',
          duration: 'Instantaneous',
          desc: ['SRD 5.2 fireball'],
        });
      }
      return jsonResponse({}, 404);
    };

    const res = await lookupSrdForRuleset('spells', 'fierball', '5r', { fetcher });
    expect(res.source).toBe('2024-dnd5eapi');
    expect(res.fallbackFrom5r).toBe(false);
    expect(urls.some((u) => u.includes('/api/2024/spells/fireball'))).toBe(true);
    const formatted = formatSrdForRuleset('spells', res);
    expect(formatted).toContain('[5R SRD 5.2]');
    expect(formatted).toContain('按 fireball 查到');
  });

  it('5r 在 Open5e 与 dnd5eapi 2024 均 404/超时失败时自动回退 2014 SRD 5.1 并显式标注头部', async () => {
    const fetcher: SrdFetcher = async (url) => {
      if (url.includes('api.open5e.com')) throw new Error('network timeout');
      if (url.includes('/api/2024/')) return jsonResponse({}, 404);
      if (url.endsWith('/api/2014/monsters')) {
        return jsonResponse({ results: [{ index: 'goblin', name: 'Goblin' }] });
      }
      if (url.endsWith('/api/2014/monsters/goblin')) {
        return jsonResponse({
          index: 'goblin',
          name: 'Goblin',
          size: 'Small',
          type: 'humanoid',
          challenge_rating: 0.25,
          armor_class: [{ value: 15 }],
          hit_points: 7,
          hit_points_dice: '2d6',
          strength: 8,
          dexterity: 14,
          constitution: 10,
          intelligence: 10,
          wisdom: 8,
          charisma: 8,
          speed: { walk: '30 ft.' },
          actions: [{ name: 'Scimitar', attack_bonus: 4, damage: [{ damage_dice: '1d6+2' }] }],
        });
      }
      return jsonResponse({}, 404);
    };

    const res = await lookupSrdForRuleset('monsters', '地精', '5r', { fetcher });
    expect(res.source).toBe('2014');
    expect(res.fallbackFrom5r).toBe(true);
    const text = formatSrdForRuleset('monsters', res);
    expect(text.startsWith('[回退 2014 SRD 5.1]')).toBe(true);
    expect(text).toContain('Goblin｜Small humanoid');

    const card = srdMonsterInputFromResult(res);
    expect(card).toMatchObject({
      kind: 'monster',
      srd: 'goblin',
      ac: 15,
      maxHp: 7,
      attackBonus: 4,
      damage: '1d6+2',
      speed: 30,
      size: 'small',
    });
  });

  it('srdMonsterInputFromResult 兼容 Open5e v2 怪物数据结构，并在候选歧义时抛候选列表', async () => {
    const fetcher: SrdFetcher = async (url) => {
      if (url.includes('api.open5e.com/v2/creatures/?document__key__in=srd-2024')) {
        return jsonResponse({
          results: [
            {
              key: 'srd-2024_adult-red-dragon',
              name: 'Adult Red Dragon',
              size: { key: 'huge', name: 'Huge' },
              type: { name: 'Dragon' },
              armor_class: 19,
              hit_points: 256,
              hit_dice: '19d12+133',
              ability_scores: { str: 27, dex: 10, con: 25, int: 16, wis: 13, cha: 21 },
              speed: { walk: 40, fly: 80 },
              traits: [{ name: 'Pack Tactics', desc: '...' }],
              actions: [{ name: 'Rend', desc: 'Melee Attack Roll: +14 to hit, reach 10 ft., Hit: 13 (2d6 + 6) slashing damage.' }],
              condition_immunities: 'charmed, frightened',
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const res = await lookupSrdForRuleset('monsters', '成年红龙', '5r', { fetcher });
    const card = srdMonsterInputFromResult(res);
    expect(card).toMatchObject({
      kind: 'monster',
      srd: 'adult-red-dragon',
      ac: 19,
      maxHp: 256,
      attackBonus: 14,
      damage: '2d6+6',
      speed: 40,
      flySpeed: 80,
      size: 'huge',
      reach: 10,
      traits: ['集群战术'],
      conditionImmunities: ['charmed', 'frightened'],
    });
    expect(card.abilities).toEqual({ str: 27, dex: 10, con: 25, int: 16, wis: 13, cha: 21 });

    const ambiguousFetcher: SrdFetcher = async () => jsonResponse({
      results: [
        { key: 'srd-2024_red-dragon-wyrmling', name: 'Red Dragon Wyrmling' },
        { key: 'srd-2024_young-red-dragon', name: 'Young Red Dragon' },
      ],
    });
    const ambRes = await lookupSrdForRuleset('monsters', 'red dragon', '5r', { fetcher: ambiguousFetcher });
    expect('candidates' in ambRes).toBe(true);
    expect(formatSrdForRuleset('monsters', ambRes)).toContain('有几个可能');
    expect(() => srdMonsterInputFromResult(ambRes)).toThrow('有几个可能');
  });
});

describe('DndService 5R 守则注入与 /dnd start|new|ruleset、dnd_srd 接线', () => {
  it('defaultRuleset 默认 5e，配置为 5r 时新团为 5r；5e 团绝不注入 5R 守则', () => {
    const t5e = makeDndSetup();
    const s5e = t5e.service.start(t5e.key, 'sunken-bell', true);
    expect(s5e.campaign.ruleset).toBe('5e');

    const dm5e = t5e.service.promptSections(t5e.key).find((s) => s.name === 'qqbot:dnd-dm')!.text;
    const nar5e = t5e.service.promptSections(t5e.key, undefined, true).find((s) => s.name === 'qqbot:dnd-dm')!.text;
    const combat5e = t5e.service.combatInstructions(t5e.key);
    const notes5e = t5e.service.roomCombatNotes(t5e.key);
    expect(dm5e).not.toContain('D&D 5R（2024）');
    expect(nar5e).not.toContain('D&D 5R（2024）');
    expect(combat5e).not.toContain('D&D 5R（2024）');
    expect(notes5e).not.toContain('D&D 5R（2024）');
    t5e.service.stop(t5e.key);
    const paused5e = t5e.service.promptSections(t5e.key).find((s) => s.name === 'qqbot:dnd-paused')!.text;
    expect(paused5e).not.toContain('D&D 5R（2024）');

    const t5r = makeDndSetup('5r');
    const s5r = t5r.service.start(t5r.key, 'sunken-bell', true);
    expect(s5r.campaign.ruleset).toBe('5r');
    const dm5r = t5r.service.promptSections(t5r.key).find((s) => s.name === 'qqbot:dnd-dm')!.text;
    const nar5r = t5r.service.promptSections(t5r.key, undefined, true).find((s) => s.name === 'qqbot:dnd-dm')!.text;
    const combat5r = t5r.service.combatInstructions(t5r.key);
    const notes5r = t5r.service.roomCombatNotes(t5r.key);
    for (const rules of [dm5r, nar5r, combat5r, notes5r]) {
      expect(rules).toContain('D&D 5R（2024）');
      expect(rules).toContain('英雄激励');
      expect(rules).toContain('擒抱/推撞');
      expect(rules).toContain('重伤（Bloodied）');
      expect(rules).toContain('治疗药水');
      expect(rules).toContain('至圣斩');
      expect(rules).toContain('每回合最多消耗 1 个法术位');
      expect(rules).toContain('武器精通');
    }
    t5r.service.stop(t5r.key);
    const paused5r = t5r.service.promptSections(t5r.key).find((s) => s.name === 'qqbot:dnd-paused')!.text;
    expect(paused5r).toContain('D&D 5R（2024）');
    expect(paused5r).toContain('/dnd ruleset');
  });

  it('/dnd start|new 支持 5e|5r，续跑已有团不篡改版本并提示 /dnd ruleset；/dnd ruleset 拦截战斗中切换', async () => {
    const t = makeDndSetup('5e');
    const newOut = await t.runCmd('new sunken-bell blank 5r');
    expect(newOut).toContain('5R（2024）');
    expect(t.store.load(t.key)?.ruleset).toBe('5r');

    // 续跑已有 5r 团时传 5e：不篡改版本并给出 /dnd ruleset 提示
    const resumeOut = await t.runCmd('start 5e');
    expect(resumeOut).toContain('5R（2024）');
    expect(resumeOut).toContain('/dnd ruleset 5e');
    expect(t.store.load(t.key)?.ruleset).toBe('5r');

    // 无参查看与非战斗切换
    expect(await t.runCmd('ruleset')).toContain('5R（2024）');
    const switched = await t.runCmd('ruleset 5e');
    expect(switched).toContain('5R（2024）');
    expect(switched).toContain('5e（2014）');
    expect(t.store.load(t.key)?.ruleset).toBe('5e');

    // 开战后禁止切换
    t.store.update(t.key, (c) => {
      upsertCharacter(c, { name: '艾伦', kind: 'pc', maxHp: 20, ac: 15 });
      upsertCharacter(c, { name: '地精', kind: 'monster', maxHp: 7, ac: 15 });
      startInitiative(c, constTenRoller);
    });
    const blocked = await t.runCmd('ruleset 5r');
    expect(blocked).toContain('活跃战斗中严禁切换');
    expect(t.store.load(t.key)?.ruleset).toBe('5e');
  });

  it('dnd_srd 工具按当前团档 ruleset 自动路由到 5R 或 5e', async () => {
    const t = makeDndSetup('5e');
    t.service.start(t.key, 'sunken-bell', true, { ruleset: '5r' });

    const registered: Array<{ name: string; execute: (args: unknown, exec: unknown) => Promise<{ text: string }> }> = [];
    const deps: DndToolDeps = {
      sendImage: async () => {},
      service: t.service,
      manager: t.manager as never,
      logger: silentLogger,
    };
    const kit = createToolKit({
      get: (name: string) => (name === 'tools' ? { register: (def: typeof registered[number]) => registered.push(def) } : undefined),
    } as never, deps)!;
    registerSrdTools(kit);
    const srdTool = registered.find((tool) => tool.name === 'dnd_srd')!;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('api.open5e.com/v2/spells/?document__key__in=srd-2024')) {
        return jsonResponse({
          results: [{
            key: 'srd-2024_shield',
            name: 'Shield',
            level: 1,
            school: 'Abjuration',
            casting_time: 'Reaction',
            range_text: 'Self',
            duration: '1 round',
            desc: '+5 AC bonus until the start of your next turn.',
          }],
        }) as unknown as Response;
      }
      return jsonResponse({}, 404) as unknown as Response;
    }) as typeof fetch;
    try {
      const res = await srdTool.execute({ kind: 'spell', index: '护盾术' }, { agent: {} });
      expect(res.text).toContain('[5R SRD 5.2]');
      expect(res.text).toContain('Shield｜1 环 Abjuration');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
