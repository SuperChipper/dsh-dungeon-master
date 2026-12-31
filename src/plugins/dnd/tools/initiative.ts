/** dnd_initiative。先攻数据由 campaign 维护，这里处理工具参数、回合通知和 DM 提示。 */
import { roomGraph, type Adventure } from '../../../dnd/adventure.ts';
import {
  type Campaign, type InitiativeState, type StartInitiativeOptions,
  addRoundAlert, assertCanEndTurn, clearReadiedAction, endInitiative, fightRooms, gotoTurn, joinInitiative,
  leaveInitiative, nextTurn, pauseInitiative, removeRoundAlert, resolveFightRoom, resumeInitiative,
  setReadiedAction, skipSurprised, spawnEncounter, spawnMonsters, startInitiative,
} from '../../../dnd/campaign.ts';
import { battleLines, unplaced } from '../../../dnd/battlefield.ts';
import { combatParticipantCard } from '../../../dnd/combat-context.ts';
import { assertNoPending, findCharacter, inInitiative, isOut, pushLog, requireCharacter, requireInitiative } from '../../../dnd/combat-state.ts';
import { findRoom, resolveRoom, type RoomGraph } from '../../../dnd/dungeon.ts';
import { is5r } from '../../../dnd/rules.ts';
import { settleOngoingSaves } from '../../../dnd/save-effect.ts';
import { combatSurroundingContext, fireTrigger } from '../../../dnd/story.ts';
import { trackSpawn } from '../../../dnd/devices.ts';
import {
  battlemapHint, combatTurnPrompt, fightRoom, initiativeBonusArg, orderLine, positionNote, resolveRoomId,
} from './combat-setup.ts';
import { int, str, strList, type Exec, type ToolKit } from './shared.ts';

type Args = Record<string, unknown>;

function rehearsalOptions(args: Args) {
  const rehearsalHp: Record<string, number> = {};
  const raw = args.rehearsal_hp;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      const name = key.trim(), hp = int(value);
      if (name && hp !== undefined && hp > 0) rehearsalHp[name] = hp;
    }
  }
  // 传空对象也会触发非演练模式的校验，只保留有效的血量覆盖。
  return {
    rehearsalHp: Object.keys(rehearsalHp).length ? rehearsalHp : undefined,
    temporaryMonsters: strList(args.temporary_monsters),
  };
}

function alertRoom(graph: RoomGraph, raw: unknown): string | undefined {
  const room = str(raw);
  return room && (resolveRoom(graph, room)?.id ?? room);
}

function startAlerts(graph: RoomGraph, raw: unknown): StartInitiativeOptions['alerts'] {
  if (!Array.isArray(raw)) return;
  return raw.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const data = entry as Args;
    const atRound = int(data.at_round ?? data.atRound);
    const text = str(data.text);
    if (atRound === undefined || atRound < 1 || !text) return [];
    return [{ atRound, text, fromRoom: alertRoom(graph, data.from_room ?? data.fromRoom) }];
  });
}

function unusedBonus(bonus: Record<string, string>, names: ReadonlySet<string>, list: string): string {
  const unused = Object.keys(bonus).filter((n) => !names.has(n));
  return unused.length ? `\n【DM】bonus 里这几个名字不在${list}里，没算进去：${unused.join('、')}` : '';
}

/** 指针变动时通知按钮模块，委派的开场由战斗代理接管。 */
function announceTurn(kit: ToolKit, c: Campaign, exec: Exec, actor: string, force = false): string {
  kit.deps.onTurnChange?.(kit.recordOf(exec));
  return combatTurnPrompt(c, actor, { recentSenders: kit.sendersOf(exec), globalEffects: kit.service.globalEffects(), force });
}

function start(kit: ToolKit, c: Campaign, adventure: Adventure, args: Args, exec: Exec): string {
  assertNoPending(c, '开战');
  if (c.initiative !== undefined) throw new Error('已经在战斗中了，用 next 推进或 end 结束');
  const graph = roomGraph(adventure);
  const room = resolveRoomId(graph, args.room);
  const surprised = strList(args.surprised) ?? [];
  const bonus = initiativeBonusArg(args.bonus);
  const { roller } = kit.service;
  const rolls = startInitiative(c, roller, strList(args.participants), room, bonus, surprised, {
    rehearsal: args.rehearsal === true, ...rehearsalOptions(args), alerts: startAlerts(graph, args.alerts),
  });
  const { skipped } = skipSurprised(c);
  const state = requireInitiative(c);
  const current = state.order[state.turn]!.name;
  const effects = kit.service.globalEffects();
  const saves = skipped.flatMap((actor) => [
    ...settleOngoingSaves(c, actor, 'target_turn_start', roller, effects, 1),
    ...settleOngoingSaves(c, actor, 'target_turn_end', roller, effects, 1),
  ]);
  saves.push(...settleOngoingSaves(c, current, 'target_turn_start', roller, effects));
  const battleRoom = room ?? resolveFightRoom(c);
  const names = rolls.map((r) => r.name);
  const away = positionNote(c, adventure, names, new Set([battleRoom]));
  const field = battlemapHint(c, adventure, battleRoom);
  const surrounding = state.rehearsal ? '' : combatSurroundingContext(c, adventure, battleRoom);
  const delegated = kit.deps.onCombatStart?.(kit.recordOf(exec), field) === true;
  const turn = delegated ? `当前 ${current}` : announceTurn(kit, c, exec, current);
  const lines = ['先攻：', ...rolls.map((r, i) => `${i + 1}. ${r.name} ${r.detail}`)];
  lines.push(delegated ? '【战斗委派】回复只叙述开场并停下。回复结束后战斗代理自动接手场地图、摆位和当前回合；不要再用主 DM 结算攻击或 next。' : field);
  if (state.rehearsal) lines.push('【演练模式】已保存演练前快照；演练期间的地形、伤害与消耗在 dnd_initiative end 时自动恢复，不污染真实地图与账本。');
  if (surprised.length) {
    lines.push(is5r(c)
      ? `【突袭（5R）】受惊者已在先攻检定中自动承受劣势（不再跳过第 1 轮，也不阻塞反应）：${surprised.join('、')}。`
      : `【突袭】受惊的人第 1 轮整回合由工具跳过，跳过之前也不能反应：${surprised.join('、')}。不用叫他们点结束回合。`
        + (skipped.length ? `已跳过：${skipped.join('、')}。` : ''));
  }
  if (saves.length) lines.push('【开战状态结算】', ...saves);
  if (surrounding) lines.push(surrounding);
  if (state.roundAlerts?.length) lines.push(`【DM · 已登记轮次提醒】${state.roundAlerts.map((a) => `#${a.id}[第${a.atRound}轮] ${a.text}`).join('；')}`);
  lines.push(`第 ${state.round} 轮，${turn}${away}${unusedBonus(bonus, new Set(names), '参战者')}`);
  return lines.join('\n');
}

/** 增援可同时来自事件生成和邻室调入。先确定名单，最后与普通 join 共用掷骰与顺位提示。 */
function reinforcements(c: Campaign, adventure: Adventure, args: Args, lines: string[]): string[] {
  requireInitiative(c);
  const graph = roomGraph(adventure);
  const dstRoom = resolveRoomId(graph, args.room) ?? fightRoom(c);
  const dstName = findRoom(graph, dstRoom)?.name ?? dstRoom;
  const trigId = str(args.trigger);
  const fromArg = str(args.from_room);
  if (trigId === undefined && fromArg === undefined) {
    throw new Error('dnd_initiative reinforce 需要传 from_room（来源房间 id/名）或 trigger（模组事件 id）');
  }
  const names: string[] = [];
  if (trigId) {
    const fired = fireTrigger(c, adventure, trigId);
    for (const line of fired.lines) pushLog(c, line);
    lines.push(...fired.lines);
    if (fired.spawn.length) {
      const made = spawnMonsters(c, dstRoom, fired.spawn);
      trackSpawn(c, fired.room, trigId, made);
      names.push(...made.map(m => m.name));
    }
  }
  if (fromArg) {
    const srcRoom = resolveRoom(graph, fromArg);
    if (srcRoom === undefined) throw new Error(`没有这个房间: ${fromArg}`);
    if (!c.spawned.includes(srcRoom.id) && (srcRoom.encounter?.length ?? 0) > 0) {
      spawnEncounter(c, srcRoom);
    }
    const available = c.characters.filter(
      (ch) => ch.kind === 'monster' && ch.room === srcRoom.id && !isOut(ch) && !inInitiative(c, ch.name),
    );
    const wanted = strList(args.participants);
    const selected = wanted?.length ? available.filter((ch) => wanted.some((w) => ch.name.startsWith(w))) : available;
    if (selected.length === 0) {
      const availNames = available.map((m) => m.name).join('、') || '（无）';
      throw new Error(`「${srcRoom.name}」(${srcRoom.id}) 没有可调入的存活怪物（当前可用：${availNames}）`);
    }
    for (const ch of selected) ch.room = dstRoom;
    const moved = selected.map((m) => m.name);
    names.push(...moved);
    const moveNote = `跨房间增援（${srcRoom.name} → ${dstName}）：${moved.join('、')}`;
    pushLog(c, moveNote);
    lines.push(moveNote);
  }
  return names;
}

function turnTiming({ order, turn }: InitiativeState, joined: Set<string>, reinforce: boolean): string {
  const current = order[turn]?.name;
  if (current === undefined) return '调用 dnd_initiative next 轮到下一位。';
  const participants = (start: number, end?: number) =>
    order.slice(start, end).map((entry) => entry.name).filter((name) => joined.has(name)).join('、');
  const later = participants(turn + 1), earlier = participants(0, turn);
  let text = `仍是 ${current} 的回合。`;
  if (later) text += `排在 ${current} 后面的 ${later} 本轮稍后就能行动；`;
  if (earlier) {
    const reaction = reinforce ? '从现在起可触发反应与借机' : '但从现在起已可正常触发反应与借机';
    text += `排在 ${current} 前面的 ${earlier} 本轮已错过顺位，下一轮才轮到主动回合（${reaction}）。`;
  }
  return text;
}

function join(kit: ToolKit, c: Campaign, adventure: Adventure, args: Args, reinforce: boolean): string {
  assertNoPending(c, reinforce ? '拉入增援' : '加入战斗');
  const lines: string[] = [];
  const rooms = reinforce ? undefined : fightRooms(c);
  const bonus = initiativeBonusArg(args.bonus);
  const names = reinforce ? reinforcements(c, adventure, args, lines) : strList(args.participants) ?? [];
  if (reinforce && !names.length) return lines.join('\n') || '事件已触发，没有新增参战单位。';
  const rolls = joinInitiative(c, names, kit.service.roller, bonus, reinforce ? undefined : rehearsalOptions(args));
  const state = requireInitiative(c);
  const joined = rolls.map((r) => r.name);
  const added = new Set(joined);
  const away = rooms ? positionNote(c, adventure, joined, rooms) : '';
  const missing = unplaced(c);
  lines.push(
    `${reinforce ? '增援加入先攻' : '加入战斗'}：${rolls.map((r) => `${r.name} ${r.detail}`).join('；')}`,
    `第 ${state.round} 轮：${orderLine(c)}`,
    turnTiming(state, added, reinforce) + away,
  );
  if (missing.length) {
    const hint = reinforce ? '请用 dnd_position set（非草稿可传 near="对应门名"；草稿请显式给出 x/y）。' : '用 dnd_position set。';
    lines.push(`【站位】还没摆位：${missing.join('、')}，${hint}`);
  }
  const text = lines.join('\n');
  if (reinforce) return text;
  const cards = joined.flatMap((name) => {
    const ch = findCharacter(c, name);
    return ch && ch.kind !== 'monster' ? [combatParticipantCard(c, ch)] : [];
  });
  return text + unusedBonus(bonus, added, '本次加入名单')
    + (cards.length ? `\n【新入战我方能力卡（开战快照曾精简，以此完整卡为准）】\n${JSON.stringify(cards)}` : '');
}

function advance(kit: ToolKit, c: Campaign, exec: Exec, leaving: boolean): string {
  const { round, current, newRound, skipped, expired, hazardNotes, roundAlerts } =
    nextTurn(c, kit.service.roller, kit.service.globalEffects());
  const turn = announceTurn(kit, c, exec, current.name);
  const lines: string[] = [];
  if (skipped.length) lines.push(`受惊跳过：${skipped.join('、')}${leaving ? '' : '（这一回合什么都做不了，回复里一句带过）'}。`);
  if (expired.length) lines.push(`【状态/区域到期】${expired.join('；')}`);
  if (roundAlerts.length) lines.push(`【DM · 第 ${round} 轮战场提醒（勿直接剧透，按剧情推进）】`, ...roundAlerts.map((a) => `- ${a}`));
  if (hazardNotes.length) lines.push('【回合切换自动结算（回复里照实播报掷骰过程）】', ...hazardNotes.map((h) => `- ${h}`));
  if (leaving || newRound) {
    const note = leaving ? '' : '（回复里把这一轮的顺序列一遍）';
    lines.push(`${newRound ? '进入' : ''}第 ${round} 轮${note}：${orderLine(c)}`);
  }
  return [...lines, turn].join('\n');
}

function leave(kit: ToolKit, c: Campaign, args: Args, exec: Exec): string {
  assertNoPending(c, '移出先攻');
  const state = requireInitiative(c);
  const rawNames = strList(args.participants) ?? [];
  const name = str(args.name);
  if (name) rawNames.push(name);
  if (rawNames.length === 0) throw new Error('dnd_initiative leave 需要传 name 或 participants');
  const removed = new Set(rawNames.map((n) => requireCharacter(c, n).name));
  const notIn = [...removed].filter((n) => !inInitiative(c, n));
  if (notIn.length) throw new Error(`${notIn.join('、')} 当前不在先攻表里`);
  if (state.order.length <= removed.size) {
    throw new Error('先攻表里不能没人；若战斗已结束请用 dnd_initiative action="end"');
  }
  const prevActor = state.order[state.turn]?.name;
  for (const target of removed) {
    leaveInitiative(c, target);
    delete state.moved?.[target];
  }
  for (const key of ['surprised', 'dashed', 'disengaged'] as const) {
    if (!state[key]) continue;
    state[key] = state[key].filter((n) => !removed.has(n));
    if (!state[key].length) delete state[key];
  }
  if (state.readied) {
    state.readied = state.readied.filter((r) => !removed.has(r.actor));
    if (!state.readied.length) delete state.readied;
  }
  const header = `已移出先攻（不计击败，已清理站位）：${[...removed].join('、')}\n`;
  if (prevActor !== undefined && removed.has(prevActor)) return header + advance(kit, c, exec, true);
  const current = state.order[state.turn]?.name;
  return `${header}第 ${state.round} 轮：${orderLine(c)}\n${current === undefined ? '调用 dnd_initiative next 轮到下一位。' : `仍是 ${current} 的回合。`}`;
}

function alert(c: Campaign, adventure: Adventure, args: Args): string {
  const state = requireInitiative(c);
  const removeId = int(args.remove_alert_id);
  if (removeId !== undefined) {
    const ok = removeRoundAlert(c, removeId);
    if (!ok) throw new Error(`找不到轮次提醒 #${removeId}`);
    return `已移除轮次提醒 #${removeId}。`;
  }
  const atRound = int(args.at_round);
  const text = str(args.text);
  if (atRound !== undefined || text !== undefined) {
    if (atRound === undefined || text === undefined) throw new Error('dnd_initiative alert 新增提醒需要同时提供 at_round 和 text');
    const created = addRoundAlert(c, { atRound, text, fromRoom: alertRoom(roomGraph(adventure), args.from_room) });
    return `已登记轮次提醒 #${created.id}（第 ${created.atRound} 轮开始时提醒 DM）：${created.text}${created.fromRoom !== undefined ? `（来源房间：${created.fromRoom}）` : ''}`;
  }
  const list = state.roundAlerts ?? [];
  if (list.length === 0) return '当前战斗没有轮次提醒。';
  return `【DM · 本场轮次提醒】\n${list.map((a) => `- #${a.id} [第${a.atRound}轮${a.fired === true ? '·已触发' : ''}] ${a.text}${a.fromRoom !== undefined ? `（来源：${a.fromRoom}）` : ''}`).join('\n')}`;
}

export function runInitiative(kit: ToolKit, args: Args, exec: Exec): string {
  return kit.mutate(exec, (c, adventure) => {
    const action = String(args.action);
    if (action === 'start') return start(kit, c, adventure, args, exec);
    if (action === 'join' || action === 'reinforce') return join(kit, c, adventure, args, action === 'reinforce');
    if (action === 'leave') return leave(kit, c, args, exec);
    if (action === 'alert') return alert(c, adventure, args);
    if (action === 'pause') {
      const paused = pauseInitiative(c, str(args.reason));
      return `战斗已暂歇（${paused.reason}）：先攻顺位、站位、持续区域与状态全部保留，回合按钮已暂停。\n`
        + '期间任何角色可直接做游说/威吓/洞悉/察觉等检定（不再受当前回合锁限制）；发动攻击、战术移动或推进回合前请先 dnd_initiative action="resume"，若谈判直接收场请用 action="end"。';
    }
    if (action === 'resume' || action === 'goto') {
      const entry = action === 'resume' ? resumeInitiative(c) : gotoTurn(c, String(args.name ?? ''), int(args.round));
      const header = action === 'resume' ? '战斗恢复' : '已调整';
      return `${header}：第 ${requireInitiative(c).round} 轮，${announceTurn(kit, c, exec, entry.name, true)}`;
    }
    if (action === 'ready') {
      requireInitiative(c);
      const actorName = str(args.name);
      if (actorName === undefined) throw new Error('dnd_initiative ready 需要传 name（角色名）');
      if (args.clear_ready === true) {
        const ok = clearReadiedAction(c, actorName);
        return ok ? `已清除 ${actorName} 的预备动作。` : `${actorName} 当前没有登记预备动作。`;
      }
      const entry = setReadiedAction(c, actorName, String(args.trigger ?? ''), String(args.ready_action ?? ''));
      return `已登记预备动作：${entry.actor}（当「${entry.trigger}」→ ${entry.action}；触发时消耗反应，否则持续到其下回合开始自动过期）。`;
    }
    if (action === 'next') {
      assertCanEndTurn(c, {
        declaredBy: kit.memberId(exec, args.declared_by, 'declared_by'),
        recentSenders: kit.sendersOf(exec), dmOverride: args.dm_override === true,
      });
      return advance(kit, c, exec, false);
    }
    if (action === 'end') {
      assertNoPending(c, '结束战斗');
      const isChild = kit.manager.combatAgents?.isChild(kit.recordOf(exec).agent) === true;
      const { rounds, defeated, restored } = endInitiative(c, { keepChanges: args.keep_changes === true });
      const parts = [`战斗结束，共 ${rounds} 轮。`];
      if (defeated.length > 0) parts.push(`击败：${defeated.join('、')}。`);
      if (c.lastCombat && c.lastCombat.survivingMonsters.length > 0) {
        parts.push(`仍存活敌方：${c.lastCombat.survivingMonsters.map((m) => m.name).join('、')}。`);
      }
      if (restored) {
        parts.push('【演练还原】已自动恢复演练前的角色状态、资源与房间场地图，并清理演练临时怪物。');
      }
      if (isChild) {
        parts.push('\n【收尾播报】请在本条回复中将刚才最后一轮的检定明细、最后一击与战斗收场过程完整播报给群内玩家（播报完战斗收尾即停，勿推进战后搜刮或新探索；你的回复发出后系统会自动交回主 DM 接续剧情）。');
      }
      return parts.join('');
    }
    const graph = roomGraph(adventure);
    return [`第 ${requireInitiative(c).round} 轮：${orderLine(c)}`, ...battleLines(c, (id) => findRoom(graph, id)?.name ?? id)].join('\n');
  });
}
