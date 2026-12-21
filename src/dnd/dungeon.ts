/**
 * 地城房间图：房间、连通关系，以及 DM / 玩家两份描述。
 *
 * 地城预先写好，不做程序化生成：房间坐标决定地图渲染，
 * dmNotes 只进工具结果给模型看，playerView 才是可以说给玩家的内容。
 *
 * 除内置地城外，`<dnd 根目录>/dungeons/*.json` 里的同结构文件也会被加载，
 * 可以自己写模组。商业模组的文本请只放在本地，不要提交进仓库。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { Logger } from '../types.ts';
import type { Condition, KnowledgeBlock, Trigger, Variant } from './adventure.ts';
import { type Ability, parseAbility, parseSkill } from './rules.ts';
import { type CreatureSize, parseCreatureSize } from './size.ts';
import { BUILTIN_DUNGEONS } from './dungeons/index.ts';
import { type BattleMap, parseBattleMap } from './terrain.ts';

export interface DungeonExit {
  to: string;
  /** 出口描述，如「北边的铁门」 */
  label: string;
  /** 暗门：要先被发现（检定成功）才能通行和显示在地图上 */
  hidden?: boolean;
  /** 通过要检定（爬竖井、攀岩）：工具给每个移动的人掷骰，失败的留在原地 */
  check?: ExitCheck;
  /** 条件满足前过不去（锁着的门、塌方） */
  requires?: Condition;
  /** 过不去时给模型的说明，如「铁门锁着，钥匙在头目身上」 */
  lockedText?: string;
  /** 只能从声明它的房间走过去，不能反着走回来（传送阵、滑道、陷坑）；默认双向 */
  oneWay?: boolean;
}

export interface ExitCheck {
  /** 技能（如 athletics / 运动）或属性（如 str / 力量），二选一 */
  skill?: string;
  ability?: string;
  dc: number;
  /** 失败的后果（DM 视角），模型据此用 dnd_apply 结算 */
  fail: string;
}

/** 模组怪物/施法者预设资源（如法术位、每日充能）：可简写为次数上限数字，或写完整对象 */
export type MonsterResourceSpec =
  | number
  | { max: number; reset?: 'short' | 'long' | 'none'; current?: number };

export function normalizeMonsterResources(
  raw: Record<string, MonsterResourceSpec> | undefined,
): Record<string, { current: number; max: number; reset: 'short' | 'long' | 'none' }> | undefined {
  if (raw === undefined) return undefined;
  const out: Record<string, { current: number; max: number; reset: 'short' | 'long' | 'none' }> = {};
  for (const [k, spec] of Object.entries(raw)) {
    const key = k.trim();
    if (key.length === 0) continue;
    if (typeof spec === 'number') {
      const cap = Math.max(0, Math.min(999, Math.trunc(spec)));
      out[key] = { current: cap, max: cap, reset: 'long' };
    } else if (spec !== null && typeof spec === 'object') {
      const cap = Math.max(0, Math.min(999, Math.trunc(spec.max)));
      const cur = spec.current === undefined ? cap : Math.max(0, Math.min(cap, Math.trunc(spec.current)));
      const reset = spec.reset === 'short' || spec.reset === 'none' ? spec.reset : 'long';
      out[key] = { current: cur, max: cap, reset };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface DungeonMonster {
  /** 5e SRD 怪物 index（dnd5eapi.co），可用 dnd_srd 查完整数据 */
  srd?: string;
  name: string;
  count: number;
  hp: number;
  ac: number;
  /** 先攻加值（通常是敏捷调整值） */
  initBonus: number;
  /** 命中加值 */
  attackBonus: number;
  /** 攻击伤害表达式，如 1d6+2 */
  damage: string;
  /** 生物体型（tiny/small/medium/large/huge/gargantuan，缺省 medium） */
  size?: CreatureSize;
  /** 可选自定义占地格数（默认按体型：大=2、巨=3、超巨=4；超巨 Boss 可设 5 或 6） */
  footprint?: number;
  /** 默认近战触及距离（尺，缺省 5；如霸王龙 10、成年龙 15） */
  reach?: number;
  /** 给 DM 看的一句话战术/特性 */
  notes?: string;
  /** 和默认 10 不同的属性值（豁免、不死坚韧要用） */
  abilities?: Partial<Record<Ability, number>>;
  /** 工具自动处理的特性，如「不死坚韧」 */
  traits?: string[];
  /** 施法者/首领预设资源（法术位、传奇抗性等），刷怪或 NPC fight=true 时自动写入角色卡 */
  resources?: Record<string, MonsterResourceSpec>;
}

export interface DungeonRoom {
  id: string;
  name: string;
  /** 玩家探索底图上的地标（原图像素），不是战斗格；未定位的地标不公开。 */
  points?: Array<{ id: string; label: string; x: number; y: number; markerFlag?: string }>;
  mechanism?: import('./mechanism.ts').Mechanism;
  /** 公开互动图层；只填入场能直接看到的对象，不填藏物和解法。 */
  board?: import('./devices.ts').SceneBoard;
  /** 网格坐标与尺寸（格），地图渲染用 */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 可以念给玩家的描述 */
  playerView: string;
  /** 只有 DM 能看：陷阱、暗门、怪物动机、宝物 */
  dmNotes: string;
  exits: DungeonExit[];
  /** 战斗场地图（5 尺一格的墙、门、障碍，见 terrain.ts）；写了就不用 DM 开战时现画 */
  battlemap?: BattleMap;
  encounter?: DungeonMonster[];
  /** 条件触发的剧情变化（模组里的 Developments） */
  triggers?: Trigger[];
  /** 条件满足时换一套描述（如强盗被清掉之后） */
  variants?: Variant[];
  /** 住在这个房间的具名 NPC id（Npc.home 指过来的也算） */
  npcs?: string[];
  knowledge?: KnowledgeBlock[];
  /** 城镇地点：满足后玩家才知道这个地方（如打听到的强盗窝）；不写 = 一开始就知道 */
  knownWhen?: Condition;
  /** 城镇地点：店铺，卖什么、单价上限 */
  shop?: { sells: string; maxPrice?: number };
}

/** 只要房间列表的地方（找房间、算出口）：单个地城和整本模组的全部房间都能传 */
export interface RoomGraph {
  rooms: readonly DungeonRoom[];
}

export interface Dungeon {
  id: string;
  name: string;
  /** 开团时给模型的背景简介（DM 视角） */
  intro: string;
  /** 开团时念给玩家的开场 */
  hook: string;
  start: string;
  rooms: DungeonRoom[];
  /** 来源/许可说明 */
  credits?: string;
}

/** 校验地城结构；不合法时抛出带原因的错误 */
export function validateDungeon(input: unknown): Dungeon {
  const d = input as Partial<Dungeon>;
  if (typeof d !== 'object' || d === null) throw new Error('地城必须是对象');
  if (typeof d.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(d.id)) throw new Error('地城 id 只能用小写字母、数字和短横线');
  if (typeof d.name !== 'string' || !Array.isArray(d.rooms) || d.rooms.length === 0) throw new Error(`地城 ${d.id} 缺少 name 或 rooms`);
  validateRooms(d.id, d.rooms, new Set());
  if (typeof d.start !== 'string' || !d.rooms.some((r) => r.id === d.start)) throw new Error(`地城 ${d.id} 的 start 不是有效房间`);
  return {
    intro: '',
    hook: '',
    ...d,
  } as Dungeon;
}

/** 校验单个怪物数值与体型字段（encounter / trigger.spawn / npc.stat / npc.escort 共用） */
export function validateMonster(owner: string, raw: unknown, opts: { allowOmitCount?: boolean } = {}): void {
  if (typeof raw !== 'object' || raw === null) throw new Error(`${owner} 必须是怪物对象`);
  const m = raw as Record<string, unknown>;
  if (typeof m.name !== 'string' || m.name.trim().length === 0) throw new Error(`${owner} 缺少怪物名称 name`);
  const label = `${owner} 怪物「${m.name.trim()}」`;
  if (m.count !== undefined || !opts.allowOmitCount) {
    if (typeof m.count !== 'number' || !Number.isInteger(m.count) || m.count < 1) {
      throw new Error(`${label} 的 count 要是正整数，收到 ${String(m.count)}`);
    }
  }
  if (typeof m.hp !== 'number' || !Number.isFinite(m.hp) || m.hp < 1) {
    throw new Error(`${label} 的 hp 要是不小于 1 的数字，收到 ${String(m.hp)}`);
  }
  if (typeof m.ac !== 'number' || !Number.isFinite(m.ac) || m.ac < 1) {
    throw new Error(`${label} 的 ac 要是不小于 1 的数字，收到 ${String(m.ac)}`);
  }
  if (m.initBonus !== undefined && (typeof m.initBonus !== 'number' || !Number.isFinite(m.initBonus))) {
    throw new Error(`${label} 的 initBonus 要是数字，收到 ${String(m.initBonus)}`);
  }
  if (m.attackBonus !== undefined && (typeof m.attackBonus !== 'number' || !Number.isFinite(m.attackBonus))) {
    throw new Error(`${label} 的 attackBonus 要是数字，收到 ${String(m.attackBonus)}`);
  }
  if (m.size !== undefined) {
    const parsed = parseCreatureSize(m.size);
    if (parsed === undefined) {
      throw new Error(`${label} 的 size 无效：${String(m.size)}（支持 tiny/small/medium/large/huge/gargantuan）`);
    }
    m.size = parsed;
  }
  if (m.footprint !== undefined && (typeof m.footprint !== 'number' || !Number.isInteger(m.footprint) || m.footprint < 1 || m.footprint > 8)) {
    throw new Error(`${label} 的 footprint 要是 1-8 的整数，收到 ${String(m.footprint)}`);
  }
  if (m.reach !== undefined && (typeof m.reach !== 'number' || !Number.isFinite(m.reach) || m.reach < 5 || m.reach > 120)) {
    throw new Error(`${label} 的 reach 要是 5-120 的数字（尺），收到 ${String(m.reach)}`);
  }
}

/**
 * 校验一组房间：坐标、出口齐全，出口只指向同一组里的房间。
 * seen 是别处已经用掉的房间 id（整本模组里房间 id 全局唯一），校验完会把这组的 id 加进去。
 */
export function validateRooms(
  owner: string,
  rooms: readonly DungeonRoom[],
  seen: Set<string>,
  opts: { deferBattlemapTo?: boolean } = {},
): void {
  const ids = new Set<string>();
  for (const room of rooms) {
    if (typeof room.id !== 'string' || ids.has(room.id) || seen.has(room.id)) throw new Error(`${owner} 房间 id 缺失或重复: ${room.id}`);
    ids.add(room.id);
    for (const key of ['x', 'y', 'w', 'h'] as const) {
      if (typeof room[key] !== 'number') throw new Error(`房间 ${room.id} 缺少坐标 ${key}`);
    }
    if (!Array.isArray(room.exits)) throw new Error(`房间 ${room.id} 缺少 exits`);
    if (room.encounter !== undefined) {
      if (!Array.isArray(room.encounter)) throw new Error(`房间 ${room.id} 的 encounter 要是数组`);
      room.encounter.forEach((m, i) => validateMonster(`房间 ${room.id} 的 encounter[${i}]`, m));
    }
    if (room.battlemap !== undefined) {
      try {
        room.battlemap = parseBattleMap(room.battlemap);
      } catch (err) {
        throw new Error(`房间 ${room.id} 的 battlemap：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  for (const room of rooms) {
    // 场地图上的门和出口一样要指向真实的房间；写错了 DM 开战时的「从哪扇门进来」就对不上
    for (const area of room.battlemap?.areas ?? []) {
      if (area.to === room.id) {
        throw new Error(`房间 ${room.id} 的 battlemap：${area.name ?? area.kind} 的 to 不能指向本房间自己`);
      }
      if (!opts.deferBattlemapTo && area.to !== undefined && !ids.has(area.to) && !seen.has(area.to)) {
        throw new Error(`房间 ${room.id} 的 battlemap：${area.name ?? area.kind} 的 to 指向不存在的房间 ${area.to}`);
      }
    }
    for (const exit of room.exits) {
      if (exit.to === room.id) throw new Error(`房间 ${room.id} 的出口不能指向本房间自己`);
      if (!ids.has(exit.to)) throw new Error(`房间 ${room.id} 的出口指向不存在的房间 ${exit.to}`);
      if (exit.check !== undefined) {
        if (typeof exit.check.dc !== 'number' || (exit.check.skill === undefined && exit.check.ability === undefined)) {
          throw new Error(`房间 ${room.id} → ${exit.to} 的出口检定需要 dc 和 skill/ability`);
        }
        if (exit.check.skill !== undefined && parseSkill(exit.check.skill) === undefined) {
          throw new Error(`房间 ${room.id} → ${exit.to} 的出口检定技能无法识别: ${exit.check.skill}`);
        }
        if (exit.check.ability !== undefined && parseAbility(exit.check.ability) === undefined) {
          throw new Error(`房间 ${room.id} → ${exit.to} 的出口检定属性无法识别: ${exit.check.ability}`);
        }
      }
    }
  }
  for (const id of ids) seen.add(id);
}

export function findRoom(dungeon: RoomGraph, roomId: string): DungeonRoom | undefined {
  return dungeon.rooms.find((r) => r.id === roomId);
}

/** 按 id 或名字找房间（模型可能传「祭坛厅」） */
export function resolveRoom(dungeon: RoomGraph, query: string): DungeonRoom | undefined {
  const q = query.trim();
  return dungeon.rooms.find((r) => r.id === q) ?? dungeon.rooms.find((r) => r.name === q);
}

/** 两个房间之间的出口（任一方向声明都算连通） */
export function exitBetween(dungeon: RoomGraph, from: string, to: string): DungeonExit | undefined {
  const a = findRoom(dungeon, from)?.exits.find((e) => e.to === to);
  if (a !== undefined) return a;
  const back = findRoom(dungeon, to)?.exits.find((e) => e.to === from && e.oneWay !== true);
  return back === undefined ? undefined : { ...back, to, label: back.label };
}

/** 某房间的全部出口（含其他房间指向它的那一侧） */
export function exitsOf(dungeon: RoomGraph, roomId: string): DungeonExit[] {
  const own = findRoom(dungeon, roomId)?.exits ?? [];
  const result = [...own];
  for (const room of dungeon.rooms) {
    if (room.id === roomId) continue;
    for (const exit of room.exits) {
      if (exit.to === roomId && exit.oneWay !== true && !result.some((e) => e.to === room.id)) {
        result.push({ ...exit, to: room.id, label: `通往${room.name}` });
      }
    }
  }
  return result;
}

/** 无向出口 key，用于记录已发现的暗门 */
export function exitKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/** 内置地城 + 目录里的自定义地城（同 id 时自定义覆盖内置） */
export class DungeonLibrary {
  private readonly dir: string | undefined;
  private readonly logger: Logger | undefined;

  public constructor(dir?: string, logger?: Logger) {
    this.dir = dir;
    this.logger = logger;
  }

  public list(): Dungeon[] {
    const byId = new Map<string, Dungeon>();
    for (const d of BUILTIN_DUNGEONS) byId.set(d.id, d);
    for (const d of this.loadCustom()) byId.set(d.id, d);
    return [...byId.values()];
  }

  public get(id: string): Dungeon | undefined {
    return this.list().find((d) => d.id === id);
  }

  private loadCustom(): Dungeon[] {
    if (this.dir === undefined || !existsSync(this.dir)) return [];
    const result: Dungeon[] = [];
    for (const name of readdirSync(this.dir).sort()) {
      if (extname(name).toLowerCase() !== '.json') continue;
      try {
        result.push(validateDungeon(JSON.parse(readFileSync(join(this.dir, name), 'utf8'))));
      } catch (err) {
        this.logger?.warn(`im-qqbot: 地城 ${name} 加载失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return result;
  }
}
