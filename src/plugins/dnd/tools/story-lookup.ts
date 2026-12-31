/** 剧情动作、模组查询与探索提示。 */
import {
  ATTITUDES, type Adventure, type Attitude, type Npc, QUEST_STATUSES, type QuestStatus, type Site, findNpc,
  findQuest, findSite, roomGraph,
} from '../../../dnd/adventure.ts';
import {
  type ExcludedEntityMeta, adaptationSummaryLines, findExcludedEntity, resolveEntityAlias,
} from '../../../dnd/adaptation.ts';
import { factionSummaryLines, findFaction, formatFaction } from '../../../dnd/factions.ts';
import {
  type Campaign, type CharacterInput, changeInventory, isAbsent, isOut, pushLog, requireCharacter,
  resolveFightRoom, spawnEncounter, spawnMonsters, upsertCharacter,
} from '../../../dnd/campaign.ts';
import {
  formatEntry, formatSummaryHit, openEntries, recentEntries, searchEntries, searchSummaries,
} from '../../../dnd/chronicle.ts';
import { resolveRoom } from '../../../dnd/dungeon.ts';
import {
  type NpcState, beginAdventure, fireTrigger, leadsCard, learnLead, npcAlive, npcBrief, npcCard, npcCharacter,
  npcCharacterInput, npcRoom, questCard, revealFact, roomBrief, roomCard, setChapter, setFlag, setQuestStatus,
  siteCard, updateNpc,
} from '../../../dnd/story.ts';
import { str, int } from './shared.ts';
import { narrativeDefeat, resetDevices, trackSpawn } from '../../../dnd/devices.ts';

/** 防止通过 create 重新捏造模组已有 NPC。已死的只拦同名，仍允许创建替身。 */
export function moduleNpcNamed(c: Campaign, adventure: Adventure, name: string): Npc | undefined {
  const bare = name.replace(/\d+$/, '');
  return adventure.npcs.find((npc) => {
    if (npcCharacter(c, npc.id) !== undefined) return false;
    const names = [npc.name, ...(npc.aliases ?? [])].filter((n) => n.length >= 2);
    return npcAlive(c, npc.id) ? names.some((n) => bare.includes(n)) : names.includes(bare);
  });
}

/** 存档记他死了、桌上又说他活着时该怎么办 */
export function reviveHint(npc: Npc): string {
  return `存档记 ${npc.name} 已死。本桌裁定他其实没死，就先 dnd_story npc ${npc.id} alive=true，再 fight=true 或 join=true（数据照模组，要加强用 hp 和 dnd_character update）。`;
}

export function readChronicle(c: Campaign, action: 'search' | 'list', query: string | undefined): string {
  if (action === 'search') {
    if (query === undefined) throw new Error('dnd_chronicle search 要给 query');
    const found = searchEntries(c, query);
    const summaryHits = searchSummaries(c, query);
    const lines = [
      ...found.map(formatEntry),
      ...summaryHits.map(formatSummaryHit),
    ];
    return lines.length > 0
      ? lines.join('\n')
      // 账本与进度都有记录边界，查不到不等于没发生：别让模型据此否认玩家
      : `账本与进度存档里都没搜到「${query}」。没记录不等于没发生，换个词再搜，或问玩家。`;
  }
  const open = openEntries(c);
  const recent = recentEntries(c, 15).filter((e) => e.open !== true);
  return [
    `未了结（${open.length}）：${open.length > 0 ? `\n${open.map(formatEntry).join('\n')}` : '无'}`,
    `最近：${recent.length > 0 ? `\n${recent.map(formatEntry).join('\n')}` : '无'}`,
  ].join('\n');
}

/** 刷出来的怪：只留打法要点，HP/AC 不给（见 SECRET_NOTE） */
export function spawnLine(m: { name: string; notes?: string | undefined }): string {
  return `${m.name}${m.notes ? `（${m.notes}）` : ''}`;
}
/** dnd_story 的各个动作；返回事件文字。抛错时 mutate 不落盘，所以先校验再改 */
export function storyAction(
  c: Campaign,
  adventure: Adventure,
  action: string,
  id: string,
  args: Record<string, unknown>,
  srdBase?: Omit<CharacterInput, 'name'>,
): string[] {
  if (action === 'begin') {
    const { lines, room } = beginAdventure(c, adventure);
    const spawned = room === undefined ? [] : spawnEncounter(c, room);
    if (spawned.length > 0) {
      lines.push(`【DM 机密】这里的敌人：${spawned.map(spawnLine).join('；')}`);
    }
    return lines;
  }
  if (id.length === 0) throw new Error('dnd_story: id 不能为空');
  if (action === 'resolve') return narrativeDefeat(c, id, args.defeated === true);
  if (action === 'trigger') {
    const result = fireTrigger(c, adventure, id);
    const lines = [...result.lines];
    if (result.spawn.length > 0) {
      const made = spawnMonsters(c, result.room.id, result.spawn);
      trackSpawn(c, result.room, id, made);
      if (made[0]?.deviceOrigin) lines.push('【DM】本组已绑定机关，同房死亡自动记进度。仅在已明确裁定叙事速清全灭时用 dnd_story resolve id=' + id + ' defeated=true，不要直接删卡。');
      lines.push(`【DM 机密】「${result.room.name}」出现：${made.map((m) => m.name).join('；')}`);
    }
    return lines;
  }
  if (action === 'fact') return revealFact(c, adventure, id, args.passed === true).lines;
  if (action === 'lead') return learnLead(c, adventure, id);
  if (action === 'flag') {
    const room = roomGraph(adventure).rooms.find(r => r.board?.counter?.flag === id);
    if (room && args.on !== false) throw new Error('该标志由机关完成条件自动设置，不能跳过结算');
    if (room && c.flags.includes(id)) resetDevices(c, room);
    return setFlag(c, adventure, id, args.on !== false);
  }
  if (action === 'chapter') return setChapter(c, adventure, id);
  if (action === 'quest') {
    const status = str(args.status) as QuestStatus | undefined;
    if (status === undefined || !QUEST_STATUSES.includes(status)) throw new Error(`dnd_story quest 要传 status：${QUEST_STATUSES.join('/')}`);
    const reward = findQuest(adventure, id)?.reward;
    const pays = status === 'rewarded' && ((reward?.gp ?? 0) > 0 || reward?.items?.length);
    const to = pays ? requireCharacter(c, str(args.to) ?? '') : undefined;
    const change = setQuestStatus(c, adventure, id, status);
    if (to !== undefined && change.reward !== undefined) {
      changeInventory(c, to.name, change.reward.items ?? [], [], change.reward.gp ?? 0);
      change.lines.push(`${to.name} 拿到：${[change.reward.gp ? `${change.reward.gp} gp` : '', ...(change.reward.items ?? [])].filter(Boolean).join('、')}`);
    }
    return change.lines;
  }
  if (action === 'npc') {
    const npc = findNpc(adventure, id);
    if (npc === undefined) throw new Error(`模组里没有 NPC「${id}」。有：${adventure.npcs.map((n) => n.id).join('、') || '（无）'}`);
    const attitude = str(args.attitude) as Attitude | undefined;
    if (attitude !== undefined && !ATTITUDES.includes(attitude)) throw new Error(`attitude 只能是 ${ATTITUDES.join('/')}`);
    if (args.join === true || args.fight === true) {
      if (args.join === true && args.fight === true) throw new Error('join 和 fight 只能选一个');
      const mode = args.join === true ? 'join' : 'fight';
      if (!npcAlive(c, npc.id)) throw new Error(`${npc.name} 已经死了。${reviveHint(npc)}`);
      const hp = int(args.hp);
      const { character, created } = upsertCharacter(c, { ...npcCharacterInput(c, npc, mode, srdBase), ...(hp !== undefined ? { hp } : {}) });
      // 态度本来就对时 updateNpc 只回一句「已更新」，上场这里不用重复
      const lines = updateNpc(c, adventure, npc.id, { met: true, attitude: attitude ?? (mode === 'fight' ? 'hostile' : 'friendly') }).lines
        .filter((l) => l !== `${npc.name} 已更新`);
      lines.unshift(mode === 'join'
        ? `${character.name} ${created ? '加入队伍（已建卡）' : '重新跟着队伍'}${npc.canJoin === true ? '' : '（模组没写他会入队，确认剧情说得通）'}`
        : `${character.name} 和队伍敌对${created ? `（已建卡，在 ${character.room}）` : '，转为敌人'}`);
      if (mode === 'fight' && created && npc.escort?.length) {
        const escortRoom = character.room ?? c.currentRoom;
        const made = spawnMonsters(c, escortRoom, npc.escort);
        if (made.length > 0) {
          lines.push(`【DM 机密】随行护卫同步出场（${escortRoom}）：${made.map(spawnLine).join('；')}`);
        }
      }
      if (npc.spellbook?.length) {
        lines.push(`【DM】${npc.name} 持有法术书（共 ${npc.spellbook.length} 门法术，可用 dnd_lookup kind="npc" id="${npc.id}" 查看完整清单）。`);
      }
      return lines;
    }
    const patch: NpcState = {};
    if (attitude !== undefined) patch.attitude = attitude;
    const room = str(args.room);
    if (room !== undefined) patch.room = resolveRoom(roomGraph(adventure), room)?.id ?? room;
    if (typeof args.met === 'boolean') patch.met = args.met;
    if (typeof args.alive === 'boolean') patch.alive = args.alive;
    if (Object.keys(patch).length === 0) throw new Error('dnd_story npc 至少要传 attitude/room/met/alive/join/fight 之一');
    return updateNpc(c, adventure, npc.id, patch).lines;
  }
  throw new Error(`dnd_story 不认识的 action: ${action}`);
}

const ENTITY_LABELS: Record<ExcludedEntityMeta['kind'], string> = {
  npc: 'NPC', site: '场景', chapter: '章节', faction: '势力', quest: '任务',
};

function exclusion(adventure: Adventure, id: string, kind?: ExcludedEntityMeta['kind']): string | undefined {
  const meta = findExcludedEntity(adventure, kind, id);
  if (!meta) return;
  const reason = meta.reason ? `（原因：${meta.reason}）` : '';
  return `【本战役已裁剪/移除】${ENTITY_LABELS[meta.kind]}「${meta.name}」（${meta.id}）不在本战役出场${reason}。`;
}

function missingEntity(adventure: Adventure, id: string | undefined, kind: 'room' | 'npc' | 'quest' | 'faction'): string {
  const excluded = id !== undefined && exclusion(adventure, id, kind === 'room' ? undefined : kind);
  if (excluded) return excluded;
  const label = kind === 'room' ? '房间' : kind === 'npc' ? ' NPC' : ENTITY_LABELS[kind];
  throw new Error(`没有这个${label}: ${id}`);
}

function entityAdaptationHint(adventure: Adventure, kind: 'npc' | 'site', canonicalId: string): string | undefined {
  const entity = resolveEntityAlias(adventure, canonicalId, kind);
  if (entity === undefined) return undefined;
  const parts: string[] = [];
  const note = entity.canonNote?.trim();
  if (note) parts.push(note);
  const fields = Object.keys(entity.override ?? {});
  if (fields.length) parts.push(`已覆写字段：${fields.join('、')}`);
  if (entity.sources.length > 1) {
    parts.push(`跨本合并来源：${entity.sources.map((s) => `${s.book}:${s.ref}`).join(' + ')}`);
  }
  return parts.length > 0 ? `【改编覆写/统一设定】${parts.join('｜')}` : undefined;
}

function lookupSite(c: Campaign, adventure: Adventure, site: Site): string {
  const { sourceRef: ref, recommendedLevels: levels } = site;
  const lines = [siteCard(c, adventure, site.id)];
  const level = levels && `${levels.min}-${levels.max} 级`;
  const source = [ref?.book && `原书：${ref.book}`, ref?.chapter && `章节：${ref.chapter}`, ref?.notes].filter(Boolean);
  if (site.status === 'outline') {
    lines.push(['【大纲占位场景（outline）】尚未精拆', level && `推荐等级 ${level}`, source.join('；')].filter(Boolean).join('｜'));
  } else {
    if (level) lines.push(`推荐等级：${level}`);
    if (source.length) lines.push(`原书参考：${source.join('｜')}`);
  }
  const hint = entityAdaptationHint(adventure, 'site', site.id);
  if (hint) lines.push(hint);
  return lines.join('\n');
}

/** 安全应用时钟/里程碑触发的 flag：已声明的调用 setFlag 落盘并写日志，未声明的给温和告警行继续完成。 */
export function applyClockFlags(c: Campaign, adventure: Adventure, flagIds: readonly string[]): string[] {
  if (flagIds.length === 0) return [];
  const declared = new Set(adventure.flags.map((f) => f.id));
  const lines: string[] = [];
  for (const rawId of flagIds) {
    const flagId = rawId.trim();
    if (!flagId) continue;
    if (!declared.has(flagId)) {
      lines.push(`⚠ 时钟里程碑引用了未在模组 flags 声明的「${flagId}」（已跳过自动设置，时钟仍正常推进）`);
      continue;
    }
    const changed = setFlag(c, adventure, flagId, true);
    for (const line of changed) {
      if (line.startsWith('flag +')) pushLog(c, line);
    }
    lines.push(...changed);
  }
  return lines;
}

function adaptationCard(adventure: Adventure, id: string | undefined, brief: boolean): string {
  if (id !== undefined) {
    const excluded = exclusion(adventure, id);
    if (excluded) return excluded;
    const entity = resolveEntityAlias(adventure, id);
    if (entity !== undefined) {
      return [
        `【改编实体 · ${entity.kind}】${entity.name}（${entity.canonicalId}）`,
        ...(entity.aliases?.length ? [`别名：${entity.aliases.join('、')}`] : []),
        `来源底座：${entity.sources.map((s) => `${s.book}:${s.ref}`).join(' + ')}${entity.primaryBook ? `（主条目：${entity.primaryBook}）` : ''}`,
        ...(entity.canonNote ? [`统一设定：${entity.canonNote}`] : []),
        ...(entity.override ? [`覆写字段：${JSON.stringify(entity.override)}`] : []),
      ].join('\n');
    }
  }
  const lines = adaptationSummaryLines(adventure);
  const outlines = adventure.sites.filter((s) => s.status === 'outline');
  if (lines.length === 0 && outlines.length === 0) {
    return id !== undefined ? `改编层中未找到「${id}」，当前模组也未配置 adaptation.json。` : '当前模组未配置改编清单（adaptation.json）。';
  }
  if (!brief && adventure.adaptation !== undefined) {
    const canonList = adventure.adaptation.entities.filter((e) => e.canonNote?.trim() || e.override !== undefined);
    if (canonList.length > 0) {
      lines.push('【改编覆写/统一设定清单】');
      for (const e of canonList.slice(0, 12)) {
        lines.push(`- ${e.name}(${e.canonicalId})：${e.canonNote?.trim() ?? `覆写 ${Object.keys(e.override ?? {}).join('、')}`}`);
      }
    }
    if (adventure.adaptation.excluded.length > 0) {
      lines.push('【本战役已裁剪实体】');
      for (const ex of adventure.adaptation.excluded.slice(0, 12)) {
        lines.push(`- ${ex.name}(${ex.id}) [${ex.kind}]${ex.reason ? `：${ex.reason}` : ''}`);
      }
    }
  }
  if (outlines.length > 0) {
    lines.push('【未精拆大纲副本（outline）】');
    for (const s of outlines) {
      const lvl = s.recommendedLevels !== undefined ? `推荐 ${s.recommendedLevels.min}-${s.recommendedLevels.max} 级` : '未标等级';
      const ref = [s.sourceRef?.book, s.sourceRef?.chapter].filter(Boolean).join('·');
      lines.push(`- ${s.name}(${s.id})｜${lvl}${ref ? `｜${ref}` : ''}`);
    }
  }
  if (id !== undefined) lines.unshift(`改编层未直接命中「${id}」，以下为全战役改编概览：`);
  return lines.join('\n');
}

/** dnd_lookup：模组内容的 DM 视角卡片；不传 id 时列出这一类 */
export function lookup(c: Campaign, adventure: Adventure, kind: string, id: string | undefined, brief = false): string {
  if (kind === 'leads') return leadsCard(c, adventure);
  if (kind === 'faction') {
    if (id === undefined) {
      const lines = factionSummaryLines(c, true);
      if (lines.length > 0) return lines.join('\n');
      if (adventure.factions?.length) {
        return ['【DM · 势力表（模组预设）】', ...adventure.factions.map((f) => `- ${f.name}(${f.id})：${f.summary ?? f.goal ?? '暂无简介'}`)].join('\n');
      }
      return '当前战役没有记录势力。';
    }
    const faction = findFaction(c, adventure, id);
    if (faction !== undefined) return formatFaction(faction, !brief);
    return missingEntity(adventure, id, 'faction');
  }
  if (kind === 'adaptation') return adaptationCard(adventure, id, brief);
  if (kind === 'npc') {
    if (id === undefined) {
      if (adventure.npcs.length === 0) return '这个模组没有具名 NPC。';
      return adventure.npcs.map((n) => `- ${n.id} ${n.name}：${n.role}（${npcRoom(c, n)}${npcAlive(c, n.id) ? '' : '，已死'}）`).join('\n');
    }
    const npc = findNpc(adventure, id);
    if (!npc) return missingEntity(adventure, id, 'npc');
    if (brief) return npcBrief(c, npc);
    const card = npcCard(c, adventure, npc);
    const adaptHint = entityAdaptationHint(adventure, 'npc', npc.id);
    return adaptHint !== undefined ? `${adaptHint}\n${card}` : card;
  }
  if (kind === 'quest') {
    if (id === undefined) {
      if (adventure.quests.length === 0) return '这个模组没有任务。';
      return adventure.quests.map((q) => `- ${q.id} ${q.name}：${c.quests[q.id] ?? '还没提出'}`).join('\n');
    }
    const quest = findQuest(adventure, id);
    if (!quest) return missingEntity(adventure, id, 'quest');
    return questCard(c, adventure, quest);
  }
  if (kind === 'site') {
    if (id === undefined) {
      if (adventure.sites.length === 1) return lookupSite(c, adventure, adventure.sites[0]!);
    } else {
      const lower = id.trim().toLowerCase();
      const site = findSite(adventure, id) ?? adventure.sites.find((s) => s.name.toLowerCase() === lower);
      if (site) return lookupSite(c, adventure, site);
      const excluded = exclusion(adventure, id, 'site');
      if (excluded) return excluded;
    }
    // 没找到（常见是传了模组 id）就列出全部场景
    return (id === undefined ? '' : `没有场景「${id}」，模组里的场景：\n`) + adventure.sites.map((s) => `- ${s.id} ${s.name}${s.status === 'outline' ? '[outline]' : ''}${c.knownSites.includes(s.id) ? '' : '（玩家还不知道）'}${s.summary ? `：${s.summary}` : ''}`).join('\n');
  }
  if (kind === 'room') {
    const room = resolveRoom(roomGraph(adventure), id ?? resolveFightRoom(c));
    if (!room) return missingEntity(adventure, id, 'room');
    return brief ? roomBrief(c, adventure, room) : roomCard(c, adventure, room);
  }
  throw new Error(`dnd_lookup 不认识的 kind: ${kind}`);
}
/** 拿去对背景钩子触发词的 NPC 文字：名字、别名、身份、阵营、外貌 */
export function npcSceneText(npc: Npc): string {
  return [npc.name, ...(npc.aliases ?? []), npc.role, npc.faction ?? '', npc.look].join('\n');
}

/** 模组没写人数时按官方默认 4 人 */
export const DEFAULT_PARTY_SIZE = 4;

/**
 * 本桌人比模组多时，刷怪那一步给出调强度的规矩。11-08 的内兹纳是现场凭感觉加强的（多一发火球、HP 照现编的 45 算），
 * 也没先跟桌上说；规矩放在刷怪的结果里，DM 正好在决定这一场怎么打。
 */
export function partySizeHint(c: Campaign, adventure: Adventure): string | undefined {
  const pcs = c.characters.filter((ch) => ch.kind === 'pc' && !isOut(ch) && !isAbsent(ch)).length;
  const design = adventure.partySize ?? DEFAULT_PARTY_SIZE;
  if (pcs <= design) return undefined;
  return `【DM】模组按 ${design} 人写，本桌 ${pcs} 人。要调就在开打前定：小怪最多 ${Math.floor(pcs * 1.5)} 只（PC 数 ×1.5）；`
    + '首领 HP 最多按模组卡 ×1.5（以 dnd_lookup 查到的模组数值为准）；想加压力先换一只更强的、或给网、黑暗、地形，别堆数量。'
    + '调过就先在群里说一句「这一段我上调过」（不说细节），再 dnd_chronicle add kind=ruling 记下调了什么。';
}
