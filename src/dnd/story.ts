/**
 * 剧情状态：flag、线索、信息、任务、NPC、章节，以及条件求值。
 *
 * 这里只改 Campaign 上的剧情字段，不碰 HP、先攻、刷怪：
 * 触发器要刷的怪、任务奖励要发的金币由调用方（工具层）用 campaign.ts 的函数处理，
 * 所以这个文件只从 campaign.ts 引类型，不会形成运行时循环依赖。
 * 每个改动函数返回几行事件文字，调用方写进日志、拼进工具结果。
 */
import {
  type Adventure,
  type Attitude,
  type Condition,
  type Fact,
  type Npc,
  type Quest,
  type QuestReward,
  type QuestStatus,
  type Trigger,
  allFacts,
  allTriggers,
  findLead,
  findNpc,
  findQuest,
  findSite,
  roomGraph,
  siteOfRoom,
} from './adventure.ts';
import type { Campaign, Character, CharacterInput } from './campaign.ts';
import { woundLabel } from './combat-state.ts';
import { assertDeviceEvent } from './devices.ts';
import { clockCurrent, clockMode, findClock } from './clocks.ts';
import { type DungeonMonster, type DungeonRoom, exitsOf, findRoom, normalizeMonsterResources } from './dungeon.ts';
import { FACTION_STATUS_NAMES, findFaction } from './factions.ts';
import { pcsWithoutHooks } from './hooks.ts';

export interface NpcState {
  met?: boolean;
  /** 覆盖 Npc.attitude */
  attitude?: Attitude;
  /** 覆盖 Npc.home.room（被带走、搬了家） */
  room?: string;
  /** 没上场就被说死了（剧情里死掉）；上场后的生死看角色卡 */
  alive?: boolean;
}

export const ATTITUDE_NAMES: Record<Attitude, string> = { friendly: '友善', indifferent: '中立', hostile: '敌对' };
export const STATUS_NAMES: Record<QuestStatus, string> = {
  offered: '已提出', active: '进行中', completed: '目标达成，待领奖', rewarded: '已领奖', failed: '失败',
};

// ── NPC 派生状态：上场后以角色卡为准 ──

export function npcCharacter(c: Campaign, npcId: string): Character | undefined {
  return c.characters.find((ch) => ch.npcId === npcId);
}

export function npcAlive(c: Campaign, npcId: string): boolean {
  const ch = npcCharacter(c, npcId);
  if (ch !== undefined) return !ch.conditions.includes('死亡');
  return c.npcs[npcId]?.alive !== false;
}

export function npcAttitude(c: Campaign, npc: Npc): Attitude {
  return c.npcs[npc.id]?.attitude ?? npc.attitude;
}

export function npcRoom(c: Campaign, npc: Npc): string {
  const ch = npcCharacter(c, npc.id);
  if (ch !== undefined) return ch.kind === 'monster' ? (ch.room ?? npc.home.room) : (ch.room ?? c.currentRoom);
  return c.npcs[npc.id]?.room ?? npc.home.room;
}

function partyLevel(c: Campaign): number {
  const active = c.characters.filter((ch) => ch.kind === 'pc' && ch.absent !== true);
  const pcs = active.length > 0 ? active : c.characters.filter((ch) => ch.kind === 'pc');
  return pcs.length === 0 ? 0 : Math.min(...pcs.map((ch) => ch.level));
}

// ── 条件 ──

export function evalCondition(c: Campaign, adv: Adventure, cond: Condition): boolean {
  if (typeof cond === 'string') return c.flags.includes(cond);
  if ('all' in cond) return cond.all.every((x) => evalCondition(c, adv, x));
  if ('any' in cond) return cond.any.some((x) => evalCondition(c, adv, x));
  if ('not' in cond) return !evalCondition(c, adv, cond.not);
  if ('flag' in cond) return c.flags.includes(cond.flag);
  if ('visited' in cond) {
    const site = findSite(adv, cond.visited);
    return site !== undefined ? site.rooms.some((r) => c.revealed.includes(r.id)) : c.revealed.includes(cond.visited);
  }
  if ('quest' in cond) {
    const status = c.quests[cond.quest];
    const wanted = Array.isArray(cond.status) ? cond.status : [cond.status];
    return status !== undefined && wanted.includes(status);
  }
  if ('npc' in cond) {
    const npc = findNpc(adv, cond.npc);
    if (npc === undefined) return false;
    if (cond.alive !== undefined && npcAlive(c, npc.id) !== cond.alive) return false;
    if (cond.attitude !== undefined && npcAttitude(c, npc) !== cond.attitude) return false;
    if (cond.met !== undefined && (c.npcs[npc.id]?.met === true) !== cond.met) return false;
    return true;
  }
  if ('lead' in cond) return c.leads.includes(cond.lead);
  if ('level' in cond) return partyLevel(c) >= cond.level;
  if ('clock' in cond) {
    const ck = findClock(c, cond.clock);
    if (ck !== undefined) {
      const value = clockMode(ck) === 'progress' ? clockCurrent(ck) : ck.remaining;
      const isTriggered = (ck.triggeredCount ?? 0) > 0;
      if (cond.min !== undefined && value < cond.min) return false;
      if (cond.max !== undefined && value > cond.max) return false;
      if (cond.triggered !== undefined && isTriggered !== cond.triggered) return false;
      return true;
    }
    if (c.removedClockKeys?.some((k) => k.toLowerCase() === cond.clock.toLowerCase()) === true) {
      return false;
    }
    const def = adv.clocks?.find((x) => x.id === cond.clock);
    if (def === undefined) return false;
    const value = def.mode === 'progress' ? (def.initial ?? 0) : (def.initial ?? def.total);
    if (cond.min !== undefined && value < cond.min) return false;
    if (cond.max !== undefined && value > cond.max) return false;
    if (cond.triggered !== undefined && cond.triggered !== false) return false;
    return true;
  }
  if ('faction' in cond) {
    const faction = findFaction(c, adv, cond.faction);
    if (faction === undefined) return false;
    if (cond.minStanding !== undefined && faction.standing < cond.minStanding) return false;
    if (cond.maxStanding !== undefined && faction.standing > cond.maxStanding) return false;
    if (cond.status !== undefined) {
      const wanted = Array.isArray(cond.status) ? cond.status : [cond.status];
      if (!wanted.includes(faction.status)) return false;
    }
    return true;
  }
  return false;
}

/** 条件的可读说明（给模型看为什么过不去） */
export function describeCondition(adv: Adventure, cond: Condition): string {
  if (typeof cond === 'string') return `flag ${cond}`;
  if ('all' in cond) return cond.all.map((x) => describeCondition(adv, x)).join(' 且 ');
  if ('any' in cond) return `(${cond.any.map((x) => describeCondition(adv, x)).join(' 或 ')})`;
  if ('not' in cond) return `非(${describeCondition(adv, cond.not)})`;
  if ('flag' in cond) return `flag ${cond.flag}`;
  if ('visited' in cond) return `去过 ${cond.visited}`;
  if ('quest' in cond) return `任务 ${cond.quest} 为 ${[cond.status].flat().join('/')}`;
  if ('npc' in cond) {
    const parts = [
      cond.alive === undefined ? '' : (cond.alive ? '活着' : '死了'),
      cond.attitude === undefined ? '' : ATTITUDE_NAMES[cond.attitude],
      cond.met === undefined ? '' : (cond.met ? '见过' : '没见过'),
    ].filter(Boolean);
    return `NPC ${findNpc(adv, cond.npc)?.name ?? cond.npc}${parts.join('、')}`;
  }
  if ('lead' in cond) return `知道线索 ${cond.lead}`;
  if ('level' in cond) return `全队 ≥${cond.level} 级`;
  if ('clock' in cond) {
    const def = adv.clocks?.find((ck) => ck.id === cond.clock);
    const label = def?.name ?? cond.clock;
    const parts = [
      cond.min !== undefined ? `≥${cond.min}` : '',
      cond.max !== undefined ? `≤${cond.max}` : '',
      cond.triggered !== undefined ? (cond.triggered ? '已触发' : '未触发') : '',
    ].filter(Boolean);
    return `时钟 ${label}${parts.length > 0 ? `(${parts.join('、')})` : ''}`;
  }
  if ('faction' in cond) {
    const def = adv.factions?.find((f) => f.id === cond.faction);
    const label = def?.name ?? cond.faction;
    const parts = [
      cond.minStanding !== undefined ? `好感≥${cond.minStanding}` : '',
      cond.maxStanding !== undefined ? `好感≤${cond.maxStanding}` : '',
      cond.status !== undefined
        ? `态势为${[cond.status].flat().map((s) => FACTION_STATUS_NAMES[s] ?? s).join('/')}`
        : '',
    ].filter(Boolean);
    return `势力 ${label}${parts.length > 0 ? `(${parts.join('、')})` : ''}`;
  }
  return JSON.stringify(cond);
}

// ── 改动 ──

function addUnique(list: string[], id: string): boolean {
  if (list.includes(id)) return false;
  list.push(id);
  return true;
}

function requireFlag(adv: Adventure, id: string): void {
  if (!adv.flags.some((f) => f.id === id)) {
    throw new Error(`模组里没有 flag「${id}」。可用：${adv.flags.map((f) => f.id).join('、') || '（无）'}`);
  }
}

function applyFlags(c: Campaign, adv: Adventure, set: string[] = [], clear: string[] = []): string[] {
  const lines: string[] = [];
  for (const id of set) {
    requireFlag(adv, id);
    if (addUnique(c.flags, id)) lines.push(`flag +${id}`);
  }
  for (const id of clear) {
    requireFlag(adv, id);
    if (c.flags.includes(id)) {
      c.flags = c.flags.filter((f) => f !== id);
      lines.push(`flag -${id}`);
    }
  }
  return lines;
}

export function setFlag(c: Campaign, adv: Adventure, id: string, on: boolean): string[] {
  const lines = on ? applyFlags(c, adv, [id]) : applyFlags(c, adv, [], [id]);
  return lines.length > 0 ? lines : [`flag ${id} 本来就是${on ? '开' : '关'}的`];
}

export function learnLead(c: Campaign, adv: Adventure, id: string): string[] {
  const lead = findLead(adv, id);
  if (lead === undefined) throw new Error(`模组里没有线索「${id}」`);
  if (!addUnique(c.leads, lead.id)) return [`线索 ${lead.id} 玩家已经知道了`];
  const lines = [`新线索：${lead.text}`];
  const siteId = lead.points.site ?? (lead.points.room !== undefined ? siteOfRoom(adv, lead.points.room)?.id : undefined);
  const site = siteId === undefined ? undefined : findSite(adv, siteId);
  if (site !== undefined && addUnique(c.knownSites, site.id)) lines.push(`玩家知道了「${site.name}」这个地方`);
  return lines;
}

export interface TriggerResult {
  trigger: Trigger;
  room: DungeonRoom;
  lines: string[];
  /** 要刷在 room 里的怪，由调用方 spawnMonsters */
  spawn: DungeonMonster[];
}

/** 检查该触发器是否与任何已触发的互斥触发器冲突（双向判定） */
export function mutexConflict(c: Campaign, adv: Adventure, trigger: Trigger): string | undefined {
  for (const mId of trigger.mutex ?? []) {
    if (c.firedTriggers.includes(mId)) return mId;
  }
  for (const { trigger: other } of allTriggers(adv)) {
    if (other.id !== trigger.id && c.firedTriggers.includes(other.id) && other.mutex?.includes(trigger.id) === true) {
      return other.id;
    }
  }
  return undefined;
}

export function fireTrigger(c: Campaign, adv: Adventure, id: string): TriggerResult {
  const found = allTriggers(adv).find((t) => t.trigger.id === id.trim());
  if (found === undefined) throw new Error(`模组里没有触发器「${id}」`);
  const { trigger, room } = found;
  assertDeviceEvent(c, room, trigger.id);
  if (trigger.once !== false && c.firedTriggers.includes(trigger.id)) throw new Error(`触发器 ${trigger.id} 已经触发过了`);
  const conflict = mutexConflict(c, adv, trigger);
  if (conflict !== undefined) {
    throw new Error(`触发器 ${trigger.id} 与已触发的「${conflict}」互斥，不能同时发生；若需改判请先用 dnd_undo 回退`);
  }
  if (trigger.requires !== undefined && !evalCondition(c, adv, trigger.requires)) {
    throw new Error(`触发器 ${trigger.id} 的条件还不满足：${describeCondition(adv, trigger.requires)}`);
  }
  addUnique(c.firedTriggers, trigger.id);
  const lines = [`触发「${trigger.id}」：${trigger.then}`, ...applyFlags(c, adv, trigger.set, trigger.clear)];
  for (const lead of trigger.leads ?? []) lines.push(...learnLead(c, adv, lead));
  return { trigger, room, lines, spawn: trigger.spawn ?? [] };
}

/** 揭示一条信息。有 DC 的要先检定成功（passed=true） */
export function revealFact(c: Campaign, adv: Adventure, id: string, passed: boolean): { fact: Fact; lines: string[] } {
  const found = allFacts(adv).find((f) => f.fact.id === id.trim());
  if (found === undefined) throw new Error(`模组里没有信息「${id}」`);
  const { fact, npc, holder } = found;
  if (c.facts.includes(fact.id)) return { fact, lines: [`（已经说过）${fact.text}`] };
  if (fact.requires !== undefined && !evalCondition(c, adv, fact.requires)) {
    throw new Error(`这条信息还问不出来：${describeCondition(adv, fact.requires)}`);
  }
  if (fact.dc !== undefined && !passed) {
    throw new Error(`这条信息要${fact.via}检定 DC ${fact.dc}：先 dnd_check，成功后再传 passed=true`);
  }
  if (npc !== undefined && npcCharacter(c, npc.id) === undefined && !npcAlive(c, npc.id)) throw new Error(`${npc.name} 已经死了`);
  c.facts.push(fact.id);
  if (npc !== undefined) c.npcs[npc.id] = { ...c.npcs[npc.id], met: true };
  const lines = [`${holder} 透露：${fact.text}`, ...applyFlags(c, adv, fact.set)];
  for (const lead of fact.leads ?? []) lines.push(...learnLead(c, adv, lead));
  return { fact, lines };
}

export interface QuestChange {
  quest: Quest;
  lines: string[];
  /** 变成 rewarded 时要发的奖励（金币、物品由调用方发给角色） */
  reward?: QuestReward;
}

export function setQuestStatus(c: Campaign, adv: Adventure, id: string, status: QuestStatus): QuestChange {
  const quest = findQuest(adv, id);
  if (quest === undefined) throw new Error(`模组里没有任务「${id}」。有：${adv.quests.map((q) => q.id).join('、') || '（无）'}`);
  const before = c.quests[quest.id];
  if (before === status) return { quest, lines: [`任务「${quest.name}」本来就是${STATUS_NAMES[status]}`] };
  if (before === 'rewarded') throw new Error(`任务「${quest.name}」已经领过奖了`);
  if (status === 'rewarded' && before !== 'completed') {
    throw new Error(`任务「${quest.name}」现在是${before === undefined ? '没接' : STATUS_NAMES[before]}，目标达成（completed）后才能领奖`);
  }
  c.quests[quest.id] = status;
  const lines = [`任务「${quest.name}」：${before === undefined ? '' : `${STATUS_NAMES[before]} → `}${STATUS_NAMES[status]}`];
  if (status !== 'rewarded') return { quest, lines };
  lines.push(...applyFlags(c, adv, quest.reward.set));
  if (quest.reward.text) lines.push(`奖励：${quest.reward.text}`);
  return { quest, lines, reward: quest.reward };
}

export function updateNpc(c: Campaign, adv: Adventure, id: string, patch: NpcState): { npc: Npc; lines: string[] } {
  const npc = findNpc(adv, id);
  if (npc === undefined) throw new Error(`模组里没有 NPC「${id}」`);
  if (patch.room !== undefined && siteOfRoom(adv, patch.room) === undefined) throw new Error(`没有这个房间: ${patch.room}`);
  const state: NpcState = { ...c.npcs[npc.id] };
  const lines: string[] = [];
  if (patch.attitude !== undefined && patch.attitude !== npcAttitude(c, npc)) {
    lines.push(`${npc.name} 态度：${ATTITUDE_NAMES[npcAttitude(c, npc)]} → ${ATTITUDE_NAMES[patch.attitude]}`);
    state.attitude = patch.attitude;
  }
  if (patch.room !== undefined) {
    state.room = patch.room;
    lines.push(`${npc.name} 现在在 ${patch.room}`);
  }
  if (patch.met !== undefined) state.met = patch.met;
  if (patch.alive !== undefined) {
    if (npcCharacter(c, npc.id) !== undefined) throw new Error(`${npc.name} 已经上场，生死看角色卡（用 dnd_apply）`);
    state.alive = patch.alive;
    lines.push(`${npc.name} ${patch.alive ? '还活着' : '死了'}`);
  }
  c.npcs[npc.id] = state;
  return { npc, lines: lines.length > 0 ? lines : [`${npc.name} 已更新`] };
}

/**
 * NPC 上场用的角色卡字段。join = 入队（kind npc，跟着队伍走）；
 * fight = 和队伍打起来（kind monster，留在自己的房间，进那个房间的先攻）。
 * 只有这两种情况才建卡：不战斗、不同行的 NPC 只活在 campaign.npcs 里。
 */
export function npcCharacterInput(c: Campaign, npc: Npc, mode: 'join' | 'fight', srdBase?: Omit<CharacterInput, 'name'>): CharacterInput {
  const room = mode === 'join' ? c.currentRoom : npcRoom(c, npc);
  const base: CharacterInput = { name: npc.name, kind: mode === 'join' ? 'npc' : 'monster', npcId: npc.id, room };
  if (npcCharacter(c, npc.id) !== undefined) return base;
  const stat = npc.stat;
  if (stat !== undefined && 'hp' in stat) {
    const resources = normalizeMonsterResources(stat.resources);
    return {
      ...base,
      maxHp: stat.hp, ac: stat.ac, attackBonus: stat.attackBonus, damage: stat.damage, initBonus: stat.initBonus,
      ...(stat.abilities !== undefined ? { abilities: stat.abilities } : {}),
      ...(stat.traits !== undefined ? { traits: stat.traits } : {}),
      ...(stat.srd !== undefined ? { srd: stat.srd } : {}),
      ...(resources !== undefined ? { resources } : {}),
      notes: stat.notes ?? npc.role,
    };
  }
  if (srdBase !== undefined) return { ...srdBase, ...base, notes: npc.role };
  // 平民（SRD commoner）
  return { ...base, maxHp: 4, ac: 10, attackBonus: 2, damage: '1d4', notes: npc.role };
}

export function setChapter(c: Campaign, adv: Adventure, id: string): string[] {
  const chapter = adv.chapters.find((ch) => ch.id === id.trim());
  if (chapter === undefined) throw new Error(`模组里没有章节「${id}」。有：${adv.chapters.map((ch) => ch.id).join('、')}`);
  c.chapter = chapter.id;
  return [
    `进入章节「${chapter.name}」${chapter.goal ? `：${chapter.goal}` : ''}`,
    ...(chapter.dmGuide ? [`【新章节要点 · DM 私有】${chapter.dmGuide}`] : []),
  ];
}

/**
 * 每次改动后统一检查一遍：新知道的场景、任务达成/失败、里程碑、章节可以推进。
 * 提示类（里程碑、章节）记在 announced 里，只提示一次。
 */
export function afterChange(c: Campaign, adv: Adventure): string[] {
  const lines: string[] = [];
  for (const site of adv.sites) {
    if (site.knownWhen !== undefined && !c.knownSites.includes(site.id) && evalCondition(c, adv, site.knownWhen)) {
      c.knownSites.push(site.id);
      lines.push(`玩家知道了「${site.name}」这个地方`);
    }
  }
  for (const site of adv.sites) {
    if (site.kind !== 'hub') continue;
    for (const room of site.rooms) {
      const key = `loc:${room.id}`;
      if (room.knownWhen === undefined || c.revealed.includes(room.id) || c.announced.includes(key)) continue;
      if (evalCondition(c, adv, room.knownWhen)) {
        c.announced.push(key);
        lines.push(`玩家知道了${site.name}的「${room.name}」`);
      }
    }
  }
  for (const quest of adv.quests) {
    const status = c.quests[quest.id];
    if (status !== 'offered' && status !== 'active') continue;
    if (quest.failWhen !== undefined && evalCondition(c, adv, quest.failWhen)) {
      c.quests[quest.id] = 'failed';
      lines.push(`任务「${quest.name}」失败了`);
    } else if (evalCondition(c, adv, quest.completeWhen)) {
      c.quests[quest.id] = 'completed';
      const giver = quest.giver === undefined ? undefined : findNpc(adv, quest.giver);
      lines.push(`任务「${quest.name}」目标达成${quest.reward.atGiver === true && giver !== undefined
        ? `，回去找 ${giver.name} 才能领奖`
        : '，结算奖励用 dnd_story quest status=rewarded'}`);
    }
  }
  for (const m of adv.milestones ?? []) {
    const key = `level:${m.level}`;
    if (!c.announced.includes(key) && evalCondition(c, adv, m.when)) {
      c.announced.push(key);
      lines.push(`里程碑：全队升到 ${m.level} 级${m.text ? `（${m.text}）` : ''}，用 dnd_character update level 改`);
    }
  }
  const chapter = adv.chapters.find((ch) => ch.id === c.chapter);
  // 全队在队 PC（无 PC 时回退非留守随行成员）都进入更高顺位章节的场景时自动往前翻章：
  // 留守/旧档异地 NPC 不阻断翻章；支持非线性推进跳过中间章（如清完第 4 章后从第 3 章直进第 5 章）；回到旧章场景不会倒翻；单人探路不翻章。
  const activePcs = c.characters.filter((ch) => ch.kind === 'pc' && !ch.conditions.includes('死亡') && ch.absent !== true);
  const chapterMembers = activePcs.length > 0
    ? activePcs
    : c.characters.filter(
        (ch) => ch.kind !== 'monster'
          && !ch.conditions.includes('死亡')
          && ch.absent !== true
          && !(ch.kind === 'npc' && (ch.companionStatus === 'stationed' || ch.companionStatus === 'retired')),
      );
  const memberChapters = chapterMembers.map((ch) => siteOfRoom(adv, ch.room ?? c.currentRoom)?.chapter);
  const unifiedChapter = chapterMembers.length > 0
    && memberChapters[0] !== undefined
    && memberChapters.every((id) => id === memberChapters[0])
    ? memberChapters[0]
    : undefined;
  const curIdx = adv.chapters.findIndex((ch) => ch.id === c.chapter);
  const targetIdx = unifiedChapter === undefined ? -1 : adv.chapters.findIndex((ch) => ch.id === unifiedChapter);
  if (unifiedChapter !== undefined && unifiedChapter !== c.chapter && (targetIdx > curIdx || curIdx < 0)) {
    lines.push(...setChapter(c, adv, unifiedChapter));
    return lines;
  }
  const nextVisited = chapter?.next !== undefined
    && adv.sites.some((s) => s.chapter === chapter.next && s.rooms.some((r) => c.revealed.includes(r.id)));
  if (chapter?.exitWhen !== undefined && chapter.next !== undefined && !nextVisited && !c.announced.includes(`chapter:${chapter.id}`)
    && evalCondition(c, adv, chapter.exitWhen)) {
    c.announced.push(`chapter:${chapter.id}`);
    const next = adv.chapters.find((ch) => ch.id === chapter.next);
    lines.push(`本章目标完成，可以进入「${next?.name ?? chapter.next}」（dnd_story chapter id=${chapter.next}）`);
  }
  return lines;
}

// ── 开场 ──

/** 还在开场：新团从 false 开始；旧存档没有这个字段，当作已经开始 */
export function inOpening(c: Campaign): boolean {
  return c.begun === false;
}

/** 开场做完，进入第一个场景：返回给 DM 叙述用的抵达描述和房间的玩家视角 */
export function beginAdventure(c: Campaign, adv: Adventure): { lines: string[]; room: DungeonRoom | undefined } {
  if (!inOpening(c)) throw new Error('已经开场了，不用再 begin');
  c.begun = true;
  const site = siteOfRoom(adv, c.currentRoom);
  const room = site?.rooms.find((r) => r.id === c.currentRoom);
  const lines = ['开场结束，进入第一个场景。'];
  if (site?.arrival) lines.push(`【抵达「${site.name}」，可以念】${site.arrival}`);
  if (room !== undefined) {
    const view = roomView(c, adv, room);
    lines.push(`【玩家视角，可以描述】${view.playerView}`, `【DM 机密，勿念】${view.dmNotes}`);
  }
  return { lines, room };
}

/** 开场阶段注入给 DM 的说明 */
export function openingLines(c: Campaign, adv: Adventure): string[] {
  if (!inOpening(c)) return [];
  const steps = adv.opening ?? [];
  const pcs = c.characters.filter((ch) => ch.kind === 'pc' && ch.absent !== true);
  const missing = pcsWithoutHooks(c);
  // 开场是问来历最自然的时候；带过来的老角色已经留过就不再问
  const hookStep = pcs.length > 0 && missing.length === 0
    ? []
    : [`顺便问问${missing.length > 0 ? ` ${missing.join('、')}` : '每个人'}：角色过去有没有放不下的事（在找的人、欠的债、逃开的地方）。愿意说就用 dnd_hook add 记下他的原话和触发词，不想说就算了，别替他编。`];
  return [
    '【开场还没做完】/dnd new 已经把开场白发到群里了。先带玩家做下面的事，一步一步来、等玩家回应；'
      + '不要描述第一个场景、不要提任何敌人或危险、不要掷骰。玩家都准备好了（或者说「开始吧」）再调用 dnd_story action=begin，按它返回的玩家视角描述第一个场景。',
    ...(steps.length > 0
      ? steps.map((s, i) => `${i + 1}. ${s}`)
      : ['1. 让每个人介绍自己的角色（名字、职业、一两句来历）。', '2. 问清楚队伍怎么上路、谁走前面谁殿后。']),
    ...hookStep,
  ];
}

// ── 读取 ──

/** 房间当前的描述：后面满足条件的变体覆盖前面的 */
export function roomView(c: Campaign, adv: Adventure, room: DungeonRoom): { playerView: string; dmNotes: string } {
  let view = { playerView: room.playerView, dmNotes: room.dmNotes };
  for (const v of room.variants ?? []) {
    if (evalCondition(c, adv, v.when)) view = { playerView: v.playerView ?? view.playerView, dmNotes: v.dmNotes ?? view.dmNotes };
  }
  return view;
}

/** 城镇地点玩家知不知道：去过的、没写 knownWhen 的、条件满足的都算 */
export function locationKnown(c: Campaign, adv: Adventure, room: DungeonRoom): boolean {
  return c.revealed.includes(room.id) || room.knownWhen === undefined || evalCondition(c, adv, room.knownWhen);
}

/** 在某个房间里、没入队也没在打的具名 NPC */
export function npcsIn(c: Campaign, adv: Adventure, roomId: string): Npc[] {
  return adv.npcs.filter((npc) => npcRoom(c, npc) === roomId && npcAlive(c, npc.id) && npcCharacter(c, npc.id) === undefined);
}

/** 某房间里还能触发的事件（已触发的一次性事件、被互斥锁定或前置 requires 未满足的事件不再列出） */
export function pendingTriggers(c: Campaign, adv: Adventure, roomId: string): Trigger[] {
  const room = siteOfRoom(adv, roomId)?.rooms.find((r) => r.id === roomId);
  return (room?.triggers ?? []).filter((t) =>
    t.id !== room?.board?.counter?.finish && (t.once === false || !c.firedTriggers.includes(t.id))
    && mutexConflict(c, adv, t) === undefined
    && (t.requires === undefined || evalCondition(c, adv, t.requires)),
  );
}

/** 与指定房间（条件、变体、触发器、线索知识）相关且当前已生效的剧情 flag 标签，防止重访或战斗接管忽略已解除的机关/状态 */
export function roomActiveFlags(c: Campaign, adv: Adventure, roomId: string): string[] {
  const room = siteOfRoom(adv, roomId)?.rooms.find((r) => r.id === roomId);
  if (room === undefined || c.flags.length === 0) return [];
  const referenced = new Set<string>();
  const addRef = (id: string): void => { referenced.add(id); };
  collectConditionFlags(room.knownWhen, addRef);
  for (const v of room.variants ?? []) collectConditionFlags(v.when, addRef);
  for (const t of room.triggers ?? []) {
    collectConditionFlags(t.requires, addRef);
    for (const id of t.set ?? []) addRef(id);
    for (const id of t.clear ?? []) addRef(id);
  }
  for (const block of room.knowledge ?? []) {
    for (const f of block.facts) {
      collectConditionFlags(f.requires, addRef);
      for (const id of f.set ?? []) addRef(id);
    }
  }
  if (referenced.size === 0) return [];
  const labelById = new Map<string, string>();
  for (const f of adv.flags) {
    if (f.label !== undefined) labelById.set(f.id, f.label);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of c.flags) {
    if (!referenced.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(labelById.get(id) ?? id);
  }
  return out;
}

export function shopLine(shop: NonNullable<DungeonRoom['shop']>): string {
  return `卖 ${shop.sells}${shop.maxPrice !== undefined ? `（单价超过 ${shop.maxPrice} gp 的不卖）` : ''}`;
}

export function short(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function collectConditionFlags(cond: Condition | undefined, visit: (flagId: string) => void): void {
  if (cond === undefined) return;
  if (typeof cond === 'string') { visit(cond); return; }
  if ('all' in cond) { for (const x of cond.all) collectConditionFlags(x, visit); return; }
  if ('any' in cond) { for (const x of cond.any) collectConditionFlags(x, visit); return; }
  if ('not' in cond) { collectConditionFlags(cond.not, visit); return; }
  if ('flag' in cond) visit(cond.flag);
}

const flagChaptersCache = new WeakMap<Adventure, Map<string, Set<string>>>();

/** 推断每条 flag 关联的章节集合（缓存于 Adventure 实例）：任一当前章场景/房间/NPC/任务引用过它，就会留在当前章动态快照中。 */
function flagChaptersOf(adv: Adventure): Map<string, Set<string>> {
  const cached = flagChaptersCache.get(adv);
  if (cached !== undefined) return cached;
  const known = new Set(adv.flags.map((f) => f.id));
  const map = new Map<string, Set<string>>();
  const bind = (flagId: string, chapterId: string | undefined): void => {
    if (chapterId === undefined || !known.has(flagId)) return;
    let set = map.get(flagId);
    if (set === undefined) {
      set = new Set();
      map.set(flagId, set);
    }
    set.add(chapterId);
  };
  for (const f of adv.flags) bind(f.id, f.chapter);
  for (const site of adv.sites) {
    const ch = site.chapter;
    if (ch === undefined) continue;
    collectConditionFlags(site.knownWhen, (id) => bind(id, ch));
    for (const block of site.knowledge ?? []) {
      for (const f of block.facts) {
        collectConditionFlags(f.requires, (id) => bind(id, ch));
        for (const id of f.set ?? []) bind(id, ch);
      }
    }
    for (const room of site.rooms) {
      collectConditionFlags(room.knownWhen, (id) => bind(id, ch));
      for (const v of room.variants ?? []) collectConditionFlags(v.when, (id) => bind(id, ch));
      for (const t of room.triggers ?? []) {
        collectConditionFlags(t.requires, (id) => bind(id, ch));
        for (const id of t.set ?? []) bind(id, ch);
      }
      for (const block of room.knowledge ?? []) {
        for (const f of block.facts) {
          collectConditionFlags(f.requires, (id) => bind(id, ch));
          for (const id of f.set ?? []) bind(id, ch);
        }
      }
    }
  }
  for (const npc of adv.npcs) {
    const ch = siteOfRoom(adv, npc.home.room)?.chapter;
    if (ch === undefined) continue;
    for (const f of npc.knows) {
      collectConditionFlags(f.requires, (id) => bind(id, ch));
      for (const id of f.set ?? []) bind(id, ch);
    }
  }
  for (const q of adv.quests) {
    const ch = q.target.site !== undefined
      ? findSite(adv, q.target.site)?.chapter
      : (q.target.room !== undefined ? siteOfRoom(adv, q.target.room)?.chapter : undefined);
    if (ch === undefined) continue;
    collectConditionFlags(q.completeWhen, (id) => bind(id, ch));
    collectConditionFlags(q.failWhen, (id) => bind(id, ch));
  }
  flagChaptersCache.set(adv, map);
  return map;
}

/**
 * 已达成的带标签剧情进展（按触发先后顺序排列）。
 * currentChapterOnly=true（高频动态快照）：多章节模组只保留当前章关联项 + 全局未归属项，避免把前几章老进度每轮重发；
 * 完整历史放进按 epoch 锁住的 system prompt 背景（dnd-background），不破坏缓存也不丢长章节内关键状态。
 */
export function flagProgressLine(
  c: Campaign,
  adv: Adventure,
  options: { currentChapterOnly?: boolean } = {},
): string | undefined {
  const labelById = new Map<string, string>();
  for (const f of adv.flags) {
    if (f.label !== undefined) labelById.set(f.id, f.label);
  }
  const seen = new Set<string>();
  const items: Array<{ id: string; label: string }> = [];
  for (const id of c.flags) {
    if (seen.has(id)) continue;
    const label = labelById.get(id);
    if (label === undefined) continue;
    seen.add(id);
    items.push({ id, label });
  }
  if (items.length === 0) return undefined;

  const currentChapter = c.chapter || siteOfRoom(adv, c.currentRoom)?.chapter;
  if (options.currentChapterOnly === true && adv.chapters.length > 1 && currentChapter !== undefined) {
    const chaptersByFlag = flagChaptersOf(adv);
    const scoped = items.filter((item) => {
      const chapters = chaptersByFlag.get(item.id);
      return chapters === undefined || chapters.has(currentChapter);
    });
    const otherCount = items.length - scoped.length;
    if (otherCount > 0) {
      if (scoped.length === 0) return `剧情进展（前章 ${otherCount} 项见背景/账本，本章暂无新进展）`;
      return `剧情进展（本章；前章 ${otherCount} 项见背景/账本）：${scoped.map((x) => x.label).join('、')}`;
    }
  }
  return `剧情进展：${items.map((x) => x.label).join('、')}`;
}

/** 团况摘要里的剧情行；单地城、没有剧情内容时返回空 */
export function storySummaryLines(c: Campaign, adv: Adventure, rooms: string[]): string[] {
  const lines: string[] = [];
  if (inOpening(c)) lines.push('开场：还没开始（先做开场，做完调用 dnd_story action=begin；之前别描述第一个场景）');
  const chapter = adv.chapters.find((ch) => ch.id === c.chapter);
  if (chapter !== undefined && (adv.chapters.length > 1 || chapter.goal)) {
    lines.push(`章节：${chapter.name}${chapter.goal ? `｜目标：${chapter.goal}` : ''}`);
  }
  const present = rooms.flatMap((r) => npcsIn(c, adv, r));
  if (present.length > 0) {
    lines.push(`在场 NPC（dnd_lookup npc 看详情）：${present.map((n) => `${n.name}(${n.id}，${ATTITUDE_NAMES[npcAttitude(c, n)]}，${short(n.role, 24)})`).join('；')}`);
  }
  const quests = adv.quests.filter((q) => ['offered', 'active', 'completed'].includes(c.quests[q.id] ?? ''));
  if (quests.length > 0) lines.push(`任务：${quests.map((q) => `${q.name}(${q.id}，${STATUS_NAMES[c.quests[q.id]!]})`).join('；')}`);
  const open = c.leads
    .map((id) => findLead(adv, id))
    .filter((l): l is NonNullable<typeof l> => l !== undefined && (l.resolvedWhen === undefined || !evalCondition(c, adv, l.resolvedWhen)));
  if (open.length > 0) lines.push(`未解决的线索：${open.slice(-5).map((l) => short(l.text, 30)).join('；')}`);
  for (const id of rooms) {
    const shop = siteOfRoom(adv, id)?.rooms.find((r) => r.id === id)?.shop;
    if (shop !== undefined) lines.push(`店铺：${shopLine(shop)}；买卖用 dnd_character 的 add_items / gp_change`);
  }
  const pending = inOpening(c) ? [] : rooms.flatMap((r) => pendingTriggers(c, adv, r));
  if (pending.length > 0) lines.push(`这里可能发生的事件（情况吻合时 dnd_story trigger）：${pending.map((t) => `${t.id}：${t.when}`).join('；')}`);
  const progress = flagProgressLine(c, adv, { currentChapterOnly: true });
  if (progress !== undefined) lines.push(progress);
  return lines;
}

// ── dnd_lookup 用的 DM 卡片 ──

export function npcCard(c: Campaign, adv: Adventure, npc: Npc): string {
  const ch = npcCharacter(c, npc.id);
  const lines = [
    `${npc.name}${npc.aliases?.length ? `（${npc.aliases.join('、')}）` : ''}｜${npc.id}${npc.faction ? `｜${npc.faction}` : ''}`,
    `定位：${npc.role}`,
    `外貌（可描述）：${npc.look}`,
    npc.voice ? `扮演：${npc.voice}` : '',
    `动机：${npc.motive}`,
    `态度：${ATTITUDE_NAMES[npcAttitude(c, npc)]}｜位置：${npcRoom(c, npc)}｜${npcAlive(c, npc.id) ? '活着' : '已死'}｜${c.npcs[npc.id]?.met === true ? '见过' : '没见过'}`
      + `${ch !== undefined ? `｜已上场：${ch.name}（${ch.kind === 'npc' ? '同行' : '敌对'}）` : ''}${npc.canJoin === true ? '｜可以入队' : ''}`,
  ];
  if (npc.spellbook !== undefined && npc.spellbook.length > 0) {
    lines.push(`法术书（可抄/随身法术清单）：${npc.spellbook.join('、')}`);
  }
  if (npc.stat !== undefined && 'hp' in npc.stat && npc.stat.resources !== undefined) {
    const res = normalizeMonsterResources(npc.stat.resources);
    if (res !== undefined) {
      lines.push(`预设法术位/资源：${Object.entries(res).map(([k, r]) => `${k} ${r.current}/${r.max}`).join('、')}`);
    }
  }
  if (npc.escort !== undefined && npc.escort.length > 0) {
    lines.push(`随行护卫（fight=true 自动出场）：${npc.escort.map((e) => `${e.name}×${e.count}`).join('、')}`);
  }
  if (npc.offers?.length) {
    lines.push(`发布任务：${npc.offers.map((id) => {
      const q = findQuest(adv, id);
      return `${q?.name ?? id}(${id}，${c.quests[id] === undefined ? '还没提' : STATUS_NAMES[c.quests[id]!]})`;
    }).join('；')}`);
  }
  if (npc.knows.length > 0) lines.push('知道的事（说之前先 dnd_story fact）：', ...npc.knows.map((f) => factLine(c, adv, f)));
  // 维瑞丝的 knows 是空的，审问时 DM 替她编了个「断崖下的营地」，黑蜘蛛就死在了模组里没有的地方
  lines.push(npc.knows.length > 0
    ? '这几条之外他不知道别的：问到就说不知道。要让他撒谎，先 dnd_chronicle 记一笔「X 撒谎：…」，别让谎话变成真的。'
    : '模组没写他知道什么：审问时只说他亲身经历、亲眼见过的事，不要替他编新的地点、人物、据点或计划。');
  return lines.filter(Boolean).join('\n');
}

function factLine(c: Campaign, adv: Adventure, f: Fact): string {
  const gate = [
    f.via === 'ask' ? '' : f.via,
    f.dc !== undefined ? `DC ${f.dc}` : '',
    f.requires !== undefined ? `需要 ${describeCondition(adv, f.requires)}` : '',
  ].filter(Boolean).join('，');
  return `- [${c.facts.includes(f.id) ? '已说' : '未说'}] ${f.id}${gate ? `（${gate}）` : ''}：${f.text}`;
}

export function questCard(c: Campaign, adv: Adventure, quest: Quest): string {
  const giver = quest.giver === undefined ? undefined : findNpc(adv, quest.giver);
  const r = quest.reward;
  const reward = [r.gp ? `${r.gp} gp` : '', ...(r.items ?? []), r.text ?? ''].filter(Boolean).join('、');
  return [
    `${quest.name}｜${quest.id}｜${c.quests[quest.id] === undefined ? '还没提出' : STATUS_NAMES[c.quests[quest.id]!]}`,
    giver !== undefined ? `发布人：${giver.name}` : '',
    `说明（可以讲给玩家）：${quest.brief}`,
    quest.dmNotes ? `DM：${quest.dmNotes}` : '',
    `目标：${[quest.target.site, quest.target.room].filter(Boolean).join(' / ') || '—'}`,
    `达成条件：${describeCondition(adv, quest.completeWhen)}`,
    quest.failWhen !== undefined ? `失败条件：${describeCondition(adv, quest.failWhen)}` : '',
    `奖励：${reward || '无'}${r.atGiver === true ? '（回去找发布人领）' : ''}`,
  ].filter(Boolean).join('\n');
}

export function siteCard(c: Campaign, adv: Adventure, siteId: string): string {
  const site = findSite(adv, siteId);
  if (site === undefined) throw new Error(`模组里没有场景「${siteId}」。有：${adv.sites.map((s) => s.id).join('、')}`);
  const lines = [
    `${site.name}｜${site.id}｜${c.knownSites.includes(site.id) ? '玩家已知' : '玩家还不知道'}`,
    site.summary ? `概述：${site.summary}` : '',
    site.features ? `通用规则：${site.features}` : '',
    site.arrival ? `抵达时（可念）：${site.arrival}` : '',
    `房间：${site.rooms.map((r) => `${r.name}(${r.id}${c.revealed.includes(r.id) ? '' : '，未探索'})`).join('、')}`,
  ];
  for (const block of site.knowledge ?? []) lines.push(`${block.holder} 知道：`, ...block.facts.map((f) => factLine(c, adv, f)));
  return lines.filter(Boolean).join('\n');
}

export function roomCard(c: Campaign, adv: Adventure, room: DungeonRoom): string {
  const view = roomView(c, adv, room);
  const activeFlags = roomActiveFlags(c, adv, room.id);
  const lines = [
    `${room.name}｜${room.id}｜${siteOfRoom(adv, room.id)?.name ?? ''}${c.revealed.includes(room.id) ? '' : '｜未探索'}`,
    `【玩家视角】${view.playerView}`,
    `【DM】${view.dmNotes}`,
    ...(activeFlags.length > 0 ? [`【本房已生效状态】${activeFlags.join('；')}`] : []),
  ];
  if (room.shop !== undefined) lines.push(`店铺：${shopLine(room.shop)}`);
  if (room.knownWhen !== undefined) lines.push(`${locationKnown(c, adv, room) ? '玩家已知' : '玩家还不知道'}这个地方（需要 ${describeCondition(adv, room.knownWhen)}）`);
  for (const t of room.triggers ?? []) {
    const conflict = mutexConflict(c, adv, t);
    const statusTag = c.firedTriggers.includes(t.id)
      ? '（已触发）'
      : (conflict !== undefined ? `（与 ${conflict} 互斥已锁）` : '');
    const mutexTag = t.mutex?.length ? `［互斥：${t.mutex.join('、')}］` : '';
    lines.push(`事件 ${t.id}${statusTag}${mutexTag}：当 ${t.when}${t.requires !== undefined ? `（需要 ${describeCondition(adv, t.requires)}）` : ''} → ${t.then}`);
  }
  for (const block of room.knowledge ?? []) lines.push(`${block.holder} 知道：`, ...block.facts.map((f) => factLine(c, adv, f)));
  const npcs = npcsIn(c, adv, room.id);
  if (npcs.length > 0) lines.push(`NPC：${npcs.map((n) => `${n.name}(${n.id})`).join('、')}`);
  return lines.join('\n');
}

// ── brief=true 的一行摘要：只回答「谁在、状态怎样、还有什么没做」，详情再查完整卡片 ──

/** 怪物只给伤势词：数字给了就会被说出去（见 dnd-tools 的 SECRET_NOTE） */
function statusTag(ch: Character): string {
  return `${ch.name} ${ch.kind === 'monster' ? woundLabel(ch) : `HP${ch.hp}/${ch.maxHp}`}${ch.conditions.length > 0 ? `[${ch.conditions.join(',')}]` : ''}`;
}

export function roomBrief(c: Campaign, adv: Adventure, room: DungeonRoom): string {
  // 和 campaign.roomOf 同一口径；这里只能引类型，所以内联
  const here = c.characters.filter((ch) => ch.absent !== true && (ch.kind === 'monster' ? ch.room : (ch.room ?? c.currentRoom)) === room.id);
  const npcs = npcsIn(c, adv, room.id);
  const pending = pendingTriggers(c, adv, room.id);
  const unsaid = (room.knowledge ?? []).flatMap((b) => b.facts).filter((f) => !c.facts.includes(f.id));
  return [
    `${room.name}(${room.id})${c.revealed.includes(room.id) ? '' : '[未探索]'}`,
    `在场：${here.map(statusTag).join('、') || '无'}`,
    npcs.length > 0 ? `NPC：${npcs.map((n) => `${n.name}(${n.id},${ATTITUDE_NAMES[npcAttitude(c, n)]})`).join('、')}` : '',
    pending.length > 0 ? `待触发：${pending.map((t) => t.id).join(',')}` : '',
    unsaid.length > 0 ? `未说信息：${unsaid.map((f) => f.id).join(',')}` : '',
    room.shop !== undefined ? '有店铺' : '',
  ].filter(Boolean).join('｜');
}

export function npcBrief(c: Campaign, npc: Npc): string {
  const ch = npcCharacter(c, npc.id);
  const unsaid = npc.knows.filter((f) => !c.facts.includes(f.id));
  const offers = (npc.offers ?? []).map((id) => `${id}:${c.quests[id] ?? '未提'}`);
  return [
    `${npc.name}(${npc.id})`,
    ATTITUDE_NAMES[npcAttitude(c, npc)],
    `@${npcRoom(c, npc)}`,
    npcAlive(c, npc.id) ? '' : '已死',
    c.npcs[npc.id]?.met === true ? '见过' : '没见过',
    ch !== undefined ? `已上场 ${statusTag(ch)}` : '',
    unsaid.length > 0 ? `未说：${unsaid.map((f) => f.id).join(',')}` : '',
    offers.length > 0 ? `任务 ${offers.join(',')}` : '',
  ].filter(Boolean).join('｜');
}

export function leadsCard(c: Campaign, adv: Adventure): string {
  if (adv.leads.length === 0) return '这个模组没有线索。';
  return adv.leads.map((l) => {
    const known = c.leads.includes(l.id);
    const resolved = l.resolvedWhen !== undefined && evalCondition(c, adv, l.resolvedWhen);
    const to = Object.entries(l.points).map(([k, v]) => `${k}:${v}`).join(' ');
    return `- [${known ? (resolved ? '已解决' : '已知') : '未知'}] ${l.id} → ${to}：${l.text}`;
  }).join('\n');
}

/**
 * 开战/战斗交接用的周遭动态上下文（仅 DM 可见，不含 AC/HP/DC）：
 * 1) 当前房间未触发的可能事件（pendingTriggers）；
 * 2) 相邻房间中尚未清空的活物守卫（已建卡存活怪物、未探索预设遭遇名与数量、活着的具名 NPC）。
 * 让主 DM 与专用战斗代理都知道周围有哪些潜在增援，可按轮次用 dnd_initiative alert/reinforce 调度。
 */
export function combatSurroundingContext(c: Campaign, adv: Adventure, roomId: string): string {
  const graph = roomGraph(adv);
  const lines: string[] = [];

  const pending = pendingTriggers(c, adv, roomId);
  if (pending.length > 0) {
    lines.push(`- 本房待触发事件（吻合时用 dnd_initiative action="reinforce" trigger="<id>" 或 dnd_story trigger）：${pending.map((t) => `${t.id}（${t.when}）`).join('；')}`);
  }

  const seenNeighbors = new Set<string>();
  for (const exit of exitsOf(graph, roomId)) {
    if (seenNeighbors.has(exit.to)) continue;
    seenNeighbors.add(exit.to);
    const adj = findRoom(graph, exit.to);
    if (adj === undefined) continue;
    const parts: string[] = [];
    const liveMonsters = c.characters.filter(
      (ch) => ch.kind === 'monster' && ch.room === adj.id && ch.hp > 0 && !ch.conditions.includes('死亡'),
    );
    if (liveMonsters.length > 0) {
      parts.push(`存活怪物：${liveMonsters.map((m) => m.name).join('、')}`);
    } else if (!c.spawned.includes(adj.id) && (adj.encounter?.length ?? 0) > 0) {
      parts.push(`未刷出遭遇：${adj.encounter!.map((m) => (m.count > 1 ? `${m.name}×${m.count}` : m.name)).join('、')}`);
    }
    const adjNpcs = npcsIn(c, adv, adj.id).filter((n) => npcCharacter(c, n.id) === undefined);
    if (adjNpcs.length > 0) {
      parts.push(`NPC：${adjNpcs.map((n) => `${n.name}(${ATTITUDE_NAMES[npcAttitude(c, n)]})`).join('、')}`);
    }
    if (parts.length > 0) {
      const hiddenTag = exit.hidden === true ? '[暗门]' : '';
      lines.push(`- 邻室「${adj.name}」(${adj.id}，经「${exit.label}」${hiddenTag})：${parts.join('；')}`);
    }
  }

  if (lines.length === 0) return '';
  return [
    '【DM · 本房待触发事件与邻室守卫（仅作动静/增援参考，勿剧透；设轮次提醒用 dnd_initiative alert，确认增援用 reinforce）】',
    ...lines,
  ].join('\n');
}
